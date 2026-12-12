#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace fractal::project {

// One producer owns the file and publishes complete samples. The graph only
// copies from the fixed ring, including during the hardware callback.
class StreamedPcm {
  static constexpr std::uint64_t capacity=16384, chunk=1024;
  static_assert(std::atomic<std::uint64_t>::is_always_lock_free);
  std::ifstream file;
  std::uint64_t sourceFrames=0, sourceOffset=0, length=0;
  std::uint32_t channels=0;
  std::array<std::array<float,2>,capacity> ring{};
  alignas(64) std::atomic<std::uint64_t> consumed{0};
  alignas(64) std::atomic<std::uint64_t> written{0};
  std::atomic<bool> failed{false};

  bool read(std::uint64_t start, std::uint64_t count, float* out) {
    file.seekg(std::streamoff(16+start*sizeof(float)));
    return bool(file.read(reinterpret_cast<char*>(out),std::streamsize(count*sizeof(float))));
  }
public:
  StreamedPcm(const std::string& path, std::uint64_t offset, std::uint64_t duration) : file(path,std::ios::binary),sourceOffset(offset) {
    std::array<char,4> magic{};
    std::uint32_t rate=0, frames=0;
    file.read(magic.data(),magic.size());
    for(auto* field:{&rate,&frames,&channels})file.read(reinterpret_cast<char*>(field),sizeof(*field));
    if(!file||std::endian::native!=std::endian::little||magic!=std::array<char,4>{'F','R','S','1'}||
      rate!=48000||frames<2||frames>48000*20*60||(channels!=1&&channels!=2)) throw std::invalid_argument("Invalid streamed Playlist PCM");
    sourceFrames=frames;
    file.seekg(0,std::ios::end);
    if(file.tellg()!=std::streamoff(16+sourceFrames*channels*sizeof(float))) throw std::invalid_argument("Truncated streamed Playlist PCM");
    length=offset<sourceFrames?std::min(duration,sourceFrames-offset):0;
  }
  std::uint64_t size() const noexcept {return length;}
  bool broken() const noexcept {return failed.load(std::memory_order_acquire);}
  std::uint64_t ready() const noexcept {return written.load(std::memory_order_acquire);}
  bool readyFor(std::uint64_t count) const noexcept {
    return ready()>=std::min(length,consumed.load(std::memory_order_acquire)+count);
  }
  const std::array<float,2>& sample(std::uint64_t at) const noexcept {return ring[at%capacity];}
  void release(std::uint64_t at) noexcept {consumed.store(at,std::memory_order_release);}

  bool fill() {
    if(broken())return false;
    const auto readThrough=consumed.load(std::memory_order_acquire);
    const auto start=std::max(readThrough,written.load(std::memory_order_relaxed));
    const auto limit=std::min(length,readThrough+capacity);
    if(start>=limit)return false;
    const auto count=std::min(chunk,limit-start);
    std::array<float,chunk> left{},right{};
    if(!read(sourceOffset+start,count,left.data())||
      (channels==2&&!read(sourceFrames+sourceOffset+start,count,right.data()))) {
      failed.store(true,std::memory_order_release);
      return false;
    }
    for(std::uint64_t index=0;index<count;++index)ring[(start+index)%capacity]={left[index],channels==2?right[index]:left[index]};
    written.store(start+count,std::memory_order_release);
    return true;
  }
  // Only the producer calls this, while the graph is inactive.
  void rewind() noexcept {
    consumed.store(0,std::memory_order_relaxed);
    written.store(0,std::memory_order_release);
  }
};

class MediaReadAhead {
  std::vector<std::unique_ptr<StreamedPcm>> cursors;
  std::atomic<std::uint64_t> requested{0}, acknowledged{0};
  std::jthread worker;
  static void pause() {std::this_thread::sleep_for(std::chrono::milliseconds(1));}
public:
  StreamedPcm& add(const std::string& path, std::uint64_t offset, std::uint64_t duration) {
    // At most 4 MiB of live stereo PCM rings per graph.
    if(cursors.size()==32)throw std::invalid_argument("Streamed clip graph exceeds the 32-placement bound");
    return *cursors.emplace_back(std::make_unique<StreamedPcm>(path,offset,duration));
  }
  void start() {
    if(cursors.empty())return;
    worker=std::jthread([this](std::stop_token stop){
      while(!stop.stop_requested()){
        const auto generation=requested.load(std::memory_order_acquire);
        if(generation!=acknowledged.load(std::memory_order_relaxed)){
          for(const auto& cursor:cursors)cursor->rewind();
          acknowledged.store(generation,std::memory_order_release);
        }
        bool filled=false;
        for(const auto& cursor:cursors)filled=cursor->fill()||filled;
        if(!filled)pause();
      }
    });
  }
  bool wait(std::uint64_t count) const {
    if(cursors.empty())return true;
    const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(5);
    for(;;){
      if(std::any_of(cursors.begin(),cursors.end(),[](const auto& cursor){return cursor->broken();}))return false;
      if(std::all_of(cursors.begin(),cursors.end(),[count](const auto& cursor){return cursor->readyFor(count);}))return true;
      if(std::chrono::steady_clock::now()>=deadline)return false;
      pause();
    }
  }
  void rewind() noexcept {
    if(cursors.empty())return;
    const auto generation=requested.fetch_add(1,std::memory_order_acq_rel)+1;
    while(acknowledged.load(std::memory_order_acquire)<generation)pause();
  }
};
}
