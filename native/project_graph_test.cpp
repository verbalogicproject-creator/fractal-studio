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
  std::cout<<"project graph partition/mute/bounds/identity contracts pass\n";return 0;
}catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
