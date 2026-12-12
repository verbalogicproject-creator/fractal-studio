#pragma once
#include "graph.hpp"
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace fractal::project {
struct Instance { std::string id, module; int mixer; std::string samplePath{}; };
// Mixers are topologically ordered: a non-master output points forward.
struct Send { int output; float gain; bool pre; std::uint32_t delay; };
struct Mixer {
  int output; float gain, pan; bool mute; std::vector<int> inserts;
  bool dry=true; std::uint32_t outputDelay=0, inputDelay=0;
  std::vector<Send> sends{};
};
struct MeterReading { std::string instance, parameter; float value; };
struct Event { std::uint64_t frame; int instance, voice; std::string parameter; float value; };
struct Fade { std::uint64_t start=0, end=0; };
struct AudioClip { std::string path; int mixer; std::uint64_t start, end, offset; Fade fadeIn{}, fadeOut{}; bool streaming=false; float clipGain=1.f; };
struct Plan { std::uint64_t frames; std::vector<Instance> instances; std::vector<Mixer> mixers; std::vector<Event> events; std::vector<AudioClip> audio{}; };
Plan readPlan(const std::string& path);
class Graph {
  struct Impl; std::unique_ptr<Impl> impl_;
public:
  explicit Graph(const Plan& plan);
  ~Graph();
  Graph(const Graph&) = delete;
  Graph& operator=(const Graph&) = delete;
  void process(float* stereo, std::uint32_t frames) noexcept FRACTAL_REALTIME;
  // One producer; validates/resolves the whole batch off-thread, publishes once.
  enum class Delivery { parameter, touch, release };
  bool enqueue(const std::string& instance, const std::vector<std::pair<std::string,float>>& parameters, Delivery delivery = Delivery::parameter);
  // Reuse an inactive graph from its original state; never call from the audio thread.
  void rewind() noexcept;
  std::uint64_t position() const noexcept;
  std::uint64_t nonfinite() const noexcept;
  std::uint64_t streamUnderruns() const noexcept;
  std::vector<MeterReading> meters() const;
  bool waitForMedia(std::uint32_t count) const;
};
}
