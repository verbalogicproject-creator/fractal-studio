#include "graph.hpp"
#include <algorithm>
#include <array>
#include <atomic>
#include <limits>
#include <cmath>
#include <stdexcept>
#include <string>
#include "faust/dsp/dsp.h"
#include "faust/gui/MapUI.h"
#include "faust/gui/meta.h"
#include "KickDSP.h"
#undef FAUSTCLASS
#include "BassDSP.h"
#undef FAUSTCLASS
#include "EqDSP.h"

namespace fractal {
namespace {
constexpr int quantum = 16;
struct PreparedEvent { std::uint64_t frame; float* zone; float value; };
float* require(MapUI& ui, const char* name) {
  auto* zone = ui.getParamZone(name);
  if (!zone) throw std::runtime_error(std::string("Missing Faust parameter: ") + name);
  return zone;
}
}
struct Graph::Impl {
  KickDSP kick;
  BassDSP bass;
  EqDSP eq;
  MapUI ku, bu, eu;
  std::vector<PreparedEvent> events;
  struct LiveEvent { std::uint64_t frame; std::uint32_t slot; float value; };
  static constexpr std::uint32_t capacity = 1024;
  std::array<LiveEvent, capacity> live{};
  std::vector<float*> controls;
  alignas(64) std::atomic<std::uint32_t> head{0};
  alignas(64) std::atomic<std::uint32_t> tail{0};
  std::atomic<std::uint64_t> accepted{0}, rejected{0}, applied{0}, lateEvents{0}, maxLateFrames{0}, publishedConsumed{0}, publishedGenerated{0};
  std::uint64_t lastEnqueued = 0; // producer only
  bool enqueued = false;
  std::size_t next = 0;
  std::uint64_t generated = 0, consumed = 0;
  std::array<float, quantum> kl{}, kr{}, bl{}, br{}, ml{}, mr{}, ol{}, or_{};
  int available = 0, offset = 0;
  Impl(int rate, const std::vector<Event>& input) {
    if (rate != 48000 && rate != 44100) throw std::invalid_argument("Supported rates: 48000, 44100");
    kick.init(rate); bass.init(rate); eq.init(rate);
    kick.buildUserInterface(&ku); bass.buildUserInterface(&bu); eq.buildUserInterface(&eu);
    if (kick.getNumInputs() || bass.getNumInputs() || kick.getNumOutputs()!=2 || bass.getNumOutputs()!=2 || eq.getNumInputs()!=2 || eq.getNumOutputs()!=2)
      throw std::runtime_error("Unexpected Faust channel contract");
    if (!head.is_lock_free() || !tail.is_lock_free() || !accepted.is_lock_free() || !rejected.is_lock_free() || !applied.is_lock_free() ||
        !lateEvents.is_lock_free() || !maxLateFrames.is_lock_free() ||
        !publishedConsumed.is_lock_free() || !publishedGenerated.is_lock_free())
      throw std::runtime_error("Live timeline atomics must be lock-free");
    for (auto* ui : {&ku, &bu, &eu}) for (int i=0;i<ui->getParamsCount();++i) controls.push_back(ui->getParamZone(i));
    for (const auto& e : input) {
      if(e.module<0 || e.module>2 || !e.parameter || !std::isfinite(e.value)) throw std::invalid_argument("Invalid event");
      auto& ui = e.module == 0 ? ku : e.module == 1 ? bu : eu;
      events.push_back({e.frame, require(ui, e.parameter), e.value});
    }
    std::stable_sort(events.begin(),events.end(),[](auto& a,auto& b){return a.frame<b.frame;});
  }
  void fill() noexcept {
    while(next<events.size() && events[next].frame==generated) {
      const auto& e=events[next++]; *e.zone=e.value;
    }
    // Bound work to the queue head snapshot, even if the producer keeps writing.
    auto cursor = tail.load(std::memory_order_relaxed);
    const auto until = head.load(std::memory_order_acquire);
    while (cursor != until && live[cursor].frame <= generated) {
      const auto& e = live[cursor];
      *controls[e.slot] = e.value; applied.fetch_add(1,std::memory_order_relaxed);
      if (e.frame < generated) {
        lateEvents.fetch_add(1, std::memory_order_relaxed);
        const auto delay = generated - e.frame;
        if (delay > maxLateFrames.load(std::memory_order_relaxed)) maxLateFrames.store(delay, std::memory_order_relaxed);
      }
      cursor = (cursor + 1) % capacity;
    }
    tail.store(cursor, std::memory_order_release);
    auto n = quantum - int(generated % quantum);
    if (cursor != until) n = int(std::min<std::uint64_t>(n, live[cursor].frame - generated));
    if(next<events.size()) n=int(std::min<std::uint64_t>(n,events[next].frame-generated));
    float* ko[]{kl.data(),kr.data()}; float* bo[]{bl.data(),br.data()};
    kick.compute(n,nullptr,ko); bass.compute(n,nullptr,bo);
    for(int i=0;i<n;i++){ml[i]=kl[i]+bl[i];mr[i]=kr[i]+br[i];}
    float* in[]{ml.data(),mr.data()};float* out[]{ol.data(),or_.data()};
    eq.compute(n,in,out);
    generated+=n;publishedGenerated.store(generated,std::memory_order_release);available=n;offset=0;
  }
};
Graph::Graph(int rate,const std::vector<Event>& events):impl_(std::make_unique<Impl>(rate,events)){}
Graph::~Graph()=default;
ControlHandle Graph::resolveControl(int module, const char* parameter) const {
  if (module < 0 || module > 2 || !parameter) throw std::invalid_argument("Invalid live control");
  auto& s = *impl_; auto& ui = module == 0 ? s.ku : module == 1 ? s.bu : s.eu;
  auto* zone = require(ui, parameter);
  const auto found = std::find(s.controls.begin(), s.controls.end(), zone);
  if (found == s.controls.end()) throw std::runtime_error("Live control not prepared");
  ControlHandle handle; handle.owner_ = impl_.get(); handle.slot_ = std::uint32_t(found - s.controls.begin()); return handle;
}
bool Graph::enqueue(ControlHandle control, std::uint64_t frame, float value) noexcept {
  auto& s = *impl_;
  auto reject = [&]() { s.rejected.fetch_add(1,std::memory_order_relaxed); return false; };
  if (control.owner_ != impl_.get() || control.slot_ >= s.controls.size() || !std::isfinite(value) || (s.enqueued && frame < s.lastEnqueued)) return reject();
  const auto at = s.head.load(std::memory_order_relaxed), next = (at + 1) % Impl::capacity;
  if (next == s.tail.load(std::memory_order_acquire)) return reject();
  s.live[at] = {frame,control.slot_,value}; s.lastEnqueued = frame; s.enqueued = true;
  s.head.store(next,std::memory_order_release); s.accepted.fetch_add(1,std::memory_order_relaxed); return true;
}
LiveStats Graph::liveStats() const noexcept { const auto& s=*impl_; return {s.accepted.load(),s.rejected.load(),s.applied.load(),s.lateEvents.load(),s.maxLateFrames.load()}; }
std::uint64_t Graph::generatedThrough() const noexcept { return impl_->publishedGenerated.load(std::memory_order_acquire); }

void Graph::process(float* out,std::uint32_t count) noexcept {
  auto& s=*impl_;
  for(std::uint32_t i=0;i<count;) {
    if(s.available==0)s.fill();
    auto n=std::min<std::uint32_t>(count-i,s.available);
    for(std::uint32_t k=0;k<n;k++){out[2*(i+k)]=s.ol[s.offset+k];out[2*(i+k)+1]=s.or_[s.offset+k];}
    i+=n;s.offset+=int(n);s.available-=int(n);s.consumed+=n;
  }
  s.publishedConsumed.store(s.consumed,std::memory_order_release);
}
std::uint64_t Graph::position() const noexcept{return impl_->publishedConsumed.load(std::memory_order_acquire);}
std::vector<Event> referenceEvents(int rate,int beats) {
  std::vector<Event> e{{0,0,"level",-12},{0,1,"level",-18},{0,1,"sync",1},{0,1,"bpm",145},{0,1,"gain",0.8f}};
  auto frame=[&](double step){return std::uint64_t(std::llround(step*rate*15.0/145.0));};
  // Bass occupies the three sixteenths after each kick; sync duration belongs to Faust.
  for(int beat=0;beat<beats;beat++) {
    auto start=frame(beat*4);e.push_back({start,0,"gate",1});e.push_back({start+32,0,"gate",0});
    for(int j=1;j<4;j++) {
      auto s=frame(beat*4+j);auto end=frame(beat*4+j+1);
      e.push_back({s,1,"freq",float(beat%4==3?65.406391:48.999429)});
      e.push_back({s,1,"gate",1});e.push_back({end-32,1,"gate",0});
    }
  }
  return e;
}
}
