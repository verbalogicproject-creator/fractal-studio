#include "project_graph.hpp"
#include "device_api.hpp"
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <thread>

namespace {
bool advance(fractal::project::Graph& graph, std::uint64_t frame, const std::stop_token* stop=nullptr) {
  std::array<float,512> silence{};
  while(graph.position()<frame&&(!stop||!stop->stop_requested())){
    const auto count=std::uint32_t(std::min<std::uint64_t>(256,frame-graph.position()));
    if(!graph.waitForMedia(count))return false;
    graph.process(silence.data(),count);
  }
  return graph.position()==frame;
}
class RangeLoop {
  const std::uint64_t start, end;
  std::array<std::unique_ptr<fractal::project::Graph>,2> graphs;
  std::atomic<int> ready{1}, retired{-1}, audible{0};
  int active=0;
  std::uint64_t priorBad=0, priorStreamMisses=0;
  std::atomic<std::uint64_t> frame, failures{0}, publishedBad{0}, publishedStreamMisses{0};
  std::jthread refill;
public:
  RangeLoop(const fractal::project::Plan& plan, std::uint64_t first, std::uint64_t finish)
    : start(first),end(finish),frame(first) {
    for(auto& graph:graphs) {
      graph=std::make_unique<fractal::project::Graph>(plan);
      if(!advance(*graph,start))throw std::runtime_error("Playlist disk pre-roll failed");
    }
    refill=std::jthread([this](std::stop_token stopping) {
      while(!stopping.stop_requested()) {
        const int slot=retired.exchange(-1,std::memory_order_acq_rel);
        if(slot<0){std::this_thread::sleep_for(std::chrono::milliseconds(1));continue;}
        auto& graph=*graphs[std::size_t(slot)];
        graph.rewind();
        if(!advance(graph,start,&stopping)||!graph.waitForMedia(512))continue;
        if(!stopping.stop_requested())ready.store(slot,std::memory_order_release);
      }
    });
  }
  void process(float* output, std::uint32_t count) noexcept FRACTAL_REALTIME {
    while(count) {
      auto& graph=*graphs[std::size_t(active)];
      if(graph.position()==end) {
        const int next=ready.exchange(-1,std::memory_order_acq_rel);
        if(next<0){
          failures.fetch_add(1,std::memory_order_relaxed);
          std::fill_n(output,std::size_t(count)*2,0.f);
          break;
        }
        priorBad+=graph.nonfinite();
        priorStreamMisses+=graph.streamUnderruns();
        retired.store(active,std::memory_order_release);
        active=next;
        continue;
      }
      const auto used=std::uint32_t(std::min<std::uint64_t>(count,end-graph.position()));
      graph.process(output,used);
      output+=std::size_t(used)*2;
      count-=used;
    }
    const auto& graph=*graphs[std::size_t(active)];
    audible.store(active,std::memory_order_release);
    frame.store(graph.position(),std::memory_order_release);
    publishedBad.store(priorBad+graph.nonfinite(),std::memory_order_release);
    publishedStreamMisses.store(priorStreamMisses+graph.streamUnderruns(),std::memory_order_release);
  }
  auto meters() const {return graphs[std::size_t(audible.load(std::memory_order_acquire))]->meters();}
  std::uint64_t position() const {return frame.load(std::memory_order_acquire);}
  std::uint64_t underruns() const {return failures.load(std::memory_order_acquire);}
  std::uint64_t nonfinite() const {return publishedBad.load(std::memory_order_acquire);}
  std::uint64_t streamUnderruns() const {return publishedStreamMisses.load(std::memory_order_acquire);}
};
struct Session {
  fractal::project::Graph* graph=nullptr;
  RangeLoop* loop=nullptr;
  std::atomic<std::uint64_t> calls{0},overBudget{0},maxNs{0},clipped{0};
};
void callback(ma_device* device,void* output,const void*,ma_uint32 frames) FRACTAL_REALTIME {
  auto& s=*static_cast<Session*>(device->pUserData);auto* audio=static_cast<float*>(output);
  const auto start=std::chrono::steady_clock::now();
  if(s.loop)s.loop->process(audio,frames);else if(s.graph)s.graph->process(audio,frames);else std::fill_n(audio,frames*2,0.f);
  std::uint64_t clips=0;for(std::size_t i=0;i<std::size_t(frames)*2;++i){clips+=audio[i]>1||audio[i]<-1;audio[i]=std::clamp(audio[i],-1.f,1.f);}
  const auto ns=std::uint64_t(std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now()-start).count());
  s.calls.fetch_add(1,std::memory_order_relaxed);s.clipped.fetch_add(clips,std::memory_order_relaxed);if(ns>std::uint64_t(frames)*1000000000/48000)s.overBudget.fetch_add(1,std::memory_order_relaxed);
  if(ns>s.maxNs.load(std::memory_order_relaxed))s.maxNs.store(ns,std::memory_order_relaxed);
}
void u32(std::ostream& out,std::uint32_t value){for(int i=0;i<4;i++)out.put(char((value>>(i*8))&255));}
void u16(std::ostream& out,std::uint16_t value){out.put(char(value&255));out.put(char(value>>8));}
void render(const fractal::project::Plan& plan,const std::string& path,std::uint64_t first,std::uint64_t end) {
  if(first>=end||end>plan.frames)throw std::invalid_argument("Export range outside project");
  if(end-first>(UINT32_MAX-36)/8)throw std::invalid_argument("Export range exceeds the RIFF WAV size limit");
  if(std::filesystem::exists(path))throw std::runtime_error("Refusing existing render destination");
  fractal::project::Graph graph(plan);std::ofstream out(path,std::ios::binary);if(!out)throw std::runtime_error("Cannot create render");
  // IEEE float WAV preserves mix intent; the device output guard is separately reported.
  if(!advance(graph,first))throw std::runtime_error("Playlist disk pre-roll failed");
  const auto bytes=std::uint32_t((end-first)*8);out.write("RIFF",4);u32(out,36+bytes);out.write("WAVEfmt ",8);u32(out,16);u16(out,3);u16(out,2);u32(out,48000);u32(out,48000*8);u16(out,8);u16(out,32);out.write("data",4);u32(out,bytes);
  std::array<float,512> buffer{};float peak=0;auto start=std::chrono::steady_clock::now();
  for(std::uint64_t at=first;at<end;){auto n=std::uint32_t(std::min<std::uint64_t>(256,end-at));if(!graph.waitForMedia(n))throw std::runtime_error("Playlist disk read-ahead failed");graph.process(buffer.data(),n);for(std::size_t i=0;i<n*2;i++)peak=std::max(peak,std::abs(buffer[i]));out.write(reinterpret_cast<const char*>(buffer.data()),n*8);at+=n;}
  out.close();if(!out||graph.nonfinite()||graph.streamUnderruns())throw std::runtime_error("Render failed/nonfinite output");
  std::cout<<"{\"rendered\":true,\"frames\":"<<(end-first)<<",\"peak\":"<<peak<<",\"renderSeconds\":"<<std::chrono::duration<double>(std::chrono::steady_clock::now()-start).count()<<",\"qualified\":false}\n";
}
}
int main(int argc,char** argv)try {
  if((argc==4||argc==6)&&std::string(argv[1])=="render"){
    const auto plan=fractal::project::readPlan(argv[2]);
    render(plan,argv[3],argc==6?std::stoull(argv[4]):0,argc==6?std::stoull(argv[5]):plan.frames);
    return 0;
  }
  if(argc!=3||std::string(argv[1])!="session")throw std::invalid_argument("Usage: fractal_project render PLAN NEW.wav | session pulseaudio|alsa|wasapi|null");
  const std::string backendName=argv[2];ma_backend backend;
  if(backendName=="pulseaudio")backend=ma_backend_pulseaudio;else if(backendName=="alsa")backend=ma_backend_alsa;else if(backendName=="wasapi")backend=ma_backend_wasapi;else if(backendName=="null")backend=ma_backend_null;else throw std::invalid_argument("Explicit supported backend required");
  ma_context context{};if(ma_context_init(&backend,1,nullptr,&context)!=MA_SUCCESS)throw std::runtime_error("Backend unavailable");
  Session session;std::unique_ptr<fractal::project::Graph> graph;std::unique_ptr<RangeLoop> loop;
  auto config=ma_device_config_init(ma_device_type_playback);config.sampleRate=48000;config.periodSizeInFrames=256;config.playback.format=ma_format_f32;config.playback.channels=2;config.dataCallback=callback;config.pUserData=&session;
  ma_device device{};if(ma_device_init(&context,&config,&device)!=MA_SUCCESS){ma_context_uninit(&context);throw std::runtime_error("Device unavailable");}
  bool playing=false;auto stop=[&](){if(playing){if(ma_device_stop(&device)!=MA_SUCCESS)throw std::runtime_error("Device stop failed");playing=false;}};
  std::cout<<"{\"ready\":true,\"sampleRate\":"<<device.sampleRate<<"}"<<std::endl;
  std::string line;
  while(std::getline(std::cin,line)) {
    try {
      if(line.size()>8192)throw std::invalid_argument("Control line too large");
      std::istringstream command(line);std::string verb;command>>verb;
      if(verb=="prepare"||verb=="loop") {
        std::string path,extra;std::uint64_t frame=0,end=0;
        if(!(command>>std::quoted(path)))throw std::invalid_argument("Expected plan path");
        if(command>>extra){
          std::size_t length=0;frame=std::stoull(extra,&length);
          if(length!=extra.size())throw std::invalid_argument("Invalid prepare position");
        }
        if(verb=="loop"&&!(command>>end))throw std::invalid_argument("Expected loop end");
        if(command>>extra)throw std::invalid_argument("Unexpected prepare arguments");
        // Prepare and preroll off the callback before stopping and replacing the graph.
        const auto plan=fractal::project::readPlan(path);
        if(frame>=plan.frames)throw std::invalid_argument("Prepare position outside project");
        if(verb=="loop") {
          if(end<=frame||end-frame<256||end>plan.frames)throw std::invalid_argument("Invalid loop range");
          auto next=std::make_unique<RangeLoop>(plan,frame,end);
          stop(); session.graph=nullptr; graph.reset(); loop=std::move(next); session.loop=loop.get();
        } else {
          auto next=std::make_unique<fractal::project::Graph>(plan);
          if(!advance(*next,frame)||!next->waitForMedia(512))throw std::runtime_error("Playlist disk pre-roll failed");
          stop(); session.loop=nullptr; loop.reset(); graph=std::move(next); session.graph=graph.get();
        }
      } else if(verb=="params"||verb=="touch"||verb=="release") {
        std::string instance,parameter,extra;std::size_t count;float value;
        if(!(command>>std::quoted(instance)>>count)||count==0||count>128)throw std::invalid_argument("Invalid parameter batch");
        std::vector<std::pair<std::string,float>> parameters;
        for(std::size_t i=0;i<count;++i){if(!(command>>std::quoted(parameter)>>value))throw std::invalid_argument("Invalid parameter value");parameters.push_back({parameter,value});}
        if(command>>extra)throw std::invalid_argument("Trailing parameter data");
        const auto delivery=verb=="touch"?fractal::project::Graph::Delivery::touch:verb=="release"?fractal::project::Graph::Delivery::release:fractal::project::Graph::Delivery::parameter;
        if(!graph||!graph->enqueue(instance,parameters,delivery))throw std::runtime_error("Live parameter batch refused");
      } else if(verb=="play") {if(!graph&&!loop)throw std::runtime_error("Prepare a project first");if(!playing){if(ma_device_start(&device)!=MA_SUCCESS)throw std::runtime_error("Device start failed");playing=true;}}
      else if(verb=="pause"||verb=="stop")stop();
      else if(verb=="quit"){stop();std::cout<<"{\"ok\":true}"<<std::endl;break;}
      else if(verb!="status")throw std::invalid_argument("Unknown transport action");
      std::cout<<"{\"ok\":true,\"playing\":"<<(playing?"true":"false")<<",\"frame\":"<<(loop?loop->position():graph?graph->position():0)<<",\"callbacks\":"<<session.calls.load()<<",\"overBudget\":"<<session.overBudget.load()<<",\"maxCallbackNs\":"<<session.maxNs.load()<<",\"clippedSamples\":"<<session.clipped.load()<<",\"nonfinite\":"<<(loop?loop->nonfinite():graph?graph->nonfinite():0)<<",\"looping\":"<<(loop?"true":"false")<<",\"loopUnderruns\":"<<(loop?loop->underruns():0)<<",\"streamUnderruns\":"<<(loop?loop->streamUnderruns():graph?graph->streamUnderruns():0)<<",\"qualified\":false,\"meters\":[";
      if(playing) {
        const auto meters=loop?loop->meters():graph?graph->meters():std::vector<fractal::project::MeterReading>{};
        bool first=true;
        for(const auto& meter:meters) {
          if(!first)std::cout<<',';
          first=false;
          std::cout<<'['<<std::quoted(meter.instance)<<','<<std::quoted(meter.parameter)<<','<<meter.value<<']';
        }
      }
      std::cout<<"]}"<<std::endl;
    }catch(const std::exception& error){std::cerr<<error.what()<<'\n';std::cout<<"{\"ok\":false,\"message\":\"Native action refused; see host log\"}"<<std::endl;}
  }
  stop();ma_device_uninit(&device);ma_context_uninit(&context);return 0;
}catch(const std::exception& error){std::cerr<<error.what()<<'\n';return 2;}
