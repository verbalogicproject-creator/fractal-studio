#include "device_api.hpp"
#include "audio_clock.hpp"
#include "graph.hpp"
#include <alsa/asoundlib.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>
#include <time.h>
namespace {
std::uint64_t nowNs() {
  timespec time{}; clock_gettime(CLOCK_MONOTONIC, &time);
  return std::uint64_t(time.tv_sec) * 1000000000 + time.tv_nsec;
}
void check(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
struct Midi {
  snd_seq_t* seq = nullptr; int client = -1, input = -1, output = -1, queue = -1;
  ~Midi() { if (seq) { if (queue >= 0) snd_seq_free_queue(seq, queue); snd_seq_close(seq); } }
  void open() {
    check(snd_seq_open(&seq, "default", SND_SEQ_OPEN_DUPLEX, SND_SEQ_NONBLOCK) >= 0, "ALSA open failed");
    snd_seq_set_client_name(seq, "fractal_private_clock_fixture"); client = snd_seq_client_id(seq);
    queue = snd_seq_alloc_named_queue(seq, "fractal_owned_clock"); check(queue >= 0, "ALSA queue failed");
    output = snd_seq_create_simple_port(seq, "out", SND_SEQ_PORT_CAP_READ | SND_SEQ_PORT_CAP_NO_EXPORT, SND_SEQ_PORT_TYPE_APPLICATION);
    input = snd_seq_create_simple_port(seq, "in", SND_SEQ_PORT_CAP_WRITE | SND_SEQ_PORT_CAP_NO_EXPORT, SND_SEQ_PORT_TYPE_APPLICATION);
    check(input >= 0 && output >= 0, "Private ports failed");
    snd_seq_port_info_t* port; snd_seq_port_info_alloca(&port);
    check(snd_seq_get_port_info(seq, input, port) >= 0, "Port readback failed");
    snd_seq_port_info_set_timestamping(port, 1); snd_seq_port_info_set_timestamp_real(port, 1); snd_seq_port_info_set_timestamp_queue(port, queue);
    check(snd_seq_set_port_info(seq, input, port) >= 0, "Timestamp configuration failed");
    check(snd_seq_start_queue(seq, queue, nullptr) >= 0 && snd_seq_drain_output(seq) >= 0, "Queue start failed");
  }
  std::uint64_t calibrate(std::uint64_t& uncertainty) {
    snd_seq_queue_status_t* status; snd_seq_queue_status_alloca(&status);
    std::uint64_t offset = 0, best = UINT64_MAX;
    for (int i = 0; i < 5; ++i) {
      const auto before = nowNs(); check(snd_seq_get_queue_status(seq, queue, status) >= 0, "Queue status failed"); const auto after = nowNs();
      const auto* t = snd_seq_queue_status_get_real_time(status);
      const auto q = std::uint64_t(t->tv_sec) * 1000000000 + t->tv_nsec;
      if (after - before < best) { best = after - before; offset = before + best / 2 - q; }
    }
    uncertainty = (best + 1) / 2; return offset;
  }
  std::uint64_t message(bool on) {
    snd_seq_event_t event{}; snd_seq_ev_clear(&event); snd_seq_ev_set_source(&event, output);
    snd_seq_ev_set_dest(&event, client, input); snd_seq_ev_set_direct(&event);
    if (on) snd_seq_ev_set_noteon(&event, 0, 36, 100); else snd_seq_ev_set_noteoff(&event, 0, 36, 0);
    check(snd_seq_event_output_direct(seq, &event) >= 0, "Private MIDI send failed");
    const auto deadline = nowNs() + 1000000000;
    snd_seq_event_t* received = nullptr;
    for (;;) {
      const int result = snd_seq_event_input(seq, &received);
      if (result >= 0) break;
      check(result == -EAGAIN && nowNs() < deadline, "MIDI receive failed/timed out");
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    check(received && received->source.client == client && received->source.port == output &&
      received->dest.client == client && received->dest.port == input && received->type == event.type &&
      (received->flags & SND_SEQ_TIME_STAMP_MASK) == SND_SEQ_TIME_STAMP_REAL && received->queue == queue &&
      !(received->flags & SND_SEQ_TIME_MODE_REL), "MIDI source/message/kernel timestamp mismatch");
    return std::uint64_t(received->time.time.tv_sec) * 1000000000 + received->time.time.tv_nsec;
  }
};
struct Data {
  fractal::Graph graph;
  fractal::AudioClock clock;
  std::array<float, 96000> audio{};
  std::size_t captured = 0;
  bool overflow = false;
  explicit Data(int rate) : graph(rate, {{0, 0, "level", -30}}) {}
};
void callback(ma_device* device, void* output, const void*, ma_uint32 count) FRACTAL_REALTIME {
  auto& d = *static_cast<Data*>(device->pUserData);
  d.clock.publish(1, nowNs(), d.graph.position());
  auto* samples = static_cast<float*>(output); d.graph.process(samples, count);
  const auto n = std::min<std::size_t>(count * 2, d.audio.size() - d.captured);
  std::copy_n(samples, n, d.audio.data() + d.captured); d.captured += n;
  if (n != count * 2) d.overflow = true;
}
struct Device {
  ma_device d{}; bool live = false;
  void close() { if (live) { ma_device_uninit(&d); live = false; } }
  ~Device() { close(); }
};
}
int main(int argc, char** argv) try {
  check(argc == 3, "Usage: live_midi_probe RATE NEW_OUTPUT_DIRECTORY (software null device only)");
  const std::string rateArg = argv[1]; check(rateArg == "48000" || rateArg == "44100", "Unsupported rate"); const int rate = std::stoi(rateArg);
  const std::filesystem::path dir = argv[2]; check(std::filesystem::create_directory(dir), "Output must be new");
  Data data(rate); const auto gate = data.graph.resolveControl(0, "gate");
  Device device; const ma_backend backend = ma_backend_null;
  auto config = ma_device_config_init(ma_device_type_playback); config.sampleRate = rate; config.periodSizeInFrames = 128;
  config.playback.format = ma_format_f32; config.playback.channels = 2; config.dataCallback = callback; config.pUserData = &data;
  check(ma_device_init_ex(&backend, 1, nullptr, &config, &device.d) == MA_SUCCESS, "Null device init failed"); device.live = true;
  check(ma_device_start(&device.d) == MA_SUCCESS, "Null device start failed");
  fractal::ClockSnapshot clock;
  const auto deadline = nowNs() + 3000000000;
  while (!data.clock.read(clock)) { check(nowNs() < deadline, "Audio clock unavailable"); std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
  Midi midi; midi.open(); std::uint64_t uncertainty = 0; const auto offset = midi.calibrate(uncertainty);
  constexpr std::uint64_t lead = 512;
  std::vector<fractal::Event> events{{0, 0, "level", -30}};
  std::ofstream trace(dir / "events.jsonl");
  std::uint64_t last = 0, maxDrift = 0;
  for (int i = 0; i < 16; ++i) {
    const bool on = i % 2 == 0; const auto raw = midi.message(on), timestamp = raw + offset;
    while (!data.clock.read(clock)) { check(nowNs() < deadline, "Clock snapshot timeout"); std::this_thread::yield(); }
    std::uint64_t mapped = 0, predicted = 0;
    check(fractal::mapMidiFrame(clock, 1, timestamp, rate, mapped), "MIDI/audio clock mapping rejected");
    check(fractal::mapMidiFrame(clock, 1, clock.callbackNs, rate, predicted), "Clock observation invalid");
    maxDrift = std::max(maxDrift, predicted > clock.callbackFrame ? predicted - clock.callbackFrame : clock.callbackFrame - predicted);
    const auto target = mapped + lead; check(target >= last && data.graph.enqueue(gate, target, on ? 1 : 0), "Mapped event order/queue failed");
    events.push_back({target, 0, "gate", on ? 1.0f : 0.0f}); last = target;
    trace << "{\"rawQueueNs\":" << raw << ",\"mappedMonotonicNs\":" << timestamp << ",\"inputFrame\":" << mapped << ",\"deliveryFrame\":" << target << ",\"gate\":" << on << "}\n";
    std::this_thread::sleep_for(std::chrono::milliseconds(3));
  }
  while (data.graph.position() <= last + 256) { check(nowNs() < deadline, "Audio delivery timeout"); std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
  device.close(); trace.close(); check(!data.overflow && bool(trace), "Capture/trace overflow");
  const auto stats = data.graph.liveStats(); check(stats.applied == 16 && stats.rejected == 0 && stats.lateEvents == 0, "Live MIDI delivery lost/rejected/late");
  fractal::Graph reference(rate, events); std::vector<float> expected(data.captured); reference.process(expected.data(), data.captured / 2);
  check(std::memcmp(expected.data(), data.audio.data(), data.captured * sizeof(float)) == 0, "Live mapped MIDI differs from offline graph");
  std::ofstream report(dir / "clock.json");
  report << "{\"ok\":true,\"sampleRate\":" << rate << ",\"kernelEvents\":16,\"mappedAndApplied\":" << stats.applied << ",\"lateEvents\":" << stats.lateEvents << ",\"schedulingLeadFrames\":" << lead << ",\"clockDomain\":\"application-audio-callback-frame-clock\",\"maxObservedClockDriftFrames\":" << maxDrift << ",\"queueAnchorBracketHalfWidthNs\":" << uncertainty << ",\"liveOfflineBitExact\":true,\"physicalClockOrLatencyMeasured\":false,\"externalMidiPortsTouched\":false,\"productionQualified\":false}\n";
  report.close(); check(bool(report), "Report write failed"); std::cout << "PASS: live kernel MIDI mapped to callback clock and exact offline replay\n"; return 0;
} catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 2; }
