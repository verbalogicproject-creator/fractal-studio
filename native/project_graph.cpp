// Dynamic project execution over pinned Faust DSP. Scheduling/device foundations
// follow the Phase1 host; no Studio runtime, UI, file access or allocation in process.
#include "project_graph.hpp"
#include <algorithm>
#include <bit>
#include <map>
#include <array>
#include <atomic>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <limits>
#include <stdexcept>
#include "faust/dsp/dsp.h"
#include "faust/gui/APIUI.h"
#include "faust/gui/meta.h"
#include "KickDSP.h"
#undef FAUSTCLASS
#include "BassDSP.h"
#undef FAUSTCLASS
#include "EqDSP.h"
#ifdef FRACTAL_KICK_CURVES
#undef FAUSTCLASS
#include "CurveKickDSP.h"
#endif

#ifdef FRACTAL_SAMPLE_SYNTH
#undef FAUSTCLASS
#include "resident-sample.hpp"
#endif

namespace fractal::project {
namespace {
constexpr int quantum=16, voices=16;
#ifdef FRACTAL_SAMPLE_SYNTH
using ResidentResources = std::map<std::string, std::shared_ptr<const sample::Asset>>;
#endif
constexpr std::size_t maxEvents=200000, maxInstances=64, maxMixers=32;
void require(bool ok, const char* reason) { if(!ok) throw std::invalid_argument(reason); }
#ifdef FRACTAL_SAMPLE_SYNTH
std::shared_ptr<const sample::Asset> loadResident(const std::string& path, std::size_t& remaining) {
  require(std::endian::native == std::endian::little, "Resident sample container requires little-endian host");
  std::ifstream file(path, std::ios::binary);
  std::uint32_t rate{}, frames{}, channels{};
  std::array<char,4> magic{};
  file.read(magic.data(), magic.size());
  for(auto* field : {&rate, &frames, &channels}) file.read(reinterpret_cast<char*>(field), sizeof(*field));
  require(bool(file) && magic == std::array<char,4>{'F','R','S','1'} && rate>=8000 && rate<=192000 && frames>=2 && frames<=rate*30 && (channels==1||channels==2), "Malformed resident sample");
  const auto count=std::size_t(frames)*channels;
  require(count<=remaining, "Resident sample graph memory bound exceeded");
  std::vector<float> audio(count);
  require(bool(file.read(reinterpret_cast<char*>(audio.data()), count*sizeof(float))) && file.peek()==std::char_traits<char>::eof(), "Truncated or oversized resident sample");
  auto asset=std::make_shared<const sample::Asset>(int(rate),std::span(audio.data(),frames), channels==2?std::span<const float>(audio.data()+frames,frames):std::span<const float>{});
  remaining-=count;
  return asset;
}
#endif
struct Control { float initial=0, scheduled=0; bool held=false; };
struct Voice {
  std::unique_ptr<dsp> processor;
  APIUI ui;
  std::vector<Control> controls;
  std::array<float,quantum> left{},right{};
  bool awake=false; int quiet=0;
};
struct Node { bool instrument; int mixer; std::vector<std::unique_ptr<Voice>> voices; };
struct Buffer { std::array<float,quantum> left{},right{}; };
struct Change { std::uint64_t frame; float* zone; Control* control; float value; Voice* voice; bool wake; };
}
Plan readPlan(const std::string& path) {
  std::ifstream in(path); require(bool(in),"Cannot open prepared plan");
  std::string magic; int version, rate; std::size_t ni,nm,ne; Plan p;
  require(bool(in>>magic>>version>>rate>>p.frames>>ni>>nm>>ne),"Malformed plan header");
  require(magic=="FRACTAL_PLAN"&&(version==1||version==2)&&rate==48000,"Unsupported native plan version/rate");
  require(p.frames>0&&p.frames<=48000ull*60*30&&ni<=maxInstances&&nm>0&&nm<=maxMixers&&ne<=maxEvents,"Plan bounds exceeded");
  for(std::size_t i=0;i<ni;++i) { Instance x; require(bool(in>>std::quoted(x.id)>>std::quoted(x.module)>>x.mixer),"Malformed instance");if(version==2)require(bool(in>>std::quoted(x.samplePath))&&x.samplePath.size()<4096,"Malformed resident path");p.instances.push_back(std::move(x)); }
  for(std::size_t i=0;i<nm;++i) { Mixer m;int mute;std::size_t count;require(bool(in>>m.output>>m.gain>>m.pan>>mute>>count),"Malformed mixer");require((mute==0||mute==1)&&count<=maxInstances,"Invalid mixer flags/count");m.mute=mute;for(std::size_t j=0;j<count;++j){int index;require(bool(in>>index),"Missing insert");m.inserts.push_back(index);}p.mixers.push_back(std::move(m)); }
  for(std::size_t i=0;i<ne;++i){Event e;require(bool(in>>e.frame>>e.instance>>e.voice>>std::quoted(e.parameter)>>e.value),"Malformed event");p.events.push_back(std::move(e));}
  std::string extra;require(!(in>>extra),"Trailing plan data");return p;
}
struct Graph::Impl {
  struct Live { float* zone; Control* control; float value; Graph::Delivery delivery; };
  static constexpr std::uint32_t capacity=4096;
  std::array<Live,capacity> live{};
  alignas(64) std::atomic<std::uint32_t> head{0};
  alignas(64) std::atomic<std::uint32_t> tail{0};
  std::vector<std::string> identities;
#ifdef FRACTAL_SAMPLE_SYNTH
  ResidentResources resources;
#endif
  std::vector<Node> nodes; std::vector<Mixer> mixers; std::vector<Buffer> buffers;
  std::vector<Change> changes;
  std::size_t next=0; std::uint64_t frames=0,generated=0,consumed=0,bad=0;
  std::atomic<std::uint64_t> published{0},publishedBad{0};
  int available=0,offset=0,master=-1;
  Buffer output;
  explicit Impl(const Plan& p):mixers(p.mixers),buffers(p.mixers.size()),frames(p.frames) {
    require(p.frames>0&&p.frames<=48000ull*60*30&&p.instances.size()<=maxInstances&&p.mixers.size()>0&&p.mixers.size()<=maxMixers&&p.events.size()<=maxEvents,"Graph bounds exceeded");
    require(head.is_lock_free()&&tail.is_lock_free()&&published.is_lock_free()&&publishedBad.is_lock_free(),"Telemetry must be lock-free");
    std::vector<int> used(p.instances.size());
    for(std::size_t i=0;i<mixers.size();++i) {
      const auto& m=mixers[i];
      require(std::isfinite(m.gain)&&m.gain>=0&&m.gain<=4&&std::isfinite(m.pan)&&m.pan>=-1&&m.pan<=1,"Invalid mixer values");
      if(m.output<0){require(master<0,"Multiple masters");master=int(i);}
      else require(m.output>int(i)&&m.output<int(mixers.size()),"Mixer order/cycle invalid");
      require(m.inserts.size()<=maxInstances,"Insert bound exceeded");
      for(auto index:m.inserts){require(index>=0&&index<int(p.instances.size())&&!used[index]++,"Invalid/shared insert history");require(p.instances[index].module=="studio.synth.proeq"&&p.instances[index].mixer==int(i),"Insert module/owner mismatch");}
    }
    require(master==int(mixers.size())-1,"Master must be terminal");
#ifdef FRACTAL_SAMPLE_SYNTH
    std::size_t sampleBudget=6*1024*1024; // At most 48 MiB of decoded doubles per graph.
#endif
    for(const auto& instance:p.instances) {
      require(instance.id.size()>0&&instance.id.size()<=96&&std::find(identities.begin(),identities.end(),instance.id)==identities.end(),"Duplicate/invalid native instance identity");identities.push_back(instance.id);
      require(instance.mixer>=0&&instance.mixer<int(mixers.size()),"Missing instance mixer");
      const bool instrument=instance.module=="studio.synth.kick"||instance.module=="studio.synth.psybass"
#ifdef FRACTAL_KICK_CURVES
        ||instance.module=="studio.synth.kick.curves"
#endif
#ifdef FRACTAL_SAMPLE_SYNTH
        ||instance.module=="studio.synth.samplesynth"
#endif
        ;
      require(instrument||instance.module=="studio.synth.proeq","Unsupported module");
#ifdef FRACTAL_SAMPLE_SYNTH
      const bool sampler = instance.module=="studio.synth.samplesynth";
      if(sampler && !resources.contains(instance.samplePath)) resources.emplace(instance.samplePath,loadResident(instance.samplePath,sampleBudget));
#endif
      Node node{instrument,instance.mixer,{}};
      for(int v=0;v<(instrument?voices:1);++v) {
        auto voice=std::make_unique<Voice>();
        if(instance.module=="studio.synth.kick")voice->processor=std::make_unique<KickDSP>();
        else if(instance.module=="studio.synth.psybass")voice->processor=std::make_unique<BassDSP>();
#ifdef FRACTAL_KICK_CURVES
        else if(instance.module=="studio.synth.kick.curves")voice->processor=std::make_unique<CurveKickDSP>();
#endif
#ifdef FRACTAL_SAMPLE_SYNTH
        else if(sampler)voice->processor=std::make_unique<ResidentSampleDSP>();
#endif
        else voice->processor=std::make_unique<EqDSP>();
        voice->processor->init(48000);voice->processor->buildUserInterface(&voice->ui);
#ifdef FRACTAL_SAMPLE_SYNTH
        if(sampler)sample::bind(*voice->processor,*resources.at(instance.samplePath));
#endif
        require(voice->processor->getNumOutputs()==2&&voice->processor->getNumInputs()==(instrument?0:2),"DSP channel mismatch");
        voice->controls.reserve(voice->ui.getParamsCount());
        for(int index=0;index<voice->ui.getParamsCount();++index) { const float initial=*voice->ui.getParamZone(index);voice->controls.push_back({initial,initial,false}); }
        voice->awake=!instrument; node.voices.push_back(std::move(voice));
      }
      nodes.push_back(std::move(node));
    }
    for(std::size_t i=0;i<nodes.size();++i)require(nodes[i].instrument||used[i]==1,"Effect must appear exactly once in a chain");
    require(std::is_sorted(p.events.begin(),p.events.end(),[](const auto& a,const auto& b){return a.frame<b.frame;}),"Unordered events");
    for(const auto& e:p.events) {
      require(e.instance>=0&&e.instance<int(nodes.size())&&e.frame<frames&&std::isfinite(e.value),"Invalid event");
      auto& node=nodes[e.instance];require(e.voice>=-1&&e.voice<int(node.voices.size()),"Invalid voice");
      for(int v=0;v<int(node.voices.size());++v)if(e.voice<0||e.voice==v) {
        auto& voice=*node.voices[v];int index=voice.ui.getParamIndex(e.parameter.c_str());
        require(index>=0&&e.value>=voice.ui.getParamMin(index)&&e.value<=voice.ui.getParamMax(index),"Unknown/out-of-range parameter");
        changes.push_back({e.frame,voice.ui.getParamZone(index),&voice.controls[index],e.value,&voice,e.parameter=="gate"&&e.value>0});
      }
    }
  }
  void fill() noexcept {
    if(generated>=frames){output.left.fill(0);output.right.fill(0);available=quantum;offset=0;generated+=quantum;return;}
    while(next<changes.size()&&changes[next].frame==generated){auto& e=changes[next++];e.control->scheduled=e.value;if(!e.control->held)*e.zone=e.value;if(e.wake){e.voice->awake=true;e.voice->quiet=0;}}
    auto cursor=tail.load(std::memory_order_relaxed);
    const auto until=head.load(std::memory_order_acquire);
    while(cursor!=until){
      const auto& edit=live[cursor];
      if(edit.delivery==Graph::Delivery::release){edit.control->held=false;*edit.zone=edit.control->scheduled;}
      else {
        if(edit.delivery==Graph::Delivery::touch)edit.control->held=true;
        else edit.control->scheduled=edit.value;
        *edit.zone=edit.value;
      }
      cursor=(cursor+1)%capacity;
    }
    tail.store(cursor,std::memory_order_release);
    auto n=int(std::min<std::uint64_t>(quantum-generated%quantum,frames-generated));
    if(next<changes.size())n=int(std::min<std::uint64_t>(n,changes[next].frame-generated));
    for(auto& b:buffers){b.left.fill(0);b.right.fill(0);}
    for(auto& node:nodes)if(node.instrument)for(auto& ptr:node.voices) {
      auto& v=*ptr;if(!v.awake)continue;float* out[]{v.left.data(),v.right.data()};v.processor->compute(n,nullptr,out);
      auto& b=buffers[node.mixer];for(int i=0;i<n;++i){b.left[i]+=v.left[i];b.right[i]+=v.right[i];}
      // Silence sleeping remains deferred: held low-level voices must not be
      // truncated by a guessed threshold. Work stays bounded to16voices/source.
    }
    for(std::size_t index=0;index<mixers.size();++index){const auto& m=mixers[index];auto& b=buffers[index];
      for(int effect:m.inserts){auto& v=*nodes[effect].voices[0];float* in[]{b.left.data(),b.right.data()};float* out[]{v.left.data(),v.right.data()};v.processor->compute(n,in,out);std::copy_n(v.left.begin(),n,b.left.begin());std::copy_n(v.right.begin(),n,b.right.begin());}
      const float gl=m.mute?0:m.gain*(m.pan>0?1-m.pan:1),gr=m.mute?0:m.gain*(m.pan<0?1+m.pan:1);
      for(int i=0;i<n;++i){float l=b.left[i]*gl,r=b.right[i]*gr;if(!std::isfinite(l)||!std::isfinite(r)){l=r=0;++bad;}if(m.output>=0){buffers[m.output].left[i]+=l;buffers[m.output].right[i]+=r;}else{output.left[i]=l;output.right[i]=r;}}
    }
    generated+=n;available=n;offset=0;
  }
};
Graph::Graph(const Plan& p):impl_(std::make_unique<Impl>(p)){}
Graph::~Graph()=default;
void Graph::process(float* out,std::uint32_t count) noexcept {
  auto& s=*impl_;if(!out)return;
  for(std::uint32_t i=0;i<count;){if(!s.available)s.fill();auto n=std::min<std::uint32_t>(count-i,s.available);for(std::uint32_t j=0;j<n;++j){out[2*(i+j)]=s.output.left[s.offset+j];out[2*(i+j)+1]=s.output.right[s.offset+j];}s.offset+=int(n);s.available-=int(n);s.consumed+=n;i+=n;}
  s.published.store(s.consumed,std::memory_order_release);s.publishedBad.store(s.bad,std::memory_order_release);
}
bool Graph::enqueue(const std::string& instance,const std::vector<std::pair<std::string,float>>& parameters, Delivery delivery) {
  auto& s=*impl_;const auto found=std::find(s.identities.begin(),s.identities.end(),instance);
  if(found==s.identities.end()||parameters.empty()||parameters.size()>128)return false;
  auto& node=s.nodes[std::size_t(found-s.identities.begin())];std::vector<Impl::Live> pending;
  pending.reserve(parameters.size()*node.voices.size());
  for(const auto& [parameter,value]:parameters)for(auto& v:node.voices){const int index=v->ui.getParamIndex(parameter.c_str());if(index<0||(delivery!=Delivery::release&&(!std::isfinite(value)||value<v->ui.getParamMin(index)||value>v->ui.getParamMax(index))))return false;pending.push_back({v->ui.getParamZone(index),&v->controls[index],value,delivery});}
  auto cursor=s.head.load(std::memory_order_relaxed);const auto tail=s.tail.load(std::memory_order_acquire);
  const auto free=(tail+Impl::capacity-cursor-1)%Impl::capacity;
  if(pending.size()>free)return false;
  for(const auto& e:pending){s.live[cursor]=e;cursor=(cursor+1)%Impl::capacity;}
  s.head.store(cursor,std::memory_order_release);return true;
}
void Graph::rewind() noexcept {
  auto& s=*impl_;
  for(auto& node:s.nodes)for(auto& ptr:node.voices){
    auto& voice=*ptr;
    voice.processor->instanceClear();
    voice.awake=!node.instrument;voice.quiet=0;
    for(std::size_t index=0;index<voice.controls.size();++index){
      auto& control=voice.controls[index];
      control.scheduled=control.initial;control.held=false;
      *voice.ui.getParamZone(int(index))=control.initial;
    }
  }
  s.next=0;s.generated=0;s.consumed=0;s.bad=0;s.available=0;s.offset=0;
  s.head.store(0,std::memory_order_relaxed);s.tail.store(0,std::memory_order_relaxed);
  s.published.store(0,std::memory_order_release);s.publishedBad.store(0,std::memory_order_release);
}
std::uint64_t Graph::position()const noexcept{return impl_->published.load(std::memory_order_acquire);}
std::uint64_t Graph::nonfinite()const noexcept{return impl_->publishedBad.load(std::memory_order_acquire);}
}
