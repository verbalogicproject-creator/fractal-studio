#include "graph.hpp"
#include <algorithm>
#include <array>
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
    auto n = quantum - int(generated % quantum);
    if(next<events.size()) n=int(std::min<std::uint64_t>(n,events[next].frame-generated));
    float* ko[]{kl.data(),kr.data()}; float* bo[]{bl.data(),br.data()};
    kick.compute(n,nullptr,ko); bass.compute(n,nullptr,bo);
    for(int i=0;i<n;i++){ml[i]=kl[i]+bl[i];mr[i]=kr[i]+br[i];}
    float* in[]{ml.data(),mr.data()};float* out[]{ol.data(),or_.data()};
    eq.compute(n,in,out);
    generated+=n;available=n;offset=0;
  }
};
Graph::Graph(int rate,const std::vector<Event>& events):impl_(std::make_unique<Impl>(rate,events)){}
Graph::~Graph()=default;
void Graph::process(float* out,std::uint32_t count) noexcept {
  auto& s=*impl_;
  for(std::uint32_t i=0;i<count;) {
    if(s.available==0)s.fill();
    auto n=std::min<std::uint32_t>(count-i,s.available);
    for(std::uint32_t k=0;k<n;k++){out[2*(i+k)]=s.ol[s.offset+k];out[2*(i+k)+1]=s.or_[s.offset+k];}
    i+=n;s.offset+=int(n);s.available-=int(n);s.consumed+=n;
  }
}
std::uint64_t Graph::position() const noexcept{return impl_->consumed;}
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
