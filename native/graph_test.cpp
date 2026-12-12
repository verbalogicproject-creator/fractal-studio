#include "graph.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <thread>
#include <limits>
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
std::vector<float> liveRender(int rate,std::vector<fractal::Event> events,const std::vector<int>& blocks,int total=8192) {
  fractal::Graph graph(rate,{});
  std::stable_sort(events.begin(),events.end(),[](auto& a,auto& b){return a.frame<b.frame;});
  for(const auto& e:events) check(graph.enqueue(graph.resolveControl(e.module,e.parameter),e.frame,e.value),"Live fixture enqueue failed");
  std::vector<float> out(total*2);int at=0;std::size_t index=0;
  while(at<total){auto n=std::min(blocks[index++%blocks.size()],total-at);graph.process(out.data()+2*at,n);at+=n;}
  check(graph.liveStats().lateEvents==0,"Prepared live fixture unexpectedly late");
  return out;
}
int main() try {
  for(int rate:{48000,44100}){
    auto events=fractal::referenceEvents(rate);events.push_back({317,0,"tune",62});events.push_back({1901,1,"cutoff",900});
    auto ref=render(rate,events,{128});
    for(auto blocks:{std::vector<int>{1},std::vector<int>{17},std::vector<int>{511},std::vector<int>{3,127,16,819,1,256}}){
      auto actual=render(rate,events,blocks);check(std::memcmp(ref.data(),actual.data(),ref.size()*sizeof(float))==0,"Callback partitions changed output");
    }
    for(auto blocks:{std::vector<int>{1},std::vector<int>{17},std::vector<int>{128},std::vector<int>{511},std::vector<int>{3,127,16,819,1,256}}){
      auto live=liveRender(rate,events,blocks);check(std::memcmp(ref.data(),live.data(),ref.size()*sizeof(float))==0,"Live/prepared schedules diverged");
    }
    bool audible=false;for(auto v:ref){check(std::isfinite(v),"Nonfinite audio");audible|=std::abs(v)>0.0001f;}check(audible,"Silent fixture");
    auto silent=render(rate,{}, {73},512);for(auto v:silent)check(v==0,"No-event graph is not silent");
    auto delayed=render(rate,{{257,0,"gate",1},{289,0,"gate",0}}, {13,128},2048);
    for(int i=0;i<257*2;i++)check(delayed[i]==0,"Note sounded before timestamp");
    bool after=false;for(std::size_t i=257*2;i<delayed.size();i++)after|=std::abs(delayed[i])>0.0001f;check(after,"Timestamped note silent");
  }
  // Late events cannot roll generated DSP state back: disclose and apply at the
  // first unrendered frame. The existing cached15frames remain unchanged.
  {
    fractal::Graph graph(48000,{});float prefix[34]{};graph.process(prefix,17);
    check(graph.generatedThrough()==32,"Wrong generated lookahead");
    check(graph.enqueue(graph.resolveControl(0,"gate"),18,1),"Late event rejected");
    std::vector<float> out(256);graph.process(out.data(),128);
    for(int i=0;i<15*2;i++)check(out[i]==0,"Late event rewrote cached samples");
    auto stats=graph.liveStats();check(stats.applied==1&&stats.lateEvents==1&&stats.maxLateFrames==14,"Late policy not disclosed");
  }
  {
    fractal::Graph graph(48000,{}),other(48000,{});auto gate=graph.resolveControl(0,"gate");
    for(int i=0;i<1023;i++)check(graph.enqueue(gate,0,float(i%2)),"Queue capacity smaller than contract");
    check(!graph.enqueue(gate,0,1),"Queue overflow accepted");
    float out[32]{};graph.process(out,16);
    for(int i=0;i<1023;i++)check(graph.enqueue(gate,16,float(i%2)),"Queue wrap failed");
    graph.process(out,16);check(graph.liveStats().applied==2046,"Accepted events were lost");
    check(!graph.enqueue(gate,15,1),"Out-of-order live event accepted");
    check(!graph.enqueue(other.resolveControl(0,"gate"),32,1),"Foreign handle accepted");
    check(!graph.enqueue(gate,32,std::numeric_limits<float>::quiet_NaN()),"Nonfinite live value accepted");
    check(!graph.enqueue(fractal::ControlHandle{},32,1),"Unresolved handle accepted");
  }
  {
    fractal::Graph graph(48000,{});auto gate=graph.resolveControl(0,"gate");std::atomic<bool> ready{false};std::atomic<int> failures{0};
    std::thread producer([&]{ready.store(true,std::memory_order_release);for(int i=0;i<512;i++)if(!graph.enqueue(gate,0,float(i%2)))failures++;});
    while(!ready.load(std::memory_order_acquire))std::this_thread::yield();
    float out[256]{};for(int i=0;i<64;i++)graph.process(out,128);
    producer.join();graph.process(out,16);
    check(failures.load()==0&&graph.liveStats().accepted==512&&graph.liveStats().applied==512,"SPSC concurrent stream lost events");
  }
  // Explicit tie policy: prepared events apply first, then live insertion order.
  {
    fractal::Graph graph(48000,{{0,0,"gate",1}});auto gate=graph.resolveControl(0,"gate");
    check(graph.enqueue(gate,0,1)&&graph.enqueue(gate,0,0),"Same-frame enqueue failed");
    float out[64]{};graph.process(out,32);
    for(float sample:out)check(sample==0,"Same-frame live ordering changed");
    check(graph.liveStats().applied==2,"Same-frame live events lost");
  }
  // Force producer/consumer overlap across many wraps, with explicit backpressure.
  {
    fractal::Graph graph(48000,{});auto gate=graph.resolveControl(0,"gate");
    constexpr int total=16384;
    std::atomic<bool> done{false},cancel{false};
    std::thread producer([&]{
      for(int i=0;i<total&&!cancel.load(std::memory_order_relaxed);++i)
        while(!graph.enqueue(gate,0,float(i%2))&&!cancel.load(std::memory_order_relaxed))std::this_thread::yield();
      done.store(true,std::memory_order_release);
    });
    float out[32]{};const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(5);
    while(!done.load(std::memory_order_acquire)&&std::chrono::steady_clock::now()<deadline)graph.process(out,16);
    cancel.store(true,std::memory_order_relaxed);producer.join();graph.process(out,16);
    const auto stats=graph.liveStats();
    check(stats.accepted==total&&stats.applied==total,"Concurrent wrap/backpressure lost events or timed out");
  }
  // A partially consumed graph must not affect another instance's DSP state.
  fractal::Graph a(48000,fractal::referenceEvents(48000)),b(48000,{});
  float scratch[34]{};a.process(scratch,17);b.process(scratch,17);
  for(auto v:scratch)check(v==0,"Instances share DSP state");
  bool rejected=false;try{fractal::Graph invalid(96000,{});}catch(const std::invalid_argument&){rejected=true;}check(rejected,"Unsupported rate accepted");
  rejected=false;try{fractal::Graph invalid(48000,{{0,0,"missing",1}});}catch(const std::runtime_error&){rejected=true;}check(rejected,"Missing parameter accepted");
  std::cout<<"PASS: rates/partitions, live/prepared parity, late policy, bounded queue/wrap/concurrency, timestamp onset, silence, state and invalid contracts\n";
  return 0;
}catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
