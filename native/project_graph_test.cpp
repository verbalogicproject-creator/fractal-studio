#include "project_graph.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <vector>
using namespace fractal::project;
void check(bool ok,const char* reason){if(!ok)throw std::runtime_error(reason);}
Plan fixture(){return {20000,{{"bass","studio.synth.psybass",0},{"eq","studio.synth.proeq",0}},{{-1,1,0,false,{1}}},{{0,0,-1,"level",-18},{0,0,0,"freq",55},{0,0,0,"gain",.8f},{0,0,0,"gate",1},{8000,0,0,"gate",0}}};}
std::vector<float> render(const Plan& p,int block){Graph g(p);std::vector<float> out(22000*2);for(int at=0;at<22000;){auto n=std::min(block,22000-at);g.process(out.data()+at*2,n);at+=n;}check(!g.nonfinite(),"Nonfinite output");return out;}
template<class F>void rejects(F f){bool refused=false;try{f();}catch(const std::invalid_argument&){refused=true;}check(refused,"Invalid plan admitted");}
int main()try{
  auto p=fixture(),original=p;const auto reference=render(p,128);
  check(std::any_of(reference.begin(),reference.end(),[](float f){return std::abs(f)>1e-6;}),"Silent fixture");
  for(int block:{1,17,127,511,4096}){auto value=render(p,block);check(!std::memcmp(value.data(),reference.data(),value.size()*sizeof(float)),"Partition changed native project audio");}
  check(std::all_of(reference.begin()+40000,reference.end(),[](float f){return f==0;}),"Output beyond declared end");
  p.mixers[0].mute=true;auto muted=render(p,128);check(std::all_of(muted.begin(),muted.end(),[](float f){return f==0;}),"Mute did not silence");
  p=original;p.mixers[0].inserts.push_back(1);rejects([&]{Graph g(p);});
  p=original;p.events[0].parameter="unknown";rejects([&]{Graph g(p);});
  p=original;p.events[0].value=INFINITY;rejects([&]{Graph g(p);});
  p=original;p.events[0].voice=16;rejects([&]{Graph g(p);});
  p=original;p.mixers[0].output=0;rejects([&]{Graph g(p);});
  p=original;p.instances[0].module="unadmitted";rejects([&]{Graph g(p);});
  {Graph graph(original);check(!graph.enqueue("missing",{{"cutoff",100}}),"Unknown live instance accepted");check(!graph.enqueue("bass",{{"cutoff",100},{"unknown",1}}),"Partial bad live batch accepted");check(graph.enqueue("bass",{{"cutoff",1200}}),"Valid live batch refused");std::vector<float> out(2048);graph.process(out.data(),1024);check(!graph.nonfinite(),"Live batch produced nonfinite audio");check(std::memcmp(out.data(),reference.data(),out.size()*sizeof(float))!=0,"Live cutoff did not change audio");}
  {Graph graph(original);int count=0;while(graph.enqueue("bass",{{"cutoff",500}})){check(++count<4096,"Unbounded live queue");}check(count>0,"Live queue capacity zero");std::vector<float> out(32);graph.process(out.data(),16);check(graph.enqueue("bass",{{"cutoff",600}}),"Drained live queue stayed full");}
  {
    Graph graph(original);
    std::vector<float> scratch(2048), repeated(22000*2);
    check(graph.enqueue("bass",{{"cutoff",1900}},Graph::Delivery::touch),"Touch update refused");
    graph.process(scratch.data(),1024);
    graph.rewind();
    check(graph.position()==0,"Rewind did not reset the frame cursor");
    graph.process(repeated.data(),22000);
    check(std::memcmp(repeated.data(),reference.data(),reference.size()*sizeof(float))==0,"Rewind changed audio or retained Touch state");
  }
  {
    auto routed=original;
    routed.mixers={{2,.25f,0,false,{},false,0,0,{{1,1.f,true,0}}},{2,1,0,false,{}},{-1,1,0,false,{1}}};
    routed.instances[1].mixer=2;
    auto pre=render(routed,317);
    check(pre==reference,"Pre-fader send failed full-gain reference");
    routed.mixers[0].sends[0].pre=false;
    auto post=render(routed,317);
    check(std::any_of(post.begin(),post.end(),[](float f){return std::abs(f)>1e-7;}),"Post-fader send silently failed");
    check(!std::equal(post.begin(),post.end(),pre.begin()),"Pre and post fader taps were identical");
    routed.mixers[0].mute=true;
    auto silent=render(routed,17);
    check(std::all_of(silent.begin(),silent.end(),[](float f){return f==0;}),"Mute leaked through send");
    routed.mixers[0].sends[0].output=0;
    rejects([&]{Graph graph(routed);});
  }
#ifdef FRACTAL_MIX_EFFECTS_TEST
  {
    auto compensated=original;
    compensated.mixers={{2,1,0,false,{},true,7,0,{{1,1.f,true,0}}},{2,1,0,false,{2}},{-1,1,0,false,{1}}};
    compensated.instances[1].mixer=2;
    compensated.instances.push_back({"filter","studio.synth.profilter",1});
    compensated.events.insert(compensated.events.begin(),{0,2,-1,"mix",0});
    const auto both=render(compensated,127);
    compensated.mixers[0].dry=false;
    const auto filtered=render(compensated,17);
    compensated.mixers[0].dry=true;
    compensated.mixers[0].sends.clear();
    const auto direct=render(compensated,511);
    // With mix=0, Pro Filter's dry leg is delayed by exactly seven frames.
    check(std::equal(filtered.begin(),filtered.end(),direct.begin()),"Parallel paths were not aligned");
    for(std::size_t i=0;i<both.size();++i)check(std::abs(both[i]-2*direct[i])<4e-6f,"Aligned branches did not sum");
  }
  {
    auto wet=original;
    wet.mixers={{2,1,0,false,{},false,0,0,{{1,1.f,true,0}}},{2,1,0,false,{2}},{-1,1,0,false,{1}}};
    wet.instances[1].mixer=2;
    wet.instances.push_back({"delay","studio.synth.delay",1});
    wet.events.insert(wet.events.begin(),{{0,2,-1,"sync",0},{0,2,-1,"time_ms",5},{0,2,-1,"feedback",0}});
    const auto echo=render(wet,127);
    auto onset=[](const auto& samples){return std::find_if(samples.begin(),samples.end(),[](float value){return std::abs(value)>1e-7;})-samples.begin();};
    check(onset(echo)>=480&&onset(echo)<1000,"Delay return did not produce the expected wet onset");
    check(echo==render(wet,17),"Delay return changed with callback partition");
  }
#endif
  std::cout<<"project graph partition/mute/bounds/identity contracts pass\n";return 0;
}catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
