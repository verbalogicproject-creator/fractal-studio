// Phase 1 Linux ALSA sequencer MIDI timestamp selftest (private client/ports/queue only; main-thread only, never audio callbacks).
// Does NOT qualify physical devices, latency, audio alignment, hardware MIDI, RT safety, or Windows.
#include <iostream>
#include <locale>
#include <sstream>
#include <string>
#include <string_view>
#if defined(__linux__)
#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <optional>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <vector>
#include <alsa/asoundlib.h>
#include <poll.h>
#include <time.h>
#include <unistd.h>
#endif
namespace {
std::string jsonQuote(std::string_view s) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out; out.reserve(s.size() + 8); out.push_back('"');
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { out.push_back('\\'); out.push_back(static_cast<char>(c)); }
    else if (c == '\b') out += "\\b"; else if (c == '\f') out += "\\f";
    else if (c == '\n') out += "\\n"; else if (c == '\r') out += "\\r"; else if (c == '\t') out += "\\t";
    else if (c < 0x20) { out += "\\u00"; out.push_back(kHex[c >> 4]); out.push_back(kHex[c & 0xf]); }
    else out.push_back(static_cast<char>(c));
  }
  out.push_back('"'); return out;
}
void writeClaimsJson(std::ostringstream& o) {
  o << "{\"physicalDeviceTimestampsMeasured\":false,\"physicalLatencyMeasured\":false"
    << ",\"audioClockAlignmentMeasured\":false,\"hardwareMidiTested\":false"
    << ",\"realTimeSafetyProven\":false,\"windowsQualified\":false,\"productionQualified\":false}";
}
int emitFatalError(const std::string& code, const std::string& msg, const char* platform) {
  std::ostringstream o; o.imbue(std::locale::classic());
  o << "{\"schema\":\"fractal.midi_probe.summary.v1\",\"ok\":false,\"errorCode\":" << jsonQuote(code)
    << ",\"errorMessage\":" << jsonQuote(msg) << ",\"platform\":" << jsonQuote(platform) << ",\"claims\":";
  writeClaimsJson(o); o << "}\n";
  std::cerr << code << ": " << msg << '\n'; std::cout << o.str(); return 2;
}

#if defined(__linux__)
namespace fs = std::filesystem;
constexpr int64_t kNsPerSec = 1000000000LL, kTimeoutMs = 5000, kTimeoutNs = kTimeoutMs * 1000000LL;
constexpr int kMaxEvents = 512, kCalibSamplesPerPhase = 5;

