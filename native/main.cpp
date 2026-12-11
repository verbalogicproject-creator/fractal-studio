#include "graph.hpp"
#include <algorithm>
#include <bit>
#include <chrono>
#include <ctime>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iomanip>
#include <stdexcept>
#include <string>
#include <vector>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#endif

double processCpuTime() {
#ifdef _WIN32
  FILETIME created, exited, kernel, user;
  if(!GetProcessTimes(GetCurrentProcess(),&created,&exited,&kernel,&user))throw std::runtime_error("GetProcessTimes failed");
  ULARGE_INTEGER k{},u{};k.LowPart=kernel.dwLowDateTime;k.HighPart=kernel.dwHighDateTime;u.LowPart=user.dwLowDateTime;u.HighPart=user.dwHighDateTime;
  return double(k.QuadPart+u.QuadPart)*1e-7;
#else
  auto ticks=std::clock();if(ticks==std::clock_t(-1))throw std::runtime_error("Process CPU clock unavailable");
  return double(ticks)/CLOCKS_PER_SEC;
#endif
}
int number(const char* s,int lo,int hi){std::size_t pos;int n=std::stoi(s,&pos);if(pos!=std::string(s).size()||n<lo||n>hi)throw std::invalid_argument("Numeric argument out of range");return n;}
int main(int argc,char** argv) try {
  if(argc==3 && std::string(argv[1])=="fixture") {
    int rate=number(argv[2],44100,48000);if(rate!=44100&&rate!=48000)throw std::invalid_argument("Unsupported rate");
    std::cout<<std::setprecision(9)<<"[";bool first=true;
    for(const auto& e:fractal::referenceEvents(rate)){if(!first)std::cout<<',';first=false;std::cout<<"{\"frame\":"<<e.frame<<",\"module\":"<<e.module<<",\"parameter\":\""<<e.parameter<<"\",\"value\":"<<e.value<<'}';}std::cout<<"]\n";return 0;
  }
  if(argc!=5 || std::string(argv[1])!="render")throw std::invalid_argument("Usage: fractal_probe render OUTPUT_DIRECTORY SAMPLE_RATE CALLBACK_FRAMES");
  if constexpr(std::endian::native!=std::endian::little)throw std::runtime_error("f32le requires little endian host");
  const int rate=number(argv[3],44100,48000),block=number(argv[4],1,8192);
  fractal::Graph graph(rate,fractal::referenceEvents(rate));
  const std::uint32_t total=rate*4;std::vector<float> audio(total*2);
  auto begin=std::chrono::steady_clock::now();auto cpuBegin=processCpuTime();
  for(std::uint32_t f=0;f<total;){auto n=std::min<std::uint32_t>(block,total-f);graph.process(audio.data()+f*2,n);f+=n;}
  auto elapsed=std::chrono::duration<double>(std::chrono::steady_clock::now()-begin).count();
  const double cpuSeconds=processCpuTime()-cpuBegin;
  double peak=0,energy=0;for(auto v:audio){if(!std::isfinite(v))throw std::runtime_error("Nonfinite audio");peak=std::max(peak,double(std::abs(v)));energy+=double(v)*v;}
  const std::filesystem::path dir=argv[2];if(!std::filesystem::create_directory(dir))throw std::runtime_error("Output directory must be new");
  std::ofstream raw(dir/"audio.f32",std::ios::binary);raw.write(reinterpret_cast<char*>(audio.data()),audio.size()*sizeof(float));raw.close();if(!raw)throw std::runtime_error("Audio write failed");
  std::ofstream manifest(dir/"render.json");manifest<<"{\"format\":\"f32le\",\"sampleRate\":"<<rate<<",\"channels\":2,\"frames\":"<<total<<",\"data\":\"audio.f32\"}\n";manifest.close();if(!manifest)throw std::runtime_error("Manifest write failed");
  std::cout<<"{\"frames\":"<<total<<",\"sampleRate\":"<<rate<<",\"callbackFrames\":"<<block<<",\"peak\":"<<peak<<",\"rms\":"<<std::sqrt(energy/audio.size())<<",\"renderSeconds\":"<<elapsed<<",\"audioSeconds\":4,\"processCpuSeconds\":"<<cpuSeconds<<",\"processCpuAudioRatioPercent\":"<<cpuSeconds/4*100<<",\"realtimeQualification\":false}\n";
  return peak>0?0:1;
} catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 2;}
