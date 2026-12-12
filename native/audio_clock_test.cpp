#include "audio_clock.hpp"
#include <iostream>
#include <stdexcept>
#include <thread>
void check(bool value) { if (!value) throw std::runtime_error("Audio-clock contract failed"); }
int main() try {
  fractal::AudioClock clock; fractal::ClockSnapshot s; std::uint64_t frame = 0;
  check(!clock.read(s)); clock.publish(7, 1000000000, 128); check(clock.read(s));
  check(fractal::mapMidiFrame(s, 7, 1500000000, 48000, frame) && frame == 24128);
  check(fractal::mapMidiFrame(s, 7, 1500000000, 44100, frame) && frame == 22178);
  check(!fractal::mapMidiFrame(s, 8, 1500000000, 48000, frame));
  check(!fractal::mapMidiFrame(s, 7, 999999999, 48000, frame));
  check(!fractal::mapMidiFrame(s, 7, 1500000000, 96000, frame));
  s.epochFrame = UINT64_MAX; check(!fractal::mapMidiFrame(s, 7, 1001000000, 48000, frame));
  std::atomic<bool> done{false};
  std::thread writer([&] { for (std::uint64_t i = 0; i < 20000; ++i) clock.publish(7, 1000000000 + i * 1000, 128 + i); done.store(true); });
  bool consistent = true;
  while (!done.load()) if (clock.read(s)) consistent &= s.callbackNs - 1000000000 == (s.callbackFrame - 128) * 1000 && s.epochFrame == 128;
  writer.join(); check(consistent);
  std::cout << "PASS: callback clock, exact mapping, generation/bounds and concurrent snapshot consistency\n";
  return 0;
} catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 1; }
