#define MA_NO_ENGINE
#define MA_NO_RESOURCE_MANAGER
#define MA_NO_NODE_GRAPH
#define MA_NO_DECODING
#define MA_NO_ENCODING
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"
#include "graph.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {
std::string quote(const char* s){std::string o="\"";for(const unsigned char* c=(const unsigned char*)s;*c;c++){if(*c=='"'||*c=='\\'){o+='\\';o+=char(*c);}else if(*c<32){const char* h="0123456789abcdef";o+="\\u00";o+=h[*c>>4];o+=h[*c&15];}else o+=char(*c);}return o+'"';}
int number(const char* s,int lo,int hi){std::size_t n=0;int v=std::stoi(s,&n);if(n!=std::string(s).size()||v<lo||v>hi)throw std::invalid_argument("Invalid numeric argument");return v;}
ma_backend backend(const std::string& s){if(s=="pulseaudio")return ma_backend_pulseaudio;if(s=="alsa")return ma_backend_alsa;if(s=="jack")return ma_backend_jack;if(s=="wasapi")return ma_backend_wasapi;if(s=="null")return ma_backend_null;throw std::invalid_argument("Explicit backend required: pulseaudio/alsa/jack/wasapi/null");}
struct Context {
  ma_context c{};
  Context(ma_backend b){if(ma_context_init(&b,1,nullptr,&c)!=MA_SUCCESS)throw std::runtime_error("Requested backend unavailable");}
  ~Context(){ma_context_uninit(&c);}
};
struct Data {
  fractal::Graph graph;
  std::vector<float> capture;
  std::uint64_t frames=0,captured=0,overBudget=0,nonfinite=0,overflow=0,calls=0,maxNs=0;
  std::atomic<unsigned> notifications{0};
  int rate;
  Data(int r,int seconds):graph(r,fractal::referenceEvents(r,40)),capture(std::size_t(r)*(seconds+2)*2),rate(r){}
};
void callback(ma_device* d,void* output,const void* input,ma_uint32 n) FRACTAL_REALTIME {
  auto& s=*static_cast<Data*>(d->pUserData);auto start=std::chrono::steady_clock::now();
  if(output)s.graph.process(static_cast<float*>(output),n);
  if(input){auto size=std::min<std::uint64_t>(n*2,s.capture.size()-s.captured);const float* in=static_cast<const float*>(input);std::copy_n(in,size,s.capture.data()+s.captured);s.captured+=size;s.overflow+=n*2-size;}
  if(output)for(std::size_t i=0;i<std::size_t(n)*2;i++)s.nonfinite+=!std::isfinite(static_cast<float*>(output)[i]);
  auto ns=std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now()-start).count();
  s.maxNs=std::max(s.maxNs,std::uint64_t(ns));s.overBudget+=std::uint64_t(ns)>std::uint64_t(n)*1000000000/s.rate;s.calls++;s.frames+=n;
}
void notify(const ma_device_notification* n){auto& s=*static_cast<Data*>(n->pDevice->pUserData);s.notifications.fetch_or(1u<<unsigned(n->type),std::memory_order_relaxed);}
struct Device {ma_device d{};bool initialized=false;~Device(){if(initialized)ma_device_uninit(&d);}};
}
int main(int argc,char** argv)try{
  if(argc<3)throw std::invalid_argument("Usage: fractal_device list BACKEND | run MODE BACKEND RATE BUFFER SECONDS PLAY_INDEX CAPTURE_INDEX NEW_OUTPUT_DIR");
  bool list=std::string(argv[1])=="list";
  if((list&&argc!=3)||(!list&&(argc!=10||std::string(argv[1])!="run")))throw std::invalid_argument("Invalid arguments");
  Context context(backend(argv[list?2:3]));ma_device_info *plays=nullptr,*captures=nullptr;ma_uint32 np=0,nc=0;
  if(ma_context_get_devices(&context.c,&plays,&np,&captures,&nc)!=MA_SUCCESS)throw std::runtime_error("Device enumeration failed");
  if(list){std::cout<<"{\"backend\":"<<quote(ma_get_backend_name(context.c.backend))<<",\"playback\":[";for(ma_uint32 i=0;i<np;i++){if(i)std::cout<<',';std::cout<<"{\"index\":"<<i<<",\"name\":"<<quote(plays[i].name)<<'}';}std::cout<<"],\"capture\":[";for(ma_uint32 i=0;i<nc;i++){if(i)std::cout<<',';std::cout<<"{\"index\":"<<i<<",\"name\":"<<quote(captures[i].name)<<'}';}std::cout<<"]}\n";return 0;}
  std::string mode=argv[2];if(mode!="playback"&&mode!="capture"&&mode!="duplex")throw std::invalid_argument("Invalid mode");
  int rate=number(argv[4],44100,48000),buffer=number(argv[5],16,8192),seconds=number(argv[6],1,15),pi=number(argv[7],-1,10000),ci=number(argv[8],-1,10000);
  if(rate!=44100&&rate!=48000)throw std::invalid_argument("Unsupported rate");
  bool play=mode!="capture",capture=mode!="playback";
  if((play&&pi>=int(np))||(capture&&ci>=int(nc)))throw std::invalid_argument("Device index out of range");
  std::filesystem::path dir=argv[9];
  if(!std::filesystem::create_directory(dir))throw std::runtime_error("Output directory must be new");
  Data data(rate,seconds);if(!data.notifications.is_lock_free())throw std::runtime_error("Notification atomic is not lock free");
  auto config=ma_device_config_init(mode=="playback"?ma_device_type_playback:mode=="capture"?ma_device_type_capture:ma_device_type_duplex);
  config.sampleRate=rate;config.periodSizeInFrames=buffer;config.performanceProfile=ma_performance_profile_low_latency;
  config.playback.format=config.capture.format=ma_format_f32;config.playback.channels=config.capture.channels=2;
  if(play&&pi>=0)config.playback.pDeviceID=&plays[pi].id;if(capture&&ci>=0)config.capture.pDeviceID=&captures[ci].id;
  config.dataCallback=callback;config.notificationCallback=notify;config.pUserData=&data;
  Device device;if(ma_device_init(&context.c,&config,&device.d)!=MA_SUCCESS)throw std::runtime_error("Selected device/configuration initialization failed");device.initialized=true;
  for(int pass=0;pass<2;pass++){
    if(ma_device_start(&device.d)!=MA_SUCCESS)throw std::runtime_error("Device start/restart failed");
    std::this_thread::sleep_for(std::chrono::milliseconds(seconds*500));
    if(ma_device_stop(&device.d)!=MA_SUCCESS)throw std::runtime_error("Device stop failed");
  }
  if(capture){std::ofstream out(dir/"capture.f32",std::ios::binary);out.write(reinterpret_cast<char*>(data.capture.data()),data.captured*sizeof(float));out.close();if(!out)throw std::runtime_error("Capture write failed");}
  std::string pn=play?device.d.playback.name:"",cn=capture?device.d.capture.name:"";
  std::ofstream report(dir/"device.json");
  report<<"{\"backend\":"<<quote(ma_get_backend_name(context.c.backend))<<",\"mode\":"<<quote(mode.c_str())<<",\"playbackDevice\":"<<quote(pn.c_str())<<",\"captureDevice\":"<<quote(cn.c_str())<<",\"requestedRate\":"<<rate<<",\"callbackRate\":"<<device.d.sampleRate<<",\"internalPlaybackRate\":"<<device.d.playback.internalSampleRate<<",\"internalCaptureRate\":"<<device.d.capture.internalSampleRate<<",\"requestedBuffer\":"<<buffer<<",\"internalPlaybackPeriod\":"<<device.d.playback.internalPeriodSizeInFrames<<",\"internalCapturePeriod\":"<<device.d.capture.internalPeriodSizeInFrames<<",\"callbacks\":"<<data.calls<<",\"frames\":"<<data.frames<<",\"capturedFrames\":"<<data.captured/2<<",\"captureOverflowSamples\":"<<data.overflow<<",\"nonfiniteOutputSamples\":"<<data.nonfinite<<",\"maxCallbackNs\":"<<data.maxNs<<",\"callbackOverBudgetCount\":"<<data.overBudget<<",\"notificationBits\":"<<data.notifications.load()<<",\"restartPasses\":2,\"physicalLoopbackMeasured\":false,\"deviceLossTested\":false,\"dropoutsMeasured\":false,\"productionQualified\":false}\n";
  report.close();if(!report)throw std::runtime_error("Report write failed");
  std::cout<<"Report: "<<(dir/"device.json").string()<<'\n';return data.calls&&data.nonfinite==0&&data.overflow==0?0:1;
}catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 2;}