struct ProbeError : std::runtime_error {
  std::string code;
  ProbeError(std::string c, const std::string& m) : std::runtime_error(m), code(std::move(c)) {}
};
template <typename T> std::string optJson(const std::optional<T>& v) { return v ? std::to_string(*v) : "null"; }
std::string optStrJson(const std::optional<std::string>& v) { return v ? jsonQuote(*v) : "null"; }
const char* bStr(bool b) { return b ? "true" : "false"; }
const char* eventTypeName(unsigned char t) {
  return (t == SND_SEQ_EVENT_NOTEON) ? "note_on" : (t == SND_SEQ_EVENT_NOTEOFF ? "note_off" : "other");
}
bool parseStrictPositiveInt(std::string_view s, int& out) {
  if (s.empty()) return false;
  for (unsigned char c : s) if (c < '0' || c > '9') return false;
  int v = 0; const auto r = std::from_chars(s.data(), s.data() + s.size(), v);
  if (r.ec != std::errc() || r.ptr != s.data() + s.size()) return false;
  out = v; return true;
}
bool checkedAdd(int64_t a, int64_t b, int64_t& out) {
  if ((b > 0 && a > std::numeric_limits<int64_t>::max() - b) || (b < 0 && a < std::numeric_limits<int64_t>::min() - b)) return false;
  return out = a + b, true;
}
bool checkedSub(int64_t a, int64_t b, int64_t& out) {
  if ((b < 0 && a > std::numeric_limits<int64_t>::max() + b) || (b > 0 && a < std::numeric_limits<int64_t>::min() + b)) return false;
  return out = a - b, true;
}
bool secNsecToNs(int64_t sec, int64_t nsec, int64_t& outNs) {
  if (sec < 0 || nsec < 0 || nsec >= kNsPerSec || sec > (std::numeric_limits<int64_t>::max() - nsec) / kNsPerSec) return false;
  return outNs = sec * kNsPerSec + nsec, true;
}
bool nsToFrameChecked(int64_t relNs, int64_t rate, int64_t& outFrame) {
  if (relNs < 0 || rate <= 0 || rate > std::numeric_limits<int64_t>::max() / kNsPerSec) return false;
  const int64_t sec = relNs / kNsPerSec, rem = relNs % kNsPerSec, frac = (rem * rate) / kNsPerSec;
  if (sec > (std::numeric_limits<int64_t>::max() - frac) / rate) return false;
  return outFrame = sec * rate + frac, true;
}
int64_t readMonotonicNs() {
  timespec ts{}; int64_t ns = 0;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) throw ProbeError("ERR_CLOCK_MONOTONIC", std::string("clock_gettime: ") + std::strerror(errno));
  if (!secNsecToNs(static_cast<int64_t>(ts.tv_sec), static_cast<int64_t>(ts.tv_nsec), ns)) throw ProbeError("ERR_CLOCK_OVERFLOW", "CLOCK_MONOTONIC overflow/invalid");
  return ns;
}
struct PortInfoGuard {
  snd_seq_port_info_t* p = nullptr;
  PortInfoGuard() { if (snd_seq_port_info_malloc(&p) < 0 || !p) throw ProbeError("ERR_ALSA_ALLOC", "port_info_malloc failed"); }
  ~PortInfoGuard() { if (p) snd_seq_port_info_free(p); }
  PortInfoGuard(const PortInfoGuard&) = delete; PortInfoGuard& operator=(const PortInfoGuard&) = delete;
};
struct QueueStatusGuard {
  snd_seq_queue_status_t* p = nullptr;
  QueueStatusGuard() { if (snd_seq_queue_status_malloc(&p) < 0 || !p) throw ProbeError("ERR_ALSA_ALLOC", "queue_status_malloc failed"); }
  ~QueueStatusGuard() { if (p) snd_seq_queue_status_free(p); }
  QueueStatusGuard(const QueueStatusGuard&) = delete; QueueStatusGuard& operator=(const QueueStatusGuard&) = delete;
};
struct AlsaSeqSession {
  snd_seq_t* seq = nullptr;
  int clientId = -1, queueId = -1, outPort = -1, inPort = -1;
  bool queueStarted = false, portTsEnabled = false, portTsReal = false, portTsQueueMatch = false;
  std::string queueName;
  AlsaSeqSession() = default; AlsaSeqSession(const AlsaSeqSession&) = delete; AlsaSeqSession& operator=(const AlsaSeqSession&) = delete;
  ~AlsaSeqSession() {
    if (!seq) return;
    if (inPort >= 0) snd_seq_delete_port(seq, inPort);
    if (outPort >= 0) snd_seq_delete_port(seq, outPort);
    if (queueId >= 0) { if (queueStarted) { snd_seq_stop_queue(seq, queueId, nullptr); snd_seq_drain_output(seq); } snd_seq_free_queue(seq, queueId); }
    snd_seq_close(seq);
  }
  void init() {
    int err = snd_seq_open(&seq, "default", SND_SEQ_OPEN_DUPLEX, SND_SEQ_NONBLOCK);
    if (err < 0 || !seq) throw ProbeError("ERR_ALSA_OPEN", std::string("snd_seq_open: ") + snd_strerror(err));
    if ((err = snd_seq_set_client_name(seq, "fractal_midi_probe_selftest")) < 0)
      throw ProbeError("ERR_ALSA_CLIENT", std::string("set_client_name: ") + snd_strerror(err));
    clientId = snd_seq_client_id(seq);
    if (clientId < 0 || clientId > 252) throw ProbeError("ERR_ALSA_CLIENT", "Invalid ALSA client id");
    queueName = "fractal_midi_q_" + std::to_string(static_cast<long long>(getpid()));
    queueId = snd_seq_alloc_named_queue(seq, queueName.c_str());
    if (queueId < 0) throw ProbeError("ERR_ALSA_QUEUE", std::string("alloc_named_queue: ") + snd_strerror(queueId));
    if (queueId > 252) throw ProbeError("ERR_ALSA_QUEUE", "Invalid ALSA queue id");
    // Private ports only: NO_EXPORT, no SUBS_READ/SUBS_WRITE, no external clients touched.
    const unsigned int pType = SND_SEQ_PORT_TYPE_MIDI_GENERIC | SND_SEQ_PORT_TYPE_APPLICATION;
    auto mkPort = [&](const char* name, unsigned int cap, bool ts) {
      PortInfoGuard p; snd_seq_port_info_set_name(p.p, name); snd_seq_port_info_set_capability(p.p, cap); snd_seq_port_info_set_type(p.p, pType);
      if (ts) { snd_seq_port_info_set_timestamping(p.p, 1); snd_seq_port_info_set_timestamp_real(p.p, 1); snd_seq_port_info_set_timestamp_queue(p.p, queueId); }
      if ((err = snd_seq_create_port(seq, p.p)) < 0) throw ProbeError("ERR_ALSA_PORT", std::string("Create port: ") + snd_strerror(err));
      const int id = snd_seq_port_info_get_port(p.p);
      if (id < 0 || id > 252) throw ProbeError("ERR_ALSA_PORT", "Invalid port id");
      return id;
    };
    outPort = mkPort("selftest_out", SND_SEQ_PORT_CAP_READ | SND_SEQ_PORT_CAP_NO_EXPORT, false);
    inPort = mkPort("selftest_in", SND_SEQ_PORT_CAP_WRITE | SND_SEQ_PORT_CAP_NO_EXPORT, true);
    PortInfoGuard rb;
    if ((err = snd_seq_get_port_info(seq, inPort, rb.p)) < 0) throw ProbeError("ERR_ALSA_PORT", std::string("Readback in port: ") + snd_strerror(err));
    portTsEnabled = snd_seq_port_info_get_timestamping(rb.p) != 0;
    portTsReal = snd_seq_port_info_get_timestamp_real(rb.p) != 0;
    portTsQueueMatch = snd_seq_port_info_get_timestamp_queue(rb.p) == queueId;
    if (!portTsEnabled || !portTsReal || !portTsQueueMatch)
      throw ProbeError("ERR_PORT_TIMESTAMP_CONFIG", "ALSA input port did not retain real-time queue timestamping");
  }
};
bool waitSeqPoll(snd_seq_t* seq, short events, int64_t deadlineNs) {
  for (;;) {
    int64_t remNs = 0; if (!checkedSub(deadlineNs, readMonotonicNs(), remNs) || remNs <= 0) return false;
    const int timeoutMs = static_cast<int>(std::clamp<int64_t>((remNs + 999999LL) / 1000000LL, 1LL, kTimeoutMs));
    const int nfds = snd_seq_poll_descriptors_count(seq, events);
    if (nfds <= 0) throw ProbeError("ERR_ALSA_POLL", "poll_descriptors_count <= 0");
    std::vector<pollfd> pfds(static_cast<size_t>(nfds));
    const int filled = snd_seq_poll_descriptors(seq, pfds.data(), static_cast<unsigned int>(nfds), events);
    if (filled <= 0) throw ProbeError("ERR_ALSA_POLL", "poll_descriptors <= 0");
    const int pr = poll(pfds.data(), static_cast<nfds_t>(filled), timeoutMs);
    if (pr < 0) { if (errno == EINTR) continue; throw ProbeError("ERR_ALSA_POLL", std::string("poll: ") + std::strerror(errno)); }
    if (pr == 0) return false;
    unsigned short revents = 0;
    const int rerr = snd_seq_poll_descriptors_revents(seq, pfds.data(), static_cast<unsigned int>(filled), &revents);
    if (rerr < 0) throw ProbeError("ERR_ALSA_POLL", std::string("poll_revents: ") + snd_strerror(rerr));
    if (revents & (POLLERR | POLLHUP | POLLNVAL)) throw ProbeError("ERR_ALSA_POLL", "ALSA poll error/hangup");
    if (revents & events) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
}
void drainOutputNonblock(snd_seq_t* seq, int64_t deadlineNs) {
  for (int r = snd_seq_drain_output(seq); r != 0; r = snd_seq_drain_output(seq)) {
    if (r > 0 || r == -EAGAIN) { if (!waitSeqPoll(seq, POLLOUT, deadlineNs)) throw ProbeError("ERR_TIMEOUT", "Timed out draining ALSA output"); continue; }
    throw ProbeError("ERR_ALSA_DRAIN", std::string("drain_output: ") + snd_strerror(r));
  }
}
void sendEventNonblock(snd_seq_t* seq, snd_seq_event_t& ev, int64_t deadlineNs) {
  for (int r = snd_seq_event_output_direct(seq, &ev); r < 0; r = snd_seq_event_output_direct(seq, &ev)) {
    if (r == -EAGAIN) { if (!waitSeqPoll(seq, POLLOUT, deadlineNs)) throw ProbeError("ERR_TIMEOUT", "Timed out sending ALSA event"); continue; }
    throw ProbeError("ERR_ALSA_SEND", std::string("event_output_direct: ") + snd_strerror(r));
  }
}

struct CalibSample {
  const char* phase = "pre"; int64_t monoBeforeNs = 0, monoAfterNs = 0, bracketWidthNs = 0, queueNs = 0;
  uint32_t queueSec = 0, queueNsec = 0; unsigned int queueRunning = 0;
  int64_t offsetMinNs = 0, offsetMidNs = 0, offsetMaxNs = 0, uncertaintyHalfWidthNs = 0;
};
CalibSample sampleQueueMapping(snd_seq_t* seq, int queueId, QueueStatusGuard& qs, const char* phase) {
  CalibSample s; s.phase = phase; s.monoBeforeNs = readMonotonicNs();
  const int err = snd_seq_get_queue_status(seq, queueId, qs.p);
  s.monoAfterNs = readMonotonicNs();
  if (err < 0) throw ProbeError("ERR_ALSA_QUEUE_STATUS", std::string("get_queue_status: ") + snd_strerror(err));
  if (!checkedSub(s.monoAfterNs, s.monoBeforeNs, s.bracketWidthNs) || s.bracketWidthNs < 0) throw ProbeError("ERR_CLOCK_MONOTONIC", "Non-monotonic bracket");
  const snd_seq_real_time_t* rt = snd_seq_queue_status_get_real_time(qs.p);
  if (!rt) throw ProbeError("ERR_ALSA_QUEUE_STATUS", "Null queue real_time");
  s.queueSec = rt->tv_sec; s.queueNsec = rt->tv_nsec; s.queueRunning = snd_seq_queue_status_get_status(qs.p);
  if (!secNsecToNs(static_cast<int64_t>(rt->tv_sec), static_cast<int64_t>(rt->tv_nsec), s.queueNs)) throw ProbeError("ERR_QUEUE_MATH_OVERFLOW", "Queue real_time overflow/invalid");
  int64_t midMono = 0;
  if (!checkedAdd(s.monoBeforeNs, s.bracketWidthNs / 2, midMono) || !checkedSub(s.monoBeforeNs, s.queueNs, s.offsetMinNs) ||
      !checkedSub(midMono, s.queueNs, s.offsetMidNs) || !checkedSub(s.monoAfterNs, s.queueNs, s.offsetMaxNs))
    throw ProbeError("ERR_QUEUE_MATH_OVERFLOW", "Queue offset arithmetic overflow");
  s.uncertaintyHalfWidthNs = (s.bracketWidthNs / 2) + (s.bracketWidthNs & 1LL); return s;
}
struct SentRecord { int index = 0, sourceClient = 0, sourcePort = 0, destClient = 0, destPort = 0; unsigned char typeCode = 0, channel = 0, key = 0, velocity = 0; int64_t sendMonoNs = 0; };
struct RecvRecord {
  int index = 0, sourceClient = 0, sourcePort = 0, destClient = 0, destPort = 0;
  unsigned char typeCode = 0, channel = 0, key = 0, velocity = 0, flags = 0, queue = 0;
  bool timestampRealFlag = false, timestampRelativeFlag = false, queueMatchesOwn = false;
  std::optional<uint32_t> rawTimeSec, rawTimeNsec, rawTick;
  std::optional<int64_t> rawQueueNs, mappedMonotonicNs, relativeToEpochNs, mappedFrame, receiveMinusMappedNs;
  int64_t receiveMonotonicNs = 0;
  bool timestampValid = false, timestampNegative = false, timestampUnordered = false, matchesSent = false;
};
void writeNewFile(const fs::path& p, const std::string& content) {
  std::error_code ec;
  if (fs::exists(fs::symlink_status(p, ec))) throw ProbeError("ERR_OUTPUT_EXISTS", "Refusing overwrite: " + p.filename().string());
  std::ofstream f(p, std::ios::out | std::ios::binary | std::ios::trunc);
  f.write(content.data(), static_cast<std::streamsize>(content.size())); f.close();
  if (!f) throw ProbeError("ERR_IO", "Failed writing " + p.filename().string());
}

int runSelftest(int rate, int count, const fs::path& outDir) {
  AlsaSeqSession session; session.init(); QueueStatusGuard qs;
  int64_t deadlineNs = 0;
  if (!checkedAdd(readMonotonicNs(), kTimeoutNs, deadlineNs)) throw ProbeError("ERR_QUEUE_MATH_OVERFLOW", "Deadline overflow");
  int err = snd_seq_start_queue(session.seq, session.queueId, nullptr);
  if (err < 0) throw ProbeError("ERR_ALSA_QUEUE_START", std::string("start_queue: ") + snd_strerror(err));
  session.queueStarted = true; drainOutputNonblock(session.seq, deadlineNs);

  const int64_t fixtureClockEpochNs = readMonotonicNs();
  std::vector<CalibSample> calibs; calibs.reserve(kCalibSamplesPerPhase * 2);
  for (int i = 0; i < kCalibSamplesPerPhase; ++i) {
    CalibSample s = sampleQueueMapping(session.seq, session.queueId, qs, "pre");
    if (s.queueRunning == 0) throw ProbeError("ERR_QUEUE_NOT_RUNNING", "ALSA queue not running after start");
    calibs.push_back(s);
  }
  size_t bestPreIdx = 0;
  for (size_t i = 1; i < calibs.size(); ++i) if (calibs[i].bracketWidthNs < calibs[bestPreIdx].bracketWidthNs) bestPreIdx = i;
  const int64_t anchorOffsetNs = calibs[bestPreIdx].offsetMidNs;

  std::vector<SentRecord> sent; sent.reserve(static_cast<size_t>(count));
  std::vector<RecvRecord> recvd; recvd.reserve(static_cast<size_t>(count));
  std::array<std::array<int, 128>, 16> held{};
  int sentOn = 0, sentOff = 0, recvOn = 0, recvOff = 0, exactMatches = 0, mismatches = 0, unexpectedEvents = 0;
  int unmatchedOffs = 0, missingRealTs = 0, negTs = 0, invalidTs = 0, unorderedRaw = 0, unorderedFrames = 0;
  bool timedOut = false, inputOverrun = false;
  std::optional<int64_t> prevRawQueueNs, prevMappedMonoNs, prevMappedFrame, firstMappedFrame, lastMappedFrame, minRecvMinusMapNs, maxRecvMinusMapNs;
  const int64_t paceUs = (count <= 64) ? 500 : (count <= 256 ? 250 : 100);

  for (int i = 0; i < count; ++i) {
    const int pair = i / 2; const bool isOn = (i % 2) == 0;
    const unsigned char ch = static_cast<unsigned char>(pair % 16), key = static_cast<unsigned char>(36 + (pair % 48));
    const unsigned char vel = isOn ? static_cast<unsigned char>(64 + (pair % 63)) : 0;
    snd_seq_event_t ev; snd_seq_ev_clear(&ev);
    snd_seq_ev_set_source(&ev, static_cast<unsigned char>(session.outPort));
    snd_seq_ev_set_dest(&ev, static_cast<unsigned char>(session.clientId), static_cast<unsigned char>(session.inPort));
    snd_seq_ev_set_direct(&ev); // Direct delivery; never fabricate sender timestamps.
    if (isOn) { snd_seq_ev_set_noteon(&ev, ch, key, vel); ++sentOn; } else { snd_seq_ev_set_noteoff(&ev, ch, key, vel); ++sentOff; }
    const int64_t sendMono = readMonotonicNs();
    sendEventNonblock(session.seq, ev, deadlineNs);
    sent.push_back(SentRecord{i, session.clientId, session.outPort, session.clientId, session.inPort, ev.type, ch, key, vel, sendMono});

    for (bool gotEvent = false; !gotEvent;) {
      snd_seq_event_t* inEv = nullptr; const int r = snd_seq_event_input(session.seq, &inEv);
      if (r >= 0) {
        if (!inEv) throw ProbeError("ERR_ALSA_INPUT", "event_input returned null event");
        const int64_t recvMono = readMonotonicNs();
        RecvRecord rec; rec.index = static_cast<int>(recvd.size());
        rec.sourceClient = inEv->source.client; rec.sourcePort = inEv->source.port;
        rec.destClient = inEv->dest.client; rec.destPort = inEv->dest.port;
        rec.typeCode = inEv->type; rec.flags = inEv->flags; rec.queue = inEv->queue; rec.receiveMonotonicNs = recvMono;
        rec.timestampRealFlag = (inEv->flags & SND_SEQ_TIME_STAMP_MASK) == SND_SEQ_TIME_STAMP_REAL;
        rec.timestampRelativeFlag = (inEv->flags & SND_SEQ_TIME_MODE_MASK) == SND_SEQ_TIME_MODE_REL;
        rec.queueMatchesOwn = (inEv->queue == static_cast<unsigned char>(session.queueId));
        if (inEv->type == SND_SEQ_EVENT_NOTEON || inEv->type == SND_SEQ_EVENT_NOTEOFF) {
          rec.channel = inEv->data.note.channel; rec.key = inEv->data.note.note; rec.velocity = inEv->data.note.velocity;
          if (rec.channel < 16 && rec.key < 128) {
            if (inEv->type == SND_SEQ_EVENT_NOTEON && rec.velocity > 0) { ++recvOn; ++held[rec.channel][rec.key]; }
            else { ++recvOff; if (held[rec.channel][rec.key] > 0) --held[rec.channel][rec.key]; else ++unmatchedOffs; }
          } else { ++unexpectedEvents; }
        } else { ++unexpectedEvents; }
        const SentRecord& exp = sent[static_cast<size_t>(i)];
        rec.matchesSent = (rec.typeCode == exp.typeCode && rec.channel == exp.channel && rec.key == exp.key &&
                           rec.velocity == exp.velocity && rec.sourceClient == exp.sourceClient &&
                           rec.sourcePort == exp.sourcePort && rec.destClient == exp.destClient && rec.destPort == exp.destPort);
        if (rec.matchesSent) ++exactMatches; else ++mismatches;
        if (rec.timestampRealFlag) { rec.rawTimeSec = inEv->time.time.tv_sec; rec.rawTimeNsec = inEv->time.time.tv_nsec; }
        else { rec.rawTick = inEv->time.tick; }
        if (!rec.timestampRealFlag) { ++missingRealTs; ++invalidTs; }
        else if (rec.timestampRelativeFlag || !rec.queueMatchesOwn) { ++invalidTs; }
        else {
          int64_t qNs = 0, mappedMono = 0, relNs = 0, frame = 0;
          if (!secNsecToNs(static_cast<int64_t>(inEv->time.time.tv_sec), static_cast<int64_t>(inEv->time.time.tv_nsec), qNs) ||
              !checkedAdd(qNs, anchorOffsetNs, mappedMono) || !checkedSub(mappedMono, fixtureClockEpochNs, relNs)) { ++invalidTs; }
          else {
            rec.rawQueueNs = qNs; rec.mappedMonotonicNs = mappedMono; rec.relativeToEpochNs = relNs;
            if (prevRawQueueNs && qNs < *prevRawQueueNs) { rec.timestampUnordered = true; ++unorderedRaw; }
            int64_t diffNs = 0;
            if (checkedSub(recvMono, mappedMono, diffNs)) {
              rec.receiveMinusMappedNs = diffNs;
              minRecvMinusMapNs = minRecvMinusMapNs ? std::min(*minRecvMinusMapNs, diffNs) : diffNs;
              maxRecvMinusMapNs = maxRecvMinusMapNs ? std::max(*maxRecvMinusMapNs, diffNs) : diffNs;
            }
            if (relNs < 0) { rec.timestampNegative = true; ++negTs; ++invalidTs; }
            else if (!nsToFrameChecked(relNs, static_cast<int64_t>(rate), frame)) { ++invalidTs; }
            else {
              rec.mappedFrame = frame; rec.timestampValid = true;
              if (!firstMappedFrame) firstMappedFrame = frame;
              lastMappedFrame = frame;
              if ((prevMappedMonoNs && mappedMono < *prevMappedMonoNs) || (prevMappedFrame && frame < *prevMappedFrame)) { rec.timestampUnordered = true; ++unorderedFrames; }
              prevMappedMonoNs = mappedMono; prevMappedFrame = frame;
            }
            prevRawQueueNs = qNs;
          }
        }
        recvd.push_back(rec); gotEvent = true;
      } else if (r == -ENOSPC) { inputOverrun = true; break; }
      else if (r == -EAGAIN) { if (!waitSeqPoll(session.seq, POLLIN, deadlineNs)) { timedOut = true; break; } }
      else { throw ProbeError("ERR_ALSA_INPUT", std::string("event_input: ") + snd_strerror(r)); }
    }
    if (timedOut || inputOverrun) break;
    int64_t remNs = 0;
    if (i + 1 < count && checkedSub(deadlineNs, readMonotonicNs(), remNs) && remNs > kNsPerSec)
      std::this_thread::sleep_for(std::chrono::microseconds(paceUs));
  }

  const int extraPending = snd_seq_event_input_pending(session.seq, 1);
  if (extraPending < 0) throw ProbeError("ERR_ALSA_INPUT", std::string("event_input_pending: ") + snd_strerror(extraPending));
  if (extraPending > 0) unexpectedEvents += extraPending;
  for (int i = 0; i < kCalibSamplesPerPhase; ++i) {
    CalibSample s = sampleQueueMapping(session.seq, session.queueId, qs, "post");
    if (s.queueRunning == 0) throw ProbeError("ERR_QUEUE_NOT_RUNNING", "ALSA queue stopped during selftest");
    calibs.push_back(s);
  }
  size_t bestPostIdx = kCalibSamplesPerPhase;
  for (size_t i = kCalibSamplesPerPhase + 1; i < calibs.size(); ++i) if (calibs[i].bracketWidthNs < calibs[bestPostIdx].bracketWidthNs) bestPostIdx = i;
  int64_t minWidth = calibs[0].bracketWidthNs, maxWidth = calibs[0].bracketWidthNs, minOffLow = calibs[0].offsetMinNs, maxOffHigh = calibs[0].offsetMaxNs;
  for (const auto& s : calibs) { minWidth = std::min(minWidth, s.bracketWidthNs); maxWidth = std::max(maxWidth, s.bracketWidthNs); minOffLow = std::min(minOffLow, s.offsetMinNs); maxOffHigh = std::max(maxOffHigh, s.offsetMaxNs); }
  int64_t offsetDriftNs = 0, combinedSpanNs = 0;
  if (!checkedSub(calibs[bestPostIdx].offsetMidNs, calibs[bestPreIdx].offsetMidNs, offsetDriftNs) || !checkedSub(maxOffHigh, minOffLow, combinedSpanNs) || combinedSpanNs < 0)
    throw ProbeError("ERR_QUEUE_MATH_OVERFLOW", "Calibration uncertainty math overflow");
  const int64_t combinedUncertaintyNs = (combinedSpanNs / 2) + (combinedSpanNs & 1LL);
  int heldRemaining = 0; for (const auto& chArr : held) for (int n : chArr) heldRemaining += n;
  const int pairs = count / 2;
  const bool nondecreasingFrames = (unorderedFrames == 0 && unorderedRaw == 0 && static_cast<int>(recvd.size()) == count && invalidTs == 0);
  std::optional<std::string> failCode, failMsg;
  auto setFail = [&](const char* c, const char* m) { failCode = c; failMsg = m; };
  if (inputOverrun) setFail("ERR_ALSA_INPUT_OVERRUN", "ALSA input buffer overrun (-ENOSPC)");
  else if (timedOut) setFail("ERR_TIMEOUT", "Finite 5s poll timeout reached before all events received");
  else if (missingRealTs > 0) setFail("ERR_MISSING_REAL_TIMESTAMP", "ALSA did not supply real timestamps on all received events");
  else if (negTs > 0) setFail("ERR_NEGATIVE_TIMESTAMP", "Negative mapped timestamp relative to fixture clock epoch");
  else if (invalidTs > 0) setFail("ERR_INVALID_TIMESTAMP", "Invalid or mismatched queue timestamp encountered");
  else if (unorderedRaw > 0 || unorderedFrames > 0) setFail("ERR_UNORDERED_TIMESTAMP", "Non-monotonic raw or mapped timestamps detected");
  else if (static_cast<int>(recvd.size()) != count || recvOn != pairs || recvOff != pairs || exactMatches != count || mismatches > 0 || unexpectedEvents > 0) setFail("ERR_MESSAGE_MISMATCH", "Sent/received MIDI note-on/note-off messages did not match exactly");
  else if (heldRemaining != 0 || unmatchedOffs != 0) setFail("ERR_HELD_NOTES", "Note-off tracking left held notes or unmatched note-offs");
  const bool ok = !failCode.has_value();

  std::ostringstream tr, sm; tr.imbue(std::locale::classic()); sm.imbue(std::locale::classic());
  tr << "{\"schema\":\"fractal.midi_probe.trace.v1\",\"platform\":\"linux-alsa-seq\",\"sampleRate\":" << rate << ",\"eventCount\":" << count
     << ",\"pairCount\":" << pairs << ",\"fixtureClockEpochNs\":" << fixtureClockEpochNs << ",\"calibrationSamples\":[";
  for (size_t i = 0; i < calibs.size(); ++i) {
    const auto& s = calibs[i]; if (i) tr << ',';
    tr << "{\"phase\":" << jsonQuote(s.phase) << ",\"monoBeforeNs\":" << s.monoBeforeNs << ",\"monoAfterNs\":" << s.monoAfterNs << ",\"bracketWidthNs\":" << s.bracketWidthNs
       << ",\"queueSec\":" << s.queueSec << ",\"queueNsec\":" << s.queueNsec << ",\"queueNs\":" << s.queueNs << ",\"queueRunning\":" << s.queueRunning
       << ",\"offsetMinNs\":" << s.offsetMinNs << ",\"offsetMidNs\":" << s.offsetMidNs << ",\"offsetMaxNs\":" << s.offsetMaxNs << ",\"uncertaintyHalfWidthNs\":" << s.uncertaintyHalfWidthNs << '}';
  }
  tr << "],\"sent\":[";
  for (size_t i = 0; i < sent.size(); ++i) {
    const auto& s = sent[i]; if (i) tr << ',';
    tr << "{\"index\":" << s.index << ",\"type\":" << jsonQuote(eventTypeName(s.typeCode)) << ",\"typeCode\":" << int(s.typeCode) << ",\"channel\":" << int(s.channel)
       << ",\"key\":" << int(s.key) << ",\"velocity\":" << int(s.velocity) << ",\"sourceClient\":" << s.sourceClient << ",\"sourcePort\":" << s.sourcePort
       << ",\"destClient\":" << s.destClient << ",\"destPort\":" << s.destPort << ",\"sendMonotonicNs\":" << s.sendMonoNs << '}';
  }
  tr << "],\"received\":[";
  for (size_t i = 0; i < recvd.size(); ++i) {
    const auto& r = recvd[i]; if (i) tr << ',';
    tr << "{\"index\":" << r.index << ",\"type\":" << jsonQuote(eventTypeName(r.typeCode)) << ",\"typeCode\":" << int(r.typeCode) << ",\"channel\":" << int(r.channel)
       << ",\"key\":" << int(r.key) << ",\"velocity\":" << int(r.velocity) << ",\"sourceClient\":" << r.sourceClient << ",\"sourcePort\":" << r.sourcePort
       << ",\"destClient\":" << r.destClient << ",\"destPort\":" << r.destPort << ",\"flags\":" << int(r.flags) << ",\"timestampRealFlag\":" << bStr(r.timestampRealFlag)
       << ",\"timestampRelativeFlag\":" << bStr(r.timestampRelativeFlag) << ",\"queue\":" << int(r.queue) << ",\"queueMatchesOwn\":" << bStr(r.queueMatchesOwn)
       << ",\"rawTimeSec\":" << optJson(r.rawTimeSec) << ",\"rawTimeNsec\":" << optJson(r.rawTimeNsec) << ",\"rawTick\":" << optJson(r.rawTick)
       << ",\"rawQueueNs\":" << optJson(r.rawQueueNs) << ",\"mappedMonotonicNs\":" << optJson(r.mappedMonotonicNs) << ",\"relativeToEpochNs\":" << optJson(r.relativeToEpochNs)
       << ",\"mappedFrame\":" << optJson(r.mappedFrame) << ",\"receiveMonotonicNs\":" << r.receiveMonotonicNs << ",\"receiveMinusMappedNs\":" << optJson(r.receiveMinusMappedNs)
       << ",\"timestampValid\":" << bStr(r.timestampValid) << ",\"timestampNegative\":" << bStr(r.timestampNegative) << ",\"timestampUnordered\":" << bStr(r.timestampUnordered)
       << ",\"matchesSent\":" << bStr(r.matchesSent) << '}';
  }
  tr << "]}\n";
  sm << "{\"schema\":\"fractal.midi_probe.summary.v1\",\"ok\":" << bStr(ok) << ",\"errorCode\":" << optStrJson(failCode) << ",\"errorMessage\":" << optStrJson(failMsg)
     << ",\"platform\":\"linux-alsa-seq\",\"mode\":\"selftest\",\"sampleRate\":" << rate << ",\"requestedCount\":" << count << ",\"pairCount\":" << pairs << ",\"timeoutMs\":" << kTimeoutMs
     << ",\"alsa\":{\"clientId\":" << session.clientId << ",\"outputPort\":" << session.outPort << ",\"inputPort\":" << session.inPort << ",\"queueId\":" << session.queueId
     << ",\"queueName\":" << jsonQuote(session.queueName) << ",\"portTimestampingEnabled\":" << bStr(session.portTsEnabled) << ",\"portTimestampRealEnabled\":" << bStr(session.portTsReal)
     << ",\"portTimestampQueueMatches\":" << bStr(session.portTsQueueMatch) << ",\"externalClientsTouched\":false}"
     << ",\"clockMapping\":{\"clockSource\":\"CLOCK_MONOTONIC\",\"fixtureClockEpochNs\":" << fixtureClockEpochNs << ",\"calibrationSampleCount\":" << calibs.size()
     << ",\"anchorOffsetNs\":" << anchorOffsetNs << ",\"anchorBracketWidthNs\":" << calibs[bestPreIdx].bracketWidthNs
     << ",\"anchorHalfWidthUncertaintyNs\":" << calibs[bestPreIdx].uncertaintyHalfWidthNs << ",\"minBracketWidthNs\":" << minWidth << ",\"maxBracketWidthNs\":" << maxWidth
     << ",\"offsetDriftNs\":" << offsetDriftNs << ",\"combinedOffsetUncertaintyNs\":" << combinedUncertaintyNs << '}'
     << ",\"counts\":{\"sentTotal\":" << sent.size() << ",\"sentNoteOn\":" << sentOn << ",\"sentNoteOff\":" << sentOff << ",\"receivedTotal\":" << recvd.size()
     << ",\"receivedNoteOn\":" << recvOn << ",\"receivedNoteOff\":" << recvOff << ",\"exactMatches\":" << exactMatches << ",\"mismatches\":" << mismatches
     << ",\"unexpectedEvents\":" << unexpectedEvents << ",\"heldNotesRemaining\":" << heldRemaining << ",\"unmatchedNoteOffs\":" << unmatchedOffs
     << ",\"missingRealTimestamps\":" << missingRealTs << ",\"negativeTimestamps\":" << negTs << ",\"invalidTimestamps\":" << invalidTs
     << ",\"unorderedRawTimestamps\":" << unorderedRaw << ",\"unorderedMappedFrames\":" << unorderedFrames << ",\"nondecreasingMappedFrames\":" << bStr(nondecreasingFrames) << '}'
     << ",\"frameSpan\":{\"firstMappedFrame\":" << optJson(firstMappedFrame) << ",\"lastMappedFrame\":" << optJson(lastMappedFrame)
     << ",\"minReceiveMinusMappedNs\":" << optJson(minRecvMinusMapNs) << ",\"maxReceiveMinusMappedNs\":" << optJson(maxRecvMinusMapNs) << '}'
     << ",\"files\":{\"trace\":\"trace.json\",\"summary\":\"summary.json\"},\"claims\":";
  writeClaimsJson(sm); sm << "}\n";
  std::error_code dirEc;
  if (!fs::create_directory(outDir, dirEc) || dirEc)
    throw ProbeError("ERR_OUTPUT_DIR", "Failed to create new output directory: " + (dirEc ? dirEc.message() : "already exists"));
  const std::string summaryJson = sm.str();
  writeNewFile(outDir / "trace.json", tr.str()); writeNewFile(outDir / "summary.json", summaryJson);
  std::cout << summaryJson; return ok ? 0 : 1;
}
#endif
} // namespace

