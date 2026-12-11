#include "graph.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <vector>

void check(bool ok,const char* message){if(!ok)throw std::runtime_error(message);}
std::vector<float> render(int rate,const std::vector<fractal::Event>& events,const std::vector<int>& blocks,int total=8192){
  fractal::Graph graph(rate,events);std::vector<float> out(total*2);int at=0;std::size_t b=0;
  graph.process(out.data(),0);check(graph.position()==0,"Zero-frame advanced cursor");
  while(at<total){auto n=std::min(blocks[b++%blocks.size()],total-at);graph.process(out.data()+at*2,n);at+=n;check(graph.position()==std::uint64_t(at),"Wrong consumed position");}
  return out;
}
int main() try {
  for(int rate:{48000,44100}){
    auto events=fractal::referenceEvents(rate);events.push_back({317,0,"tune",62});events.push_back({1901,1,"cutoff",900});
    auto ref=render(rate,events,{128});
    for(auto blocks:{std::vector<int>{1},std::vector<int>{17},std::vector<int>{511},std::vector<int>{3,127,16,819,1,256}}){
      auto actual=render(rate,events,blocks);check(std::memcmp(ref.data(),actual.data(),ref.size()*sizeof(float))==0,"Callback partitions changed output");
    }
    bool audible=false;for(auto v:ref){check(std::isfinite(v),"Nonfinite audio");audible|=std::abs(v)>0.0001f;}check(audible,"Silent fixture");
    auto silent=render(rate,{}, {73},512);for(auto v:silent)check(v==0,"No-event graph is not silent");
    auto delayed=render(rate,{{257,0,"gate",1},{289,0,"gate",0}}, {13,128},2048);
    for(int i=0;i<257*2;i++)check(delayed[i]==0,"Note sounded before timestamp");
    bool after=false;for(std::size_t i=257*2;i<delayed.size();i++)after|=std::abs(delayed[i])>0.0001f;check(after,"Timestamped note silent");
  }
  // A partially consumed graph must not affect another instance's DSP state.
  fractal::Graph a(48000,fractal::referenceEvents(48000)),b(48000,{});
  float scratch[34]{};a.process(scratch,17);b.process(scratch,17);
  for(auto v:scratch)check(v==0,"Instances share DSP state");
  bool rejected=false;try{fractal::Graph invalid(96000,{});}catch(const std::invalid_argument&){rejected=true;}check(rejected,"Unsupported rate accepted");
  rejected=false;try{fractal::Graph invalid(48000,{{0,0,"missing",1}});}catch(const std::runtime_error&){rejected=true;}check(rejected,"Missing parameter accepted");
  std::cout<<"PASS: rates, partitions, irregular automation, timestamp onset, silence, independent state, invalid contracts\n";
  return 0;
}catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
