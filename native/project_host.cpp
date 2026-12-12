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
struct Session {
  fractal::project::Graph* graph=nullptr;
  std::atomic<std::uint64_t> calls{0},overBudget{0},maxNs{0},clipped{0};
};
void callback(ma_device* device,void* output,const void*,ma_uint32 frames) FRACTAL_REALTIME {
  auto& s=*static_cast<Session*>(device->pUserData);auto* audio=static_cast<float*>(output);
  const auto start=std::chrono::steady_clock::now();
  if(s.graph)s.graph->process(audio,frames);else std::fill_n(audio,frames*2,0.f);
  std::uint64_t clips=0;for(std::size_t i=0;i<std::size_t(frames)*2;++i){clips+=audio[i]>1||audio[i]<-1;audio[i]=std::clamp(audio[i],-1.f,1.f);}
  const auto ns=std::uint64_t(std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now()-start).count());
  s.calls.fetch_add(1,std::memory_order_relaxed);s.clipped.fetch_add(clips,std::memory_order_relaxed);if(ns>std::uint64_t(frames)*1000000000/48000)s.overBudget.fetch_add(1,std::memory_order_relaxed);
  if(ns>s.maxNs.load(std::memory_order_relaxed))s.maxNs.store(ns,std::memory_order_relaxed);
}
void u32(std::ostream& out,std::uint32_t value){for(int i=0;i<4;i++)out.put(char((value>>(i*8))&255));}
void u16(std::ostream& out,std::uint16_t value){out.put(char(value&255));out.put(char(value>>8));}
void advance(fractal::project::Graph& graph, std::uint64_t frame) {
  std::array<float,512> silence{};
  while(graph.position()<frame)
    graph.process(silence.data(),std::uint32_t(std::min<std::uint64_t>(256,frame-graph.position())));
}
void render(const fractal::project::Plan& plan,const std::string& path,std::uint64_t first,std::uint64_t end) {
  if(first>=end||end>plan.frames)throw std::invalid_argument("Export range outside project");
  if(std::filesystem::exists(path))throw std::runtime_error("Refusing existing render destination");
  fractal::project::Graph graph(plan);std::ofstream out(path,std::ios::binary);if(!out)throw std::runtime_error("Cannot create render");
  // IEEE float WAV preserves mix intent; the device output guard is separately reported.
  advance(graph,first);
  const auto bytes=std::uint32_t((end-first)*8);out.write("RIFF",4);u32(out,36+bytes);out.write("WAVEfmt ",8);u32(out,16);u16(out,3);u16(out,2);u32(out,48000);u32(out,48000*8);u16(out,8);u16(out,32);out.write("data",4);u32(out,bytes);
  std::array<float,512> buffer{};float peak=0;auto start=std::chrono::steady_clock::now();
  for(std::uint64_t at=first;at<end;){auto n=std::uint32_t(std::min<std::uint64_t>(256,end-at));graph.process(buffer.data(),n);for(std::size_t i=0;i<n*2;i++)peak=std::max(peak,std::abs(buffer[i]));out.write(reinterpret_cast<const char*>(buffer.data()),n*8);at+=n;}
  out.close();if(!out||graph.nonfinite())throw std::runtime_error("Render failed/nonfinite output");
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
  Session session;std::unique_ptr<fractal::project::Graph> graph;
  auto config=ma_device_config_init(ma_device_type_playback);config.sampleRate=48000;config.periodSizeInFrames=256;config.playback.format=ma_format_f32;config.playback.channels=2;config.dataCallback=callback;config.pUserData=&session;
  ma_device device{};if(ma_device_init(&context,&config,&device)!=MA_SUCCESS){ma_context_uninit(&context);throw std::runtime_error("Device unavailable");}
  bool playing=false;auto stop=[&](){if(playing){if(ma_device_stop(&device)!=MA_SUCCESS)throw std::runtime_error("Device stop failed");playing=false;}};
  std::cout<<"{\"ready\":true,\"sampleRate\":"<<device.sampleRate<<"}"<<std::endl;
  std::string line;
  while(std::getline(std::cin,line)) {
    try {
      if(line.size()>8192)throw std::invalid_argument("Control line too large");
      std::istringstream command(line);std::string verb;command>>verb;
      if(verb=="prepare") {
        std::string path,extra;std::uint64_t frame=0;
        if(!(command>>std::quoted(path)))throw std::invalid_argument("Expected plan path");
        if(command>>extra){
          std::size_t length=0;frame=std::stoull(extra,&length);
          if(length!=extra.size()||(command>>extra))throw std::invalid_argument("Invalid prepare position");
        }
        // Prepare and preroll off the callback before stopping and replacing the graph.
        const auto plan=fractal::project::readPlan(path);
        if(frame>=plan.frames)throw std::invalid_argument("Prepare position outside project");
        auto next=std::make_unique<fractal::project::Graph>(plan);
        advance(*next,frame);
        stop();session.graph=nullptr;graph=std::move(next);session.graph=graph.get();
      } else if(verb=="params"||verb=="touch"||verb=="release") {
        std::string instance,parameter,extra;std::size_t count;float value;
        if(!(command>>std::quoted(instance)>>count)||count==0||count>128)throw std::invalid_argument("Invalid parameter batch");
        std::vector<std::pair<std::string,float>> parameters;
        for(std::size_t i=0;i<count;++i){if(!(command>>std::quoted(parameter)>>value))throw std::invalid_argument("Invalid parameter value");parameters.push_back({parameter,value});}
        if(command>>extra)throw std::invalid_argument("Trailing parameter data");
        const auto delivery=verb=="touch"?fractal::project::Graph::Delivery::touch:verb=="release"?fractal::project::Graph::Delivery::release:fractal::project::Graph::Delivery::parameter;
        if(!graph||!graph->enqueue(instance,parameters,delivery))throw std::runtime_error("Live parameter batch refused");
      } else if(verb=="play") {if(!graph)throw std::runtime_error("Prepare a project first");if(!playing){if(ma_device_start(&device)!=MA_SUCCESS)throw std::runtime_error("Device start failed");playing=true;}}
      else if(verb=="pause"||verb=="stop")stop();
      else if(verb=="quit"){stop();std::cout<<"{\"ok\":true}"<<std::endl;break;}
      else if(verb!="status")throw std::invalid_argument("Unknown transport action");
      std::cout<<"{\"ok\":true,\"playing\":"<<(playing?"true":"false")<<",\"frame\":"<<(graph?graph->position():0)<<",\"callbacks\":"<<session.calls.load()<<",\"overBudget\":"<<session.overBudget.load()<<",\"maxCallbackNs\":"<<session.maxNs.load()<<",\"clippedSamples\":"<<session.clipped.load()<<",\"nonfinite\":"<<(graph?graph->nonfinite():0)<<",\"qualified\":false}"<<std::endl;
    }catch(const std::exception& error){std::cerr<<error.what()<<'\n';std::cout<<"{\"ok\":false,\"message\":\"Native action refused; see host log\"}"<<std::endl;}
  }
  stop();ma_device_uninit(&device);ma_context_uninit(&context);return 0;
}catch(const std::exception& error){std::cerr<<error.what()<<'\n';return 2;}
