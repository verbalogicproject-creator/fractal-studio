#pragma once
#include <cstdint>
#include <memory>
#include <vector>

#if defined(FRACTAL_RTSAN)
#define FRACTAL_REALTIME [[clang::nonblocking]]
#else
#define FRACTAL_REALTIME
#endif

namespace fractal {
class ControlHandle {
  const void* owner_ = nullptr;
  std::uint32_t slot_ = 0;
  friend class Graph;
public:
  ControlHandle() = default;
};
struct LiveStats { std::uint64_t accepted, rejected, applied, lateEvents, maxLateFrames; };

struct Event {
  std::uint64_t frame;
  int module; // 0 Kick, 1 Psy Bass, 2 Pro EQ
  const char* parameter;
  float value;
};
std::vector<Event> referenceEvents(int sampleRate, int beats = 8);
class Graph {
public:
  Graph(int sampleRate, const std::vector<Event>& events);
  ~Graph();
  Graph(const Graph&) = delete;
  Graph& operator=(const Graph&) = delete;
  // Resolve handles off-thread before processing. Handles belong to this instance
  // and expire on destruction; stop/join both threads before destroying the graph.
  ControlHandle resolveControl(int module, const char* parameter) const;
  // Exactly one producer, one audio consumer. Ordered absolute frames; full/invalid
  // events are rejected. Late events apply at the next unrendered frame, never hidden.
  bool enqueue(ControlHandle control, std::uint64_t frame, float value) noexcept;
  // Individual atomic counters, not a transactional snapshot while threads run.
  LiveStats liveStats() const noexcept;
  std::uint64_t generatedThrough() const noexcept;
  // Prepared fixture and live input use the same DSP; no callback allocation.
  void process(float* interleavedStereo, std::uint32_t frames) noexcept FRACTAL_REALTIME;
  std::uint64_t position() const noexcept;
private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}