int main(int argc, char** argv) {
#if !defined(__linux__)
  (void)argc; (void)argv;
  return emitFatalError("ERR_UNSUPPORTED_OS", "ALSA sequencer MIDI probe requires Linux; no Windows qualification is implied", "unsupported");
#else
  try {
    if (argc != 5 || std::string_view(argv[1]) != "selftest")
      throw ProbeError("ERR_INVALID_ARGS", "Usage: midi_probe selftest RATE(44100|48000) COUNT(2..512 even) NEW_OUTPUT_DIR");
    int rate = 0, count = 0;
    if (!parseStrictPositiveInt(argv[2], rate) || (rate != 44100 && rate != 48000)) throw ProbeError("ERR_INVALID_ARGS", "RATE must be 44100 or 48000");
    if (!parseStrictPositiveInt(argv[3], count) || count < 2 || count > kMaxEvents || (count % 2) != 0) throw ProbeError("ERR_INVALID_ARGS", "COUNT must be even in 2..512");
    std::string rawDir(argv[4]); if (rawDir.empty()) throw ProbeError("ERR_INVALID_ARGS", "NEW_OUTPUT_DIR must be non-empty");
    while (rawDir.size() > 1 && rawDir.back() == '/') rawDir.pop_back();
    const fs::path outDir(rawDir); std::error_code ec;
    const fs::file_status st = fs::symlink_status(outDir, ec);
    if (!ec || fs::exists(st)) throw ProbeError("ERR_OUTPUT_DIR", "Output directory already exists");
    if (ec != std::errc::no_such_file_or_directory) throw ProbeError("ERR_OUTPUT_DIR", "Cannot inspect output dir: " + ec.message());
    const fs::path parent = outDir.parent_path();
    if (!parent.empty()) { std::error_code pec; if (!fs::is_directory(parent, pec) || pec) throw ProbeError("ERR_OUTPUT_DIR", "Parent directory does not exist"); }
    return runSelftest(rate, count, outDir);
  } catch (const ProbeError& e) { return emitFatalError(e.code, e.what(), "linux-alsa-seq"); }
  catch (const std::exception& e) { return emitFatalError("ERR_UNEXPECTED", e.what(), "linux-alsa-seq"); }
#endif
}
