#pragma once
#include <atomic>
#include <cstdint>
#include <limits>

namespace fractal {
// Application callback frame clock, not a DAC timestamp or acoustic latency clock.
struct ClockSnapshot {
  std::uint64_t generation = 0, epochNs = 0, epochFrame = 0, callbackNs = 0, callbackFrame = 0;
};
class AudioClock {
  static_assert(std::atomic<std::uint64_t>::is_always_lock_free);
  std::atomic<std::uint64_t> sequence{0}, generation{0}, epochNs{0}, epochFrame{0}, callbackNs{0}, callbackFrame{0};
public:
  // One callback writer. Reset by constructing a new clock after stop/join.
  void publish(std::uint64_t gen, std::uint64_t ns, std::uint64_t frame) noexcept {
    const auto version = sequence.load();
    sequence.store(version + 1);
    if (version == 0) { epochNs.store(ns); epochFrame.store(frame); generation.store(gen); }
    callbackNs.store(ns); callbackFrame.store(frame);
    sequence.store(version + 2);
  }
  bool read(ClockSnapshot& result) const noexcept {
    // All fields use SC ordering; bounded reads never spin on the audio thread.
    for (int attempt = 0; attempt < 4; ++attempt) {
      const auto before = sequence.load();
      if (!before || (before & 1)) continue;
      ClockSnapshot s{generation.load(), epochNs.load(), epochFrame.load(), callbackNs.load(), callbackFrame.load()};
      if (sequence.load() == before) { result = s; return true; }
    }
    return false;
  }
};
inline bool mapMidiFrame(const ClockSnapshot& s, std::uint64_t expectedGeneration,
                         std::uint64_t timestampNs, std::uint32_t rate, std::uint64_t& frame) noexcept {
  if (!s.generation || s.generation != expectedGeneration || timestampNs < s.epochNs || (rate != 48000 && rate != 44100)) return false;
  const auto delta = timestampNs - s.epochNs, seconds = delta / 1000000000, remainder = delta % 1000000000;
  const auto fraction = remainder * rate / 1000000000;
  const auto maximum = std::numeric_limits<std::uint64_t>::max();
  if (seconds > (maximum - fraction) / rate) return false;
  const auto offset = seconds * rate + fraction;
  if (s.epochFrame > maximum - offset) return false;
  frame = s.epochFrame + offset;
  return true;
}
}
