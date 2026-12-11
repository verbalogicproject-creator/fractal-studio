#pragma once
#include <cstdint>
#include <memory>
#include <vector>

namespace fractal {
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
  // Fixed prepared fixture only. Owns its event list. No external input/MIDI yet.
  void process(float* interleavedStereo, std::uint32_t frames) noexcept;
  std::uint64_t position() const noexcept;
private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}
