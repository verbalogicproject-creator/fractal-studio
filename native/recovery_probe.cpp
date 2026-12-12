#include "device_api.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
namespace {
using Clock = std::chrono::steady_clock;
struct Data { std::atomic<std::uint64_t> calls{0}; std::atomic<unsigned> notifications{0}; };
void callback(ma_device* d, void* output, const void*, ma_uint32 frames) {
  std::fill_n(static_cast<float*>(output), frames * 2, 0.0f);
  static_cast<Data*>(d->pUserData)->calls.fetch_add(1, std::memory_order_relaxed);
}
void notify(const ma_device_notification* n) { static_cast<Data*>(n->pDevice->pUserData)->notifications.fetch_or(1u << unsigned(n->type)); }
struct Context { ma_context c{}; bool live = false; ~Context() { if (live) ma_context_uninit(&c); } };
// PulseAudio: explicitly stop/wake the data loop before uninit. Direct uninit
// stalled after endpoint removal in this pinned adapter; retain that failed receipt.
struct Device { ma_device d{}; bool live = false; void close() { if (live) { ma_device_stop(&d); ma_device_uninit(&d); live = false; } } ~Device() { close(); } };
bool find(Context& c, const std::string& name, ma_device_id& id) {
  ma_device_info* p = nullptr; ma_device_info* in = nullptr; ma_uint32 np = 0, ni = 0;
  if (ma_context_get_devices(&c.c, &p, &np, &in, &ni) != MA_SUCCESS) throw std::runtime_error("Device enumeration failed");
  for (ma_uint32 i = 0; i < np; ++i) if (name == p[i].name) { id = p[i].id; return true; }
  return false;
}
void marker(const std::filesystem::path& dir, const char* name) {
  std::ofstream f(dir / name); f << "{\"ok\":true}\n"; f.close(); if (!f) throw std::runtime_error("Marker write failed");
}
}
int main(int argc, char** argv) try {
  if (argc != 3 || std::string(argv[1]).rfind("fractal-recovery-", 0) != 0) throw std::runtime_error("Usage: recovery_probe OWNED_TEST_ENDPOINT_NAME NEW_OUTPUT_DIRECTORY");
  const std::string name = argv[1]; const std::filesystem::path dir = argv[2];
  if (!std::filesystem::create_directory(dir)) throw std::runtime_error("Output must be new");
  Context context; const ma_backend backend = ma_backend_pulseaudio;
  if (ma_context_init(&backend, 1, nullptr, &context.c) != MA_SUCCESS) throw std::runtime_error("PulseAudio unavailable"); context.live = true;
  Data data; Device device;
  if (!data.calls.is_lock_free() || !data.notifications.is_lock_free()) throw std::runtime_error("Atomics must be lock free");
  auto open = [&](const ma_device_id& id) {
    auto config = ma_device_config_init(ma_device_type_playback); config.sampleRate = 48000; config.periodSizeInFrames = 128;
    config.playback.format = ma_format_f32; config.playback.channels = 2; config.playback.pDeviceID = &id;
    config.dataCallback = callback; config.notificationCallback = notify; config.pUserData = &data;
    if (ma_device_init(&context.c, &config, &device.d) != MA_SUCCESS) throw std::runtime_error("Selected endpoint init failed"); device.live = true;
    if (ma_device_start(&device.d) != MA_SUCCESS) throw std::runtime_error("Selected endpoint start failed");
  };
  ma_device_id id{}; if (!find(context, name, id)) throw std::runtime_error("Owned selected endpoint missing initially");
  open(id); const auto deadline = Clock::now() + std::chrono::seconds(12);
  auto wait = [&](auto condition) { while (!condition()) { if (Clock::now() > deadline) throw std::runtime_error("Recovery timeout"); std::this_thread::sleep_for(std::chrono::milliseconds(10)); } };
  wait([&] { return data.calls.load() > 3; }); marker(dir, "ready.json");
  wait([&] { return !find(context, name, id); });
  const auto lost = Clock::now(); marker(dir, "loss-observed.json"); device.close(); const auto callsBefore = data.calls.load(); marker(dir, "lost.json");
  wait([&] { return find(context, name, id); });
  open(id); wait([&] { return data.calls.load() > callsBefore + 3; });
  const auto recoveryMs = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - lost).count(); device.close();
  std::ofstream report(dir / "recovery.json");
  report << "{\"ok\":true,\"backend\":\"pulseaudio\",\"detection\":\"selected-endpoint-disappeared-from-enumeration\",\"reinitializedOffCallback\":true,\"recoveryMs\":" << recoveryMs << ",\"callbacksBeforeLoss\":" << callsBefore << ",\"callbacksTotal\":" << data.calls.load() << ",\"notificationBits\":" << data.notifications.load() << ",\"silentOutput\":true,\"physicalUnplugTested\":false,\"productionQualified\":false}\n";
  report.close(); if (!report) throw std::runtime_error("Report write failed"); std::cout << "PASS: selected software endpoint loss and off-thread recovery\n"; return 0;
} catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 2; }
