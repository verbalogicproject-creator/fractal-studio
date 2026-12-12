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
#include "project_stream.hpp"
#endif

#ifdef FRACTAL_MIX_EFFECTS
#undef FAUSTCLASS
#include "FractalDelayDSP.h"
#undef FAUSTCLASS
#include "FractalProFilterDSP.h"
#endif

#ifdef FRACTAL_SPACE3D
#undef FAUSTCLASS
#include "FractalSpace3dDSP.h"
#endif

#ifdef FRACTAL_PROMB
#undef FAUSTCLASS
#include "FractalProMbDSP.h"
#endif

#ifdef FRACTAL_FM_SYNTH
#undef FAUSTCLASS
#include "FractalFmDSP.h"
#include "fm_chorus.hpp"
#endif

namespace fractal::project {
namespace {
constexpr int quantum=16, voices=16;
#ifdef FRACTAL_SAMPLE_SYNTH
using ResidentResources = std::map<std::string, std::shared_ptr<const sample::Asset>>;
#endif
constexpr std::size_t maxEvents=200000, maxInstances=64, maxMixers=64, maxAudioClips=4096;
void require(bool ok, const char* reason) { if(!ok) throw std::invalid_argument(reason); }
#ifdef FRACTAL_SAMPLE_SYNTH
struct PCM {
  std::uint32_t rate, frames, channels;
  std::vector<float> audio;
};
PCM readPCM(const std::string& path, std::size_t& remaining) {
  require(std::endian::native == std::endian::little, "Resident sample container requires little-endian host");
  std::ifstream file(path, std::ios::binary);
  std::uint32_t rate{}, frames{}, channels{};
  std::array<char,4> magic{};
  file.read(magic.data(), magic.size());
  for(auto* field : {&rate, &frames, &channels}) file.read(reinterpret_cast<char*>(field), sizeof(*field));
  require(bool(file) && magic == std::array<char,4>{'F','R','S','1'} && rate>=8000 && rate<=192000 && frames>=2 && frames<=rate*30 && (channels==1||channels==2), "Malformed resident sample");
  const auto count=std::size_t(frames)*channels;
  require(count<=remaining&&count<=3*1024*1024, "Resident sample graph memory bound exceeded");
  std::vector<float> audio(count);
  require(bool(file.read(reinterpret_cast<char*>(audio.data()), count*sizeof(float))) && file.peek()==std::char_traits<char>::eof(), "Truncated or oversized resident sample");
  require(std::all_of(audio.begin(), audio.end(), [](float v){return std::isfinite(v);}), "Nonfinite resident audio");
  remaining-=count;
  return {rate,frames,channels,std::move(audio)};
}
std::shared_ptr<const sample::Asset> loadResident(const std::string& path, std::size_t& remaining) {
  const auto pcm=readPCM(path,remaining);
  return std::make_shared<const sample::Asset>(int(pcm.rate),std::span(pcm.audio.data(),pcm.frames),
    pcm.channels==2?std::span<const float>(pcm.audio.data()+pcm.frames,pcm.frames):std::span<const float>{});
}
#endif
bool readOnly(const APIUI::ItemType type) {
  return type==APIUI::kHBargraph || type==APIUI::kVBargraph;
}
struct Control { float initial=0, scheduled=0; bool held=false; };
struct Voice {
  std::unique_ptr<dsp> processor;
  APIUI ui;
  std::vector<Control> controls;
  std::array<float,quantum> left{},right{};
  bool awake=false; int quiet=0;
};
struct Node {
  bool instrument;
  int mixer;
  std::vector<std::unique_ptr<Voice>> voices;
#ifdef FRACTAL_FM_SYNTH
  std::unique_ptr<fractal::fm::StereoChorus> chorus;
  Control chorusControl{0.0f, 0.0f, false};
#endif
};
struct Buffer { std::array<float,quantum> left{},right{}; };
#ifdef FRACTAL_SAMPLE_SYNTH
struct PreparedClip {
  const PCM* pcm;
  StreamedPcm* stream;
  int mixer;
  std::uint64_t start,end,offset;
  Fade fadeIn,fadeOut;
  float clipGain;
  static float fadePosition(const Fade& fade, std::uint64_t frame) noexcept {
    if(frame<=fade.start)return 0;
    if(frame>=fade.end)return 1;
    return float(frame-fade.start)/float(fade.end-fade.start);
  }
  float gain(std::uint64_t position) const noexcept {
    const auto gainIn=fadeIn.start<fadeIn.end?fadePosition(fadeIn,position):1.f;
    const auto gainOut=fadeOut.start<fadeOut.end?1.f-fadePosition(fadeOut,position):1.f;
    return clipGain*gainIn*gainOut;
  }
  bool mix(Buffer& buffer, std::uint64_t frame, std::uint64_t limit) const noexcept {
    const auto last=std::min(limit,end);
    if(stream){
      const auto finish=std::min(last,start+stream->size());
      const auto ready=std::min(finish,start+stream->ready());
      const auto first=std::max(frame,start);
      if(first>=finish)return true;
      for(auto at=first;at<ready;++at){
        const auto& stereo=stream->sample(at-start);
        const auto amplitude=gain(at-start+offset);
        buffer.left[at-frame]+=stereo[0]*amplitude;
        buffer.right[at-frame]+=stereo[1]*amplitude;
      }
      stream->release(finish-start);
      return ready==finish;
    }
    for(auto f=std::max(frame,start);f<last;++f) {
      const auto position=f-start+offset;
      const auto source=position*pcm->rate;
      const auto i=source/48000;
      if(i>=pcm->frames)break;
      const auto next=std::min(i+1,std::uint64_t(pcm->frames-1));
      const auto t=float(source%48000)/48000.f;
      const auto read=[&](std::size_t base) {
        const auto a=pcm->audio[base+i], b=pcm->audio[base+next];
        return a+(b-a)*t;
      };
      const auto amplitude=gain(position);
      buffer.left[f-frame]+=read(0)*amplitude;
      buffer.right[f-frame]+=read(pcm->channels==2?pcm->frames:0)*amplitude;
    }
    return true;
  }
};
#endif
struct Alignment {
  std::vector<std::array<float,2>> samples;
  std::size_t cursor=0;
  void add(Buffer& target, const Buffer& feed, int count, float gainL=1, float gainR=1) noexcept {
    for(int i=0;i<count;++i) {
      float left=feed.left[i]*gainL, right=feed.right[i]*gainR;
      if(!samples.empty()) {
        auto& delayed=samples[cursor];
        std::swap(left,delayed[0]); std::swap(right,delayed[1]);
        if(++cursor==samples.size())cursor=0;
      }
      target.left[i]+=left; target.right[i]+=right;
    }
  }
  void rewind() noexcept { std::fill(samples.begin(),samples.end(),std::array<float,2>{});cursor=0; }
};
struct Routing {
  Alignment input,output;
  std::vector<Alignment> sends;
};
bool effect(const std::string& id) {
  return id=="studio.synth.proeq"
#ifdef FRACTAL_MIX_EFFECTS
      ||id=="studio.synth.delay"||id=="studio.synth.profilter"
#endif
#ifdef FRACTAL_SPACE3D
      ||id=="studio.synth.space3d"
#endif
#ifdef FRACTAL_PROMB
      ||id=="studio.synth.promb"
#endif
      ;
}
struct PublishedMeter {
  std::string instance, parameter;
  const float* zone;
  std::atomic<float> value{0.f};
  PublishedMeter(const std::string& instance, const char* parameter, const float* zone)
    : instance(instance),parameter(parameter),zone(zone) {}
};
struct Change { std::uint64_t frame; float* zone; Control* control; float value; Voice* voice; bool wake; };
}
Plan readPlan(const std::string& path) {
  std::ifstream in(path); require(bool(in),"Cannot open prepared plan");
  std::string magic; int version, rate; std::size_t ni,nm,ne,na=0; Plan p;
  require(bool(in>>magic>>version>>rate>>p.frames>>ni>>nm>>ne),"Malformed plan header");
  require(magic=="FRACTAL_PLAN"&&(version>=1&&version<=7)&&rate==48000,"Unsupported native plan version/rate");
  if(version>=4)require(bool(in>>na)&&na<=maxAudioClips,"Audio clip count bound exceeded");
  require(p.frames>0&&p.frames<=48000ull*60*30&&ni<=maxInstances&&nm>0&&nm<=maxMixers&&ne<=maxEvents,"Plan bounds exceeded");
  for(std::size_t i=0;i<ni;++i) { Instance x; require(bool(in>>std::quoted(x.id)>>std::quoted(x.module)>>x.mixer),"Malformed instance");if(version>=2)require(bool(in>>std::quoted(x.samplePath))&&x.samplePath.size()<4096,"Malformed resident path");p.instances.push_back(std::move(x)); }
  for(std::size_t i=0;i<nm;++i) {
    Mixer m; int mute; std::size_t count;
    require(bool(in>>m.output>>m.gain>>m.pan>>mute>>count),"Malformed mixer");
    require((mute==0||mute==1)&&count<=maxInstances,"Invalid mixer flags/count");
    m.mute=mute;
    for(std::size_t j=0;j<count;++j){int index;require(bool(in>>index),"Missing insert");m.inserts.push_back(index);}
    if(version>=3) {
      int dry; std::size_t sends;
      require(bool(in>>dry>>m.outputDelay>>m.inputDelay>>sends)&&(dry==0||dry==1)&&sends<=64,"Malformed mixer routes");
      m.dry=dry!=0;
      for(std::size_t j=0;j<sends;++j) {
        Send send; int pre;
        require(bool(in>>send.output>>send.gain>>pre>>send.delay)&&(pre==0||pre==1),"Malformed send");
        send.pre=pre!=0;
        m.sends.push_back(send);
      }
    }
    p.mixers.push_back(std::move(m));
  }
  for(std::size_t i=0;i<ne;++i){Event e;require(bool(in>>e.frame>>e.instance>>e.voice>>std::quoted(e.parameter)>>e.value),"Malformed event");p.events.push_back(std::move(e));}
  for(std::size_t i=0;i<na;++i) {
    AudioClip clip;
    require(bool(in>>std::quoted(clip.path)>>clip.mixer>>clip.start>>clip.end>>clip.offset),"Malformed audio clip");
    if(version>=5)require(bool(in>>clip.fadeIn.start>>clip.fadeIn.end>>clip.fadeOut.start>>clip.fadeOut.end),
      "Malformed audio fades");
    if(version>=6){
      int streaming=0;
      require(bool(in>>streaming)&&(streaming==0||streaming==1),"Malformed audio streaming flag");
      clip.streaming=streaming!=0;
    }
    if(version>=7)require(bool(in>>clip.clipGain),"Malformed audio clip gain");
    p.audio.push_back(std::move(clip));
  }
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
  std::map<std::string,PCM> clipPCM;
  std::vector<PreparedClip> clips;
  std::vector<const PreparedClip*> activeClips;
  std::size_t nextClip=0;
  MediaReadAhead mediaReadAhead;
#endif
  std::vector<Node> nodes; std::vector<Mixer> mixers; std::vector<Buffer> buffers, sources;
  std::vector<Routing> routing;
  std::vector<Change> changes;
  std::vector<std::unique_ptr<PublishedMeter>> meters;
  std::size_t next=0; std::uint64_t frames=0,generated=0,consumed=0,bad=0;
  std::atomic<std::uint64_t> published{0},publishedBad{0},streamMisses{0};
  int available=0,offset=0,master=-1;
  Buffer output;
  explicit Impl(const Plan& p):mixers(p.mixers),buffers(p.mixers.size()),sources(p.mixers.size()),routing(p.mixers.size()),frames(p.frames) {
    require(p.frames>0&&p.frames<=48000ull*60*30&&p.instances.size()<=maxInstances&&p.mixers.size()>0&&p.mixers.size()<=maxMixers&&p.events.size()<=maxEvents,"Graph bounds exceeded");
    require(head.is_lock_free()&&tail.is_lock_free()&&published.is_lock_free()&&publishedBad.is_lock_free(),"Telemetry must be lock-free");
    std::vector<int> used(p.instances.size());
    std::size_t remainingDelay=48000*8;
    auto allocateDelay=[&](Alignment& buffer,std::uint32_t size) {
      require(size<=remainingDelay,"Mixer compensation buffer bound exceeded");
      remainingDelay-=size;
      buffer.samples.resize(size);
    };
    for(std::size_t i=0;i<mixers.size();++i) {
      const auto& m=mixers[i];
      require(std::isfinite(m.gain)&&m.gain>=0&&m.gain<=4&&std::isfinite(m.pan)&&m.pan>=-1&&m.pan<=1,"Invalid mixer values");
      if(m.output<0){require(master<0,"Multiple masters");master=int(i);}
      else require(m.output>int(i)&&m.output<int(mixers.size()),"Mixer order/cycle invalid");
      require(m.sends.size()<=64,"Send count bound exceeded");
      require(m.output>=0||m.sends.empty(),"Master cannot send");
      auto& route=routing[i];
      allocateDelay(route.input,m.inputDelay);
      allocateDelay(route.output,m.outputDelay);
      route.sends.resize(m.sends.size());
      for(std::size_t j=0;j<m.sends.size();++j) {
        const auto& send=m.sends[j];
        require(send.output>int(i)&&send.output<int(mixers.size())&&std::isfinite(send.gain)&&send.gain>=0&&send.gain<=4,"Invalid send");
        allocateDelay(route.sends[j],send.delay);
      }
      require(m.inserts.size()<=maxInstances,"Insert bound exceeded");
      for(auto index:m.inserts){require(index>=0&&index<int(p.instances.size())&&!used[index]++,"Invalid/shared insert history");require(effect(p.instances[index].module)&&p.instances[index].mixer==int(i),"Insert module/owner mismatch");}
    }
    require(master==int(mixers.size())-1,"Master must be terminal");
#ifdef FRACTAL_SAMPLE_SYNTH
    std::size_t sampleBudget=6*1024*1024; // Shared sample value budget for instruments and Playlist audio.
    require(p.audio.size()<=maxAudioClips,"Audio clip count bound exceeded");
    for(const auto& clip:p.audio) {
      require(clip.mixer>=0&&clip.mixer<int(mixers.size())&&clip.start<clip.end&&clip.end<=frames
        &&clip.offset<=48000ull*60*30&&!clip.path.empty()&&clip.path.size()<4096,"Invalid audio clip");
      const PCM* pcm=nullptr;
      StreamedPcm* stream=nullptr;
      if(clip.streaming)stream=&mediaReadAhead.add(clip.path,clip.offset,clip.end-clip.start);
      else {
        auto resource=clipPCM.find(clip.path);
        if(resource==clipPCM.end())resource=clipPCM.emplace(clip.path,readPCM(clip.path,sampleBudget)).first;
        pcm=&resource->second;
      }
      const auto validFade=[](const Fade& fade){return fade.start<=fade.end&&fade.end<=48000ull*60*30+3000;};
      require(std::isfinite(clip.clipGain)&&clip.clipGain>=0.001f&&clip.clipGain<=7.944f,"Invalid audio clip gain");
      require(validFade(clip.fadeIn)&&validFade(clip.fadeOut),"Invalid audio fades");
      clips.push_back({pcm,stream,clip.mixer,clip.start,clip.end,clip.offset,clip.fadeIn,clip.fadeOut,clip.clipGain});
    }
    std::stable_sort(clips.begin(),clips.end(),[](const auto& a,const auto& b){return a.start<b.start;});
    activeClips.reserve(clips.size());
    mediaReadAhead.start();
    require(mediaReadAhead.wait(512),"Playlist disk read-ahead failed to start");
#else
    require(p.audio.empty(),"Native Playlist audio support is unavailable");
#endif
#ifdef FRACTAL_SPACE3D
    static_assert(sizeof(FractalSpace3dDSP)<=5898240,"Space 3D exceeds its pinned instance budget");
    require(std::count_if(p.instances.begin(),p.instances.end(),[](const auto& item){return item.module=="studio.synth.space3d";})<=8,
      "Space 3D exceeds the 45 MiB graph resource budget");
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
#ifdef FRACTAL_FM_SYNTH
        ||instance.module=="studio.synth.fm"
#endif
        ;
      require(instrument||effect(instance.module),"Unsupported module");
#ifdef FRACTAL_SAMPLE_SYNTH
      const bool sampler = instance.module=="studio.synth.samplesynth";
      if(sampler && !resources.contains(instance.samplePath)) resources.emplace(instance.samplePath,loadResident(instance.samplePath,sampleBudget));
#endif
#ifdef FRACTAL_FM_SYNTH
      const bool fm = instance.module=="studio.synth.fm";
      const int voiceCount = fm ? 8 : (instrument ? voices : 1);
#else
      const int voiceCount = instrument ? voices : 1;
#endif
      Node node{instrument,instance.mixer,{}};
#ifdef FRACTAL_FM_SYNTH
      if(fm) { node.chorus=std::make_unique<fractal::fm::StereoChorus>(); node.chorus->init(48000); }
#endif
      for(int v=0;v<voiceCount;++v) {
        auto voice=std::make_unique<Voice>();
        if(instance.module=="studio.synth.kick")voice->processor=std::make_unique<KickDSP>();
        else if(instance.module=="studio.synth.psybass")voice->processor=std::make_unique<BassDSP>();
#ifdef FRACTAL_KICK_CURVES
        else if(instance.module=="studio.synth.kick.curves")voice->processor=std::make_unique<CurveKickDSP>();
#endif
#ifdef FRACTAL_SAMPLE_SYNTH
        else if(sampler)voice->processor=std::make_unique<ResidentSampleDSP>();
#endif
#ifdef FRACTAL_FM_SYNTH
        else if(fm)voice->processor=std::make_unique<FractalFmDSP>();
#endif
#ifdef FRACTAL_MIX_EFFECTS
        else if(instance.module=="studio.synth.delay")voice->processor=std::make_unique<FractalDelayDSP>();
        else if(instance.module=="studio.synth.profilter")voice->processor=std::make_unique<FractalProFilterDSP>();
#endif
#ifdef FRACTAL_SPACE3D
        else if(instance.module=="studio.synth.space3d")voice->processor=std::make_unique<FractalSpace3dDSP>();
#endif
#ifdef FRACTAL_PROMB
        else if(instance.module=="studio.synth.promb")voice->processor=std::make_unique<FractalProMbDSP>();
#endif
        else voice->processor=std::make_unique<EqDSP>();
        voice->processor->init(48000);voice->processor->buildUserInterface(&voice->ui);
#ifdef FRACTAL_SAMPLE_SYNTH
        if(sampler)sample::bind(*voice->processor,*resources.at(instance.samplePath));
#endif
        require(voice->processor->getNumOutputs()==2&&voice->processor->getNumInputs()==(instrument?0:2),"DSP channel mismatch");
        voice->controls.reserve(voice->ui.getParamsCount());
        for(int index=0;index<voice->ui.getParamsCount();++index) { const float initial=*voice->ui.getParamZone(index);voice->controls.push_back({initial,initial,false}); }
#ifdef FRACTAL_PROMB
        if(instance.module=="studio.synth.promb") {
          constexpr std::array names{"reduction","gr_low","gr_mid","gr_high","input_level","output_level"};
          for(const auto* name:names) {
            const int index=voice->ui.getParamIndex(name);
            require(index>=0 && readOnly(voice->ui.getParamItemType(index)),"Invalid Pro Multiband meter");
            auto meter=std::make_unique<PublishedMeter>(instance.id,name,voice->ui.getParamZone(index));
            require(meter->value.is_lock_free(),"Meter telemetry must be lock-free");
            meters.push_back(std::move(meter));
          }
        }
#endif
        voice->awake=!instrument; node.voices.push_back(std::move(voice));
      }
      nodes.push_back(std::move(node));
    }
    for(std::size_t i=0;i<nodes.size();++i)require(nodes[i].instrument||used[i]==1,"Effect must appear exactly once in a chain");
    require(std::is_sorted(p.events.begin(),p.events.end(),[](const auto& a,const auto& b){return a.frame<b.frame;}),"Unordered events");
    for(const auto& e:p.events) {
      require(e.instance>=0&&e.instance<int(nodes.size())&&e.frame<frames&&std::isfinite(e.value),"Invalid event");
      auto& node=nodes[e.instance];require(e.voice>=-1&&e.voice<int(node.voices.size()),"Invalid voice");
#ifdef FRACTAL_FM_SYNTH
      if(node.chorus&&e.parameter=="chorus") {
        require(e.value>=0.0f&&e.value<=1.0f,"Unknown/out-of-range parameter");
        changes.push_back({e.frame,&node.chorus->mix,&node.chorusControl,e.value,nullptr,false});
        continue;
      }
#endif
      for(int v=0;v<int(node.voices.size());++v)if(e.voice<0||e.voice==v) {
        auto& voice=*node.voices[v];int index=voice.ui.getParamIndex(e.parameter.c_str());
        require(index>=0&&!readOnly(voice.ui.getParamItemType(index))&&e.value>=voice.ui.getParamMin(index)&&e.value<=voice.ui.getParamMax(index),"Unknown/out-of-range parameter");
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
    for(std::size_t i=0;i<buffers.size();++i) {
      buffers[i]={};
      if(mixers[i].inputDelay)sources[i]={};
    }
#ifdef FRACTAL_SAMPLE_SYNTH
    const auto through=generated+n;
    std::erase_if(activeClips,[&](const auto* clip){return clip->end<=generated;});
    while(nextClip<clips.size()&&clips[nextClip].start<through)activeClips.push_back(&clips[nextClip++]);
    for(const auto* clip:activeClips) {
      auto& b=mixers[clip->mixer].inputDelay?sources[clip->mixer]:buffers[clip->mixer];
      if(!clip->mix(b,generated,through))streamMisses.fetch_add(1,std::memory_order_relaxed);
    }
#endif
    for(auto& node:nodes)if(node.instrument) {
      auto& b=mixers[node.mixer].inputDelay?sources[node.mixer]:buffers[node.mixer];
#ifdef FRACTAL_FM_SYNTH
      if(node.chorus) {
        Buffer local{};
        for(auto& ptr:node.voices) {
          auto& v=*ptr;if(!v.awake)continue;float* out[]{v.left.data(),v.right.data()};v.processor->compute(n,nullptr,out);
          for(int i=0;i<n;++i){local.left[i]+=v.left[i];local.right[i]+=v.right[i];}
        }
        node.chorus->process(local.left.data(),local.right.data(),n);
        for(int i=0;i<n;++i){b.left[i]+=local.left[i];b.right[i]+=local.right[i];}
        continue;
      }
#endif
      for(auto& ptr:node.voices) {
        auto& v=*ptr;if(!v.awake)continue;float* out[]{v.left.data(),v.right.data()};v.processor->compute(n,nullptr,out);
        for(int i=0;i<n;++i){b.left[i]+=v.left[i];b.right[i]+=v.right[i];}
        // Silence sleeping remains deferred: held low-level voices must not be
        // truncated by a guessed threshold. Work stays bounded to16voices/source.
      }
    }
    for(std::size_t index=0;index<mixers.size();++index) {
      const auto& m=mixers[index]; auto& b=buffers[index]; auto& route=routing[index];
      if(m.inputDelay)route.input.add(b,sources[index],n);
      for(int effect:m.inserts){auto& v=*nodes[effect].voices[0];float* in[]{b.left.data(),b.right.data()};float* out[]{v.left.data(),v.right.data()};v.processor->compute(n,in,out);std::copy_n(v.left.begin(),n,b.left.begin());std::copy_n(v.right.begin(),n,b.right.begin());}
      const float gl=m.mute?0:m.gain*(m.pan>0?1-m.pan:1),gr=m.mute?0:m.gain*(m.pan<0?1+m.pan:1);
      for(int i=0;i<n;++i) {
        if(!std::isfinite(b.left[i])||!std::isfinite(b.right[i])){b.left[i]=b.right[i]=0;++bad;}
      }
      if(!m.mute)for(std::size_t j=0;j<m.sends.size();++j) {
        const auto& send=m.sends[j];
        route.sends[j].add(buffers[send.output],b,n,send.gain*(send.pre?1.f:gl),send.gain*(send.pre?1.f:gr));
      }
      if(m.output>=0) {
        if(m.dry)route.output.add(buffers[m.output],b,n,gl,gr);
      } else for(int i=0;i<n;++i) {
        output.left[i]=b.left[i]*gl; output.right[i]=b.right[i]*gr;
        if(!std::isfinite(output.left[i])||!std::isfinite(output.right[i])){output.left[i]=output.right[i]=0;++bad;}
      }
    }
    generated+=n;available=n;offset=0;
  }
};
Graph::Graph(const Plan& p):impl_(std::make_unique<Impl>(p)){}
Graph::~Graph()=default;
void Graph::process(float* out,std::uint32_t count) noexcept {
  auto& s=*impl_;if(!out)return;
  for(std::uint32_t i=0;i<count;){if(!s.available)s.fill();auto n=std::min<std::uint32_t>(count-i,s.available);for(std::uint32_t j=0;j<n;++j){out[2*(i+j)]=s.output.left[s.offset+j];out[2*(i+j)+1]=s.output.right[s.offset+j];}s.offset+=int(n);s.available-=int(n);s.consumed+=n;i+=n;}
  for(const auto& meter:s.meters) {
    const float value=*meter->zone;
    if(std::isfinite(value))meter->value.store(value,std::memory_order_relaxed);
  }
  s.published.store(s.consumed,std::memory_order_release);s.publishedBad.store(s.bad,std::memory_order_release);
}
std::vector<MeterReading> Graph::meters() const {
  std::vector<MeterReading> result;
  result.reserve(impl_->meters.size());
  for(const auto& meter:impl_->meters)result.push_back({meter->instance,meter->parameter,meter->value.load(std::memory_order_relaxed)});
  return result;
}
bool Graph::enqueue(const std::string& instance,const std::vector<std::pair<std::string,float>>& parameters, Delivery delivery) {
  auto& s=*impl_;const auto found=std::find(s.identities.begin(),s.identities.end(),instance);
  if(found==s.identities.end()||parameters.empty()||parameters.size()>128)return false;
  auto& node=s.nodes[std::size_t(found-s.identities.begin())];std::vector<Impl::Live> pending;
  pending.reserve(parameters.size()*node.voices.size());
  for(const auto& [parameter,value]:parameters) {
#ifdef FRACTAL_FM_SYNTH
    if(node.chorus&&parameter=="chorus") {
      if(delivery!=Delivery::release&&(!std::isfinite(value)||value<0.0f||value>1.0f))return false;
      pending.push_back({&node.chorus->mix,&node.chorusControl,value,delivery});
      continue;
    }
#endif
    for(auto& v:node.voices){const int index=v->ui.getParamIndex(parameter.c_str());if(index<0||readOnly(v->ui.getParamItemType(index))||(delivery!=Delivery::release&&(!std::isfinite(value)||value<v->ui.getParamMin(index)||value>v->ui.getParamMax(index))))return false;pending.push_back({v->ui.getParamZone(index),&v->controls[index],value,delivery});}
  }
  auto cursor=s.head.load(std::memory_order_relaxed);const auto tail=s.tail.load(std::memory_order_acquire);
  const auto free=(tail+Impl::capacity-cursor-1)%Impl::capacity;
  if(pending.size()>free)return false;
  for(const auto& e:pending){s.live[cursor]=e;cursor=(cursor+1)%Impl::capacity;}
  s.head.store(cursor,std::memory_order_release);return true;
}
void Graph::rewind() noexcept {
  auto& s=*impl_;
  for(auto& node:s.nodes) {
#ifdef FRACTAL_FM_SYNTH
    if(node.chorus) {
      node.chorus->clear();
      node.chorus->mix=node.chorusControl.initial;
      node.chorusControl.scheduled=node.chorusControl.initial;
      node.chorusControl.held=false;
    }
#endif
    for(auto& ptr:node.voices){
      auto& voice=*ptr;
      voice.processor->instanceClear();
      voice.awake=!node.instrument;voice.quiet=0;
      for(std::size_t index=0;index<voice.controls.size();++index){
        auto& control=voice.controls[index];
        control.scheduled=control.initial;control.held=false;
        *voice.ui.getParamZone(int(index))=control.initial;
      }
    }
  }
  for(auto& route:s.routing) {
    route.input.rewind(); route.output.rewind();
    for(auto& send:route.sends)send.rewind();
  }
#ifdef FRACTAL_SAMPLE_SYNTH
  s.activeClips.clear();s.nextClip=0;s.mediaReadAhead.rewind();
#endif
  s.next=0;s.generated=0;s.consumed=0;s.bad=0;s.available=0;s.offset=0;
  s.head.store(0,std::memory_order_relaxed);s.tail.store(0,std::memory_order_relaxed);
  s.published.store(0,std::memory_order_release);s.publishedBad.store(0,std::memory_order_release);
  s.streamMisses.store(0,std::memory_order_release);
}
std::uint64_t Graph::position()const noexcept{return impl_->published.load(std::memory_order_acquire);}
std::uint64_t Graph::nonfinite()const noexcept{return impl_->publishedBad.load(std::memory_order_acquire);}
std::uint64_t Graph::streamUnderruns()const noexcept{return impl_->streamMisses.load(std::memory_order_acquire);}
bool Graph::waitForMedia(std::uint32_t count)const {
#ifdef FRACTAL_SAMPLE_SYNTH
  return impl_->mediaReadAhead.wait(count+quantum);
#else
  (void)count;
  return true;
#endif
}
}
