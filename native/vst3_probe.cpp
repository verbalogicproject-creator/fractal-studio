#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/base/smartpointer.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstmessage.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <locale>
#include <sstream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

namespace {

namespace fs = std::filesystem;
using Steinberg::FUnknown;
using Steinberg::FUnknownPtr;
using Steinberg::IBStream;
using Steinberg::IPtr;
using Steinberg::TUID;
using Steinberg::int32;
using Steinberg::int64;
using Steinberg::kInvalidArgument;
using Steinberg::kNoInterface;
using Steinberg::kNotImplemented;
using Steinberg::kOutOfMemory;
using Steinberg::kResultFalse;
using Steinberg::kResultOk;
using Steinberg::kResultTrue;
using Steinberg::owned;
using Steinberg::tresult;
using Steinberg::uint32;
namespace Vst = Steinberg::Vst;

static_assert(std::atomic<bool>::is_always_lock_free &&
              std::atomic<uint32_t>::is_always_lock_free,
              "lock-free atomics required");

constexpr double kSampleRate = 48000.0;
constexpr double kTempoBpm = 145.0;
constexpr uint32_t kBlockFrames = 128;
constexpr uint32_t kTotalFrames = 96000; // 2 s @ 48 kHz (750 exact blocks)
constexpr uint32_t kNoteOnFrame = 37;
constexpr uint32_t kParamFrame = 73;
constexpr uint32_t kNoteOffFrame = 24037;
constexpr uint32_t kStateMutationBlocks = 2;
constexpr size_t kMaxStateBytes = 1024 * 1024; // 1 MiB cap
constexpr double kParamTol = 1e-4;

struct ProbeError : std::runtime_error {
  std::string code;
  ProbeError(std::string c, const std::string& m)
      : std::runtime_error(m), code(std::move(c)) {}
};

std::string jsonEsc(const std::string& s) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') {
      out.push_back('\\');
      out.push_back(static_cast<char>(c));
    } else if (c == '\b') {
      out += "\\b";
    } else if (c == '\f') {
      out += "\\f";
    } else if (c == '\n') {
      out += "\\n";
    } else if (c == '\r') {
      out += "\\r";
    } else if (c == '\t') {
      out += "\\t";
    } else if (c < 0x20) {
      out += "\\u00";
      out.push_back(kHex[c >> 4]);
      out.push_back(kHex[c & 0xf]);
    } else {
      out.push_back(static_cast<char>(c));
    }
  }
  return out;
}

double safeJsonDouble(double v) {
  return std::isfinite(v) ? v : 0.0;
}

double samplesToPpq(uint32_t samplePos) {
  return (static_cast<double>(samplePos) / kSampleRate) * (kTempoBpm / 60.0);
}

#if defined(_WIN32)
std::string wideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  const int n = WideCharToMultiByte(
      CP_UTF8, WC_ERR_INVALID_CHARS, w.c_str(), static_cast<int>(w.size()),
      nullptr, 0, nullptr, nullptr);
  if (n <= 0) throw ProbeError("ERR_PATH_UTF8", "UTF-16 to UTF-8 conversion failed");
  std::string out(static_cast<size_t>(n), '\0');
  if (WideCharToMultiByte(
          CP_UTF8, WC_ERR_INVALID_CHARS, w.c_str(), static_cast<int>(w.size()),
          out.data(), n, nullptr, nullptr) != n) {
    throw ProbeError("ERR_PATH_UTF8", "UTF-16 to UTF-8 conversion failed");
  }
  return out;
}
#endif

fs::path toFsPath(const char* arg) {
  if (!arg || !arg[0]) throw ProbeError("ERR_ARGS", "Empty path argument");
#if defined(_WIN32)
  const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg, -1, nullptr, 0);
  if (n <= 0) throw ProbeError("ERR_PATH_UTF8", "UTF-8 to UTF-16 path conversion failed");
  std::wstring w(static_cast<size_t>(n), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg, -1, w.data(), n) != n) {
    throw ProbeError("ERR_PATH_UTF8", "UTF-8 to UTF-16 path conversion failed");
  }
  w.pop_back();
  return fs::path(std::move(w));
#else
  return fs::path(arg);
#endif
}

std::string pathToUtf8(const fs::path& p) {
#if defined(_WIN32)
  return wideToUtf8(p.wstring());
#else
  return p.string();
#endif
}

std::string normalizeHexId(const std::string& raw) {
  std::string out;
  out.reserve(32);
  for (unsigned char c : raw) {
    if (c == '-' || c == '{' || c == '}') continue;
    if (!std::isxdigit(c)) {
      throw ProbeError("ERR_CLASS_SELECT", "Invalid CLASS_ID hex format");
    }
    out.push_back(static_cast<char>(std::toupper(c)));
  }
  if (out.size() != 32) {
    throw ProbeError("ERR_CLASS_SELECT", "CLASS_ID must contain exactly 32 hex digits");
  }
  return out;
}

double pickDistinct(double lo, double hi, double avoid, double pref) {
  const double span = hi - lo;
  if (std::abs(pref - avoid) > 0.05 * span) return std::clamp(pref, lo, hi);
  const double a = lo + 0.25 * span;
  return std::clamp((std::abs(a - avoid) > 0.05 * span) ? a : (lo + 0.75 * span), lo, hi);
}

// Bounded IBStream enforcing a strict 1 MiB cap across write() and seek().
class BoundedStream final : public IBStream {
public:
  explicit BoundedStream(size_t maxBytes) : maxBytes_(maxBytes) {}
  ~BoundedStream() = default;

  tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
    if (!obj) return kInvalidArgument;
    if (Steinberg::FUnknownPrivate::iidEqual(_iid, FUnknown::iid.toTUID()) ||
        Steinberg::FUnknownPrivate::iidEqual(_iid, IBStream::iid.toTUID())) {
      addRef();
      *obj = static_cast<IBStream*>(this);
      return kResultOk;
    }
    *obj = nullptr;
    return kNoInterface;
  }

  uint32 PLUGIN_API addRef() override {
    return static_cast<uint32>(refCount_.fetch_add(1, std::memory_order_relaxed) + 1);
  }

  uint32 PLUGIN_API release() override {
    const int32 next = refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1;
    if (next == 0) {
      delete this;
      return 0;
    }
    return static_cast<uint32>(next);
  }

  tresult PLUGIN_API read(void* buffer, int32 numBytes, int32* numBytesRead) override {
    if (numBytes < 0 || (numBytes > 0 && !buffer)) {
      if (numBytesRead) *numBytesRead = 0;
      return kInvalidArgument;
    }
    if (numBytes == 0 || pos_ < 0 || static_cast<size_t>(pos_) >= data_.size()) {
      if (numBytesRead) *numBytesRead = 0;
      return kResultTrue;
    }
    const size_t avail = data_.size() - static_cast<size_t>(pos_);
    const size_t n = std::min(static_cast<size_t>(numBytes), avail);
    std::memcpy(buffer, data_.data() + pos_, n);
    pos_ += static_cast<int64>(n);
    if (numBytesRead) *numBytesRead = static_cast<int32>(n);
    return kResultTrue;
  }

  tresult PLUGIN_API write(void* buffer, int32 numBytes, int32* numBytesWritten) override {
    if (numBytes < 0 || (numBytes > 0 && !buffer)) {
      if (numBytesWritten) *numBytesWritten = 0;
      return kInvalidArgument;
    }
    if (numBytes == 0) {
      if (numBytesWritten) *numBytesWritten = 0;
      return kResultTrue;
    }
    if (pos_ < 0 ||
        static_cast<uint64_t>(pos_) > maxBytes_ ||
        static_cast<uint64_t>(numBytes) > maxBytes_ - static_cast<uint64_t>(pos_)) {
      overflowed_ = true;
      if (numBytesWritten) *numBytesWritten = 0;
      return kOutOfMemory;
    }
    const size_t endPos = static_cast<size_t>(pos_) + static_cast<size_t>(numBytes);
    if (endPos > data_.size()) data_.resize(endPos, 0);
    std::memcpy(data_.data() + pos_, buffer, static_cast<size_t>(numBytes));
    pos_ = static_cast<int64>(endPos);
    if (numBytesWritten) *numBytesWritten = numBytes;
    return kResultTrue;
  }

  tresult PLUGIN_API seek(int64 offset, int32 mode, int64* result) override {
    int64 base = 0;
    if (mode == kIBSeekSet) {
      base = 0;
    } else if (mode == kIBSeekCur) {
      base = pos_;
    } else if (mode == kIBSeekEnd) {
      base = static_cast<int64>(data_.size());
    } else {
      return kInvalidArgument;
    }
    const int64 limit = static_cast<int64>(maxBytes_);
    if (offset < 0) {
      if (offset < -base) return kInvalidArgument;
    } else {
      if (offset > limit - base) {
        overflowed_ = true;
        return kOutOfMemory;
      }
    }
    pos_ = base + offset;
    if (result) *result = pos_;
    return kResultTrue;
  }

  tresult PLUGIN_API tell(int64* outPos) override {
    if (!outPos) return kInvalidArgument;
    *outPos = pos_;
    return kResultTrue;
  }

  void rewind() { pos_ = 0; }
  bool overflowed() const { return overflowed_; }
  size_t size() const { return data_.size(); }
  const std::vector<uint8_t>& bytes() const { return data_; }

private:
  std::atomic<int32> refCount_{1};
  std::vector<uint8_t> data_;
  int64 pos_ = 0;
  size_t maxBytes_ = 0;
  bool overflowed_ = false;
};

// Minimal refcounted IComponentHandler recording edit and restart requests without executing them.
class ProbeComponentHandler final : public Vst::IComponentHandler {
public:
  ProbeComponentHandler() = default;
  ~ProbeComponentHandler() = default;

  tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
    if (!obj) return kInvalidArgument;
    if (Steinberg::FUnknownPrivate::iidEqual(_iid, FUnknown::iid.toTUID()) ||
        Steinberg::FUnknownPrivate::iidEqual(_iid, Vst::IComponentHandler::iid.toTUID())) {
      addRef();
      *obj = static_cast<Vst::IComponentHandler*>(this);
      return kResultOk;
    }
    *obj = nullptr;
    return kNoInterface;
  }

  uint32 PLUGIN_API addRef() override {
    return static_cast<uint32>(refCount_.fetch_add(1, std::memory_order_relaxed) + 1);
  }

  uint32 PLUGIN_API release() override {
    const int32 next = refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1;
    if (next == 0) {
      delete this;
      return 0;
    }
    return static_cast<uint32>(next);
  }

  tresult PLUGIN_API beginEdit(Vst::ParamID /*id*/) override {
    editCalls.fetch_add(1, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API performEdit(Vst::ParamID /*id*/, Vst::ParamValue /*valueNormalized*/) override {
    editCalls.fetch_add(1, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API endEdit(Vst::ParamID /*id*/) override {
    editCalls.fetch_add(1, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API restartComponent(int32 flags) override {
    restartCount.fetch_add(1, std::memory_order_relaxed);
    restartFlagsMask.fetch_or(static_cast<uint32_t>(flags), std::memory_order_relaxed);
    return kResultOk;
  }

  std::atomic<uint32_t> editCalls{0};
  std::atomic<uint32_t> restartCount{0};
  std::atomic<uint32_t> restartFlagsMask{0};

private:
  std::atomic<int32> refCount_{1};
};

// Fixed-capacity SDK EventList subclass counting accepted and rejected output events without allocation.
class CountingOutputEventList final : public Vst::EventList {
public:
  explicit CountingOutputEventList(int32 capacity) : Vst::EventList(capacity) {}

  tresult PLUGIN_API addEvent(Vst::Event& e) override {
    const tresult res = Vst::EventList::addEvent(e);
    if (res == kResultOk) {
      accepted.fetch_add(1, std::memory_order_relaxed);
    } else {
      rejected.fetch_add(1, std::memory_order_relaxed);
    }
    return res;
  }

  std::atomic<uint32_t> accepted{0};
  std::atomic<uint32_t> rejected{0};
};

// Fixed-capacity, allocation-free output IParameterChanges counting accepted/rejected points.
class BoundedOutputParamChanges final : public Vst::IParameterChanges {
public:
  static constexpr int32 kMaxQueues = 16;
  static constexpr int32 kMaxPoints = 8;

  BoundedOutputParamChanges() {
    for (auto& q : queues_) q.owner = this;
  }
  ~BoundedOutputParamChanges() = default;

  tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
    if (!obj) return kInvalidArgument;
    if (Steinberg::FUnknownPrivate::iidEqual(_iid, FUnknown::iid.toTUID()) ||
        Steinberg::FUnknownPrivate::iidEqual(_iid, Vst::IParameterChanges::iid.toTUID())) {
      addRef();
      *obj = static_cast<Vst::IParameterChanges*>(this);
      return kResultOk;
    }
    *obj = nullptr;
    return kNoInterface;
  }

  uint32 PLUGIN_API addRef() override {
    return static_cast<uint32>(refCount_.fetch_add(1, std::memory_order_relaxed) + 1);
  }

  uint32 PLUGIN_API release() override {
    const int32 next = refCount_.fetch_sub(1, std::memory_order_acq_rel) - 1;
    if (next == 0) {
      delete this;
      return 0;
    }
    return static_cast<uint32>(next);
  }

  void clearQueue() {
    for (int32 i = 0; i < usedQueues_; ++i) queues_[static_cast<size_t>(i)].clear();
    usedQueues_ = 0;
  }

  int32 PLUGIN_API getParameterCount() override { return usedQueues_; }

  Vst::IParamValueQueue* PLUGIN_API getParameterData(int32 index) override {
    if (index >= 0 && index < usedQueues_) return &queues_[static_cast<size_t>(index)];
    return nullptr;
  }

  Vst::IParamValueQueue* PLUGIN_API addParameterData(const Vst::ParamID& pid, int32& index) override {
    for (int32 i = 0; i < usedQueues_; ++i) {
      if (queues_[static_cast<size_t>(i)].id == pid) {
        index = i;
        return &queues_[static_cast<size_t>(i)];
      }
    }
    if (usedQueues_ >= kMaxQueues) {
      rejected.fetch_add(1, std::memory_order_relaxed);
      return nullptr;
    }
    auto& q = queues_[static_cast<size_t>(usedQueues_)];
    q.id = pid;
    q.clear();
    index = usedQueues_++;
    return &q;
  }

  std::atomic<uint32_t> accepted{0};
  std::atomic<uint32_t> rejected{0};

private:
  struct FixedQueue final : public Vst::IParamValueQueue {
    BoundedOutputParamChanges* owner = nullptr;
    Vst::ParamID id = Vst::kNoParamId;
    int32 count = 0;
    std::array<int32, kMaxPoints> offsets{};
    std::array<Vst::ParamValue, kMaxPoints> vals{};

    void clear() { count = 0; }

    tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
      if (!obj) return kInvalidArgument;
      if (Steinberg::FUnknownPrivate::iidEqual(_iid, FUnknown::iid.toTUID()) ||
          Steinberg::FUnknownPrivate::iidEqual(_iid, Vst::IParamValueQueue::iid.toTUID())) {
        addRef();
        *obj = static_cast<Vst::IParamValueQueue*>(this);
        return kResultOk;
      }
      *obj = nullptr;
      return kNoInterface;
    }

    uint32 PLUGIN_API addRef() override { return owner->addRef(); }
    uint32 PLUGIN_API release() override { return owner->release(); }
    Vst::ParamID PLUGIN_API getParameterId() override { return id; }
    int32 PLUGIN_API getPointCount() override { return count; }

    tresult PLUGIN_API getPoint(int32 idx, int32& sampleOffset, Vst::ParamValue& value) override {
      if (idx < 0 || idx >= count) return kResultFalse;
      sampleOffset = offsets[static_cast<size_t>(idx)];
      value = vals[static_cast<size_t>(idx)];
      return kResultTrue;
    }

    tresult PLUGIN_API addPoint(int32 sampleOffset, Vst::ParamValue value, int32& idx) override {
      for (int32 i = 0; i < count; ++i) {
        if (offsets[static_cast<size_t>(i)] == sampleOffset) {
          vals[static_cast<size_t>(i)] = value;
          idx = i;
          owner->accepted.fetch_add(1, std::memory_order_relaxed);
          return kResultTrue;
        }
      }
      if (count >= kMaxPoints) {
        owner->rejected.fetch_add(1, std::memory_order_relaxed);
        return kOutOfMemory;
      }
      offsets[static_cast<size_t>(count)] = sampleOffset;
      vals[static_cast<size_t>(count)] = value;
      idx = count++;
      owner->accepted.fetch_add(1, std::memory_order_relaxed);
      return kResultTrue;
    }
  };

  std::atomic<int32> refCount_{1};
  std::array<FixedQueue, kMaxQueues> queues_{};
  int32 usedQueues_ = 0;
};

struct ErrorStreamGuard {
  explicit ErrorStreamGuard(std::ostream* s) { Vst::PlugProvider::setErrorStream(s); }
  ~ErrorStreamGuard() { Vst::PlugProvider::setErrorStream(nullptr); }
  ErrorStreamGuard(const ErrorStreamGuard&) = delete;
  ErrorStreamGuard& operator=(const ErrorStreamGuard&) = delete;
};

struct PluginContextGuard {
  explicit PluginContextGuard(FUnknown* ctx) {
    Vst::PluginContextFactory::instance().setPluginContext(ctx);
  }
  ~PluginContextGuard() {
    Vst::PluginContextFactory::instance().setPluginContext(nullptr);
  }
  PluginContextGuard(const PluginContextGuard&) = delete;
  PluginContextGuard& operator=(const PluginContextGuard&) = delete;
};

struct FactoryContextGuard {
  VST3::Hosting::PluginFactory factory;
  FactoryContextGuard(const VST3::Hosting::PluginFactory& f, FUnknown* ctx) : factory(f) {
    factory.setHostContext(ctx);
  }
  ~FactoryContextGuard() { factory.setHostContext(nullptr); }
  FactoryContextGuard(const FactoryContextGuard&) = delete;
  FactoryContextGuard& operator=(const FactoryContextGuard&) = delete;
};

struct ActiveGuard {
  Vst::IComponent* comp = nullptr;
  bool active = false;
  ActiveGuard() = default;
  ActiveGuard(const ActiveGuard&) = delete;
  ActiveGuard& operator=(const ActiveGuard&) = delete;

  void activate(Vst::IComponent* c) {
    comp = c;
    if (comp->setActive(true) != kResultOk) {
      throw ProbeError("ERR_SET_ACTIVE", "IComponent::setActive(true) returned error");
    }
    active = true;
  }

  void deactivate() {
    if (active && comp) {
      comp->setActive(false);
      active = false;
    }
  }

  ~ActiveGuard() { deactivate(); }
};

struct ComponentHandlerGuard {
  Vst::IEditController* ctrl = nullptr;
  bool attached = false;
  ComponentHandlerGuard() = default;
  ComponentHandlerGuard(const ComponentHandlerGuard&) = delete;
  ComponentHandlerGuard& operator=(const ComponentHandlerGuard&) = delete;

  void attach(Vst::IEditController* c, Vst::IComponentHandler* h) {
    if (!c) return;
    const tresult res = c->setComponentHandler(h);
    if (res != kResultOk && res != kNotImplemented) {
      throw ProbeError("ERR_COMPONENT_HANDLER", "IEditController::setComponentHandler failed");
    }
    ctrl = c;
    attached = (res == kResultOk);
  }

  void detach() {
    if (attached && ctrl) {
      ctrl->setComponentHandler(nullptr);
      attached = false;
    }
  }

  ~ComponentHandlerGuard() { detach(); }
};

struct Report {
  std::string pluginPath;
  std::string pluginName;
  std::string pluginVendor;
  std::string pluginVersion;
  std::string sdkVersion;
  std::string classId;
  std::string classIdRawHex;
  std::string classCategory = kVstAudioEffectClass;
  std::string subCategories;
  std::string stateRestorePendingReason;

  uint32_t framesProcessed = 0;
  uint32_t blocksProcessed = 0;
  uint32_t audioInputs = 0;
  uint32_t audioOutputs = 0;
  uint32_t eventInputs = 0;
  uint32_t eventOutputs = 0;
  uint32_t processContextRequirements = 0;
  uint32_t processErrors = 0;
  uint32_t nonFiniteSamples = 0;
  uint32_t inputEventsRejected = 0;
  uint32_t outputEventsCount = 0;
  uint32_t outputEventsRejected = 0;
  uint32_t outputParamChangesCount = 0;
  uint32_t outputParamChangesRejected = 0;
  uint32_t paramCount = 0;
  uint32_t selectedParamId = 0;
  uint32_t latencySamples = 0;
  uint32_t tailSamples = 0;
  uint32_t componentHandlerEdits = 0;
  uint32_t pendingRestartCount = 0;
  uint32_t pendingRestartFlags = 0;
  size_t stateBytes = 0;

  bool isInstrument = false;
  bool isSingleComponent = false;
  bool controllerPresent = false;
  bool connectionPointsConnected = false;
  bool processed = false;
  bool eventInputSubmitted = false;
  bool noteOnSubmitted = false;
  bool noteOffSubmitted = false;
  bool paramSelected = false;
  bool paramAutomationSubmitted = false;
  bool paramAutomationObservedInState = false;
  bool stateSupported = false;
  bool stateSaved = false;
  bool stateMutationVerified = false;
  bool stateRestoreExercised = false;
  bool latencyReported = false;
  bool tailInfinite = false;

  double selectedParamInitialNormalized = 0.0;
  double selectedParamTargetNormalized = 0.0;
  double peak = 0.0;
  double rms = 0.0;
};

std::vector<std::string> buildLimitations(const Report& r) {
  std::vector<std::string> lim = {
      "headless_probe_only_gui_createView_not_called",
      "automation_submission_only_not_sample_accurate_audible_qualification",
      "latency_and_tail_reported_only_not_compensated",
      "output_events_and_output_param_changes_counted_not_routed",
      "component_handler_restarts_counted_not_executed",
      "plugin_callback_rt_safety_not_profiled",
      "windows_native_qualification_pending",
  };
  if (!r.controllerPresent) lim.push_back("optional_edit_controller_absent");
  if (!r.stateSupported) lim.push_back("optional_component_state_unsupported");
  if (!r.stateRestoreExercised && !r.stateRestorePendingReason.empty()) {
    lim.push_back("state_restore_pending:" + r.stateRestorePendingReason);
  }
  return lim;
}

void writeLimitationsJson(std::ostringstream& o, const std::vector<std::string>& lim) {
  o << "[";
  for (size_t i = 0; i < lim.size(); ++i) {
    if (i > 0) o << ",";
    o << "\"" << jsonEsc(lim[i]) << "\"";
  }
  o << "]";
}

std::string buildSuccessJson(const Report& r) {
  std::ostringstream o;
  o.imbue(std::locale::classic());
  o << std::setprecision(9) << std::boolalpha
    << "{\"ok\":true,\"format\":\"vst3\""
    << ",\"pluginPath\":\"" << jsonEsc(r.pluginPath) << "\""
    << ",\"pluginId\":\"" << jsonEsc(r.classId) << "\""
    << ",\"classId\":\"" << jsonEsc(r.classId) << "\""
    << ",\"classIdRawHex\":\"" << jsonEsc(r.classIdRawHex) << "\""
    << ",\"classCategory\":\"" << jsonEsc(r.classCategory) << "\""
    << ",\"pluginName\":\"" << jsonEsc(r.pluginName) << "\""
    << ",\"pluginVendor\":\"" << jsonEsc(r.pluginVendor) << "\""
    << ",\"pluginVersion\":\"" << jsonEsc(r.pluginVersion) << "\""
    << ",\"sdkVersion\":\"" << jsonEsc(r.sdkVersion) << "\""
    << ",\"subCategories\":\"" << jsonEsc(r.subCategories) << "\""
    << ",\"isInstrument\":" << r.isInstrument
    << ",\"isSingleComponent\":" << r.isSingleComponent
    << ",\"controllerPresent\":" << r.controllerPresent
    << ",\"connectionPointsConnected\":" << r.connectionPointsConnected
    << ",\"sampleRate\":48000,\"blockFrames\":" << kBlockFrames
    << ",\"frames\":" << r.framesProcessed
    << ",\"framesProcessed\":" << r.framesProcessed
    << ",\"blocksProcessed\":" << r.blocksProcessed
    << ",\"tempoBpm\":145"
    << ",\"audioInputs\":" << r.audioInputs
    << ",\"audioOutputs\":" << r.audioOutputs
    << ",\"eventInputs\":" << r.eventInputs
    << ",\"eventOutputs\":" << r.eventOutputs
    << ",\"processContextRequirements\":" << r.processContextRequirements
    << ",\"processed\":" << r.processed
    << ",\"processErrors\":" << r.processErrors
    << ",\"nonFiniteSamples\":" << r.nonFiniteSamples
    << ",\"eventInputSubmitted\":" << r.eventInputSubmitted
    << ",\"noteOnSubmitted\":" << r.noteOnSubmitted
    << ",\"noteOffSubmitted\":" << r.noteOffSubmitted
    << ",\"inputEventsRejected\":" << r.inputEventsRejected
    << ",\"outputEventsCount\":" << r.outputEventsCount
    << ",\"outputEventsRejected\":" << r.outputEventsRejected
    << ",\"outputParamChangesCount\":" << r.outputParamChangesCount
    << ",\"outputParamChangesRejected\":" << r.outputParamChangesRejected
    << ",\"paramCount\":" << r.paramCount
    << ",\"paramSelected\":" << r.paramSelected
    << ",\"selectedParamId\":" << r.selectedParamId
    << ",\"selectedParamInitialNormalized\":" << safeJsonDouble(r.selectedParamInitialNormalized)
    << ",\"selectedParamTargetNormalized\":" << safeJsonDouble(r.selectedParamTargetNormalized)
    << ",\"paramAutomationSubmitted\":" << r.paramAutomationSubmitted
    << ",\"paramAutomationObservedInState\":" << r.paramAutomationObservedInState
    << ",\"paramAutomationSampleAccurateVerified\":false"
    << ",\"stateSupported\":" << r.stateSupported
    << ",\"stateSaved\":" << r.stateSaved
    << ",\"stateBytes\":" << r.stateBytes
    << ",\"stateMutationVerified\":" << r.stateMutationVerified
    << ",\"stateRestoreExercised\":" << r.stateRestoreExercised
    << ",\"stateRestorePendingReason\":\"" << jsonEsc(r.stateRestorePendingReason) << "\""
    << ",\"latencyReported\":" << r.latencyReported
    << ",\"latencySamples\":" << r.latencySamples
    << ",\"tailSamples\":" << r.tailSamples
    << ",\"tailInfinite\":" << r.tailInfinite
    << ",\"componentHandlerEdits\":" << r.componentHandlerEdits
    << ",\"pendingRestartCount\":" << r.pendingRestartCount
    << ",\"pendingRestartFlags\":" << r.pendingRestartFlags
    << ",\"guiExercised\":false"
    << ",\"peak\":" << safeJsonDouble(r.peak)
    << ",\"rms\":" << safeJsonDouble(r.rms)
    << ",\"limitations\":";
  writeLimitationsJson(o, buildLimitations(r));
  o << ",\"productionQualified\":false}\n";
  return o.str();
}

int emitError(const std::string& code, const std::string& msg, const Report& r) {
  std::ostringstream o;
  o.imbue(std::locale::classic());
  o << std::boolalpha
    << "{\"ok\":false,\"format\":\"vst3\""
    << ",\"errorCode\":\"" << jsonEsc(code) << "\""
    << ",\"error\":\"" << jsonEsc(msg) << "\""
    << ",\"pluginPath\":\"" << jsonEsc(r.pluginPath) << "\""
    << ",\"pluginId\":\"" << jsonEsc(r.classId) << "\""
    << ",\"classId\":\"" << jsonEsc(r.classId) << "\""
    << ",\"processed\":" << r.processed
    << ",\"frames\":" << r.framesProcessed
    << ",\"eventInputSubmitted\":" << r.eventInputSubmitted
    << ",\"paramAutomationSubmitted\":" << r.paramAutomationSubmitted
    << ",\"paramAutomationSampleAccurateVerified\":false"
    << ",\"stateSupported\":" << r.stateSupported
    << ",\"stateSaved\":" << r.stateSaved
    << ",\"stateRestoreExercised\":" << r.stateRestoreExercised
    << ",\"latencyReported\":" << r.latencyReported
    << ",\"guiExercised\":false"
    << ",\"processErrors\":" << r.processErrors
    << ",\"nonFiniteSamples\":" << r.nonFiniteSamples
    << ",\"outputEventsCount\":" << r.outputEventsCount
    << ",\"outputEventsRejected\":" << r.outputEventsRejected
    << ",\"pendingRestartCount\":" << r.pendingRestartCount
    << ",\"limitations\":";
  writeLimitationsJson(o, buildLimitations(r));
  o << ",\"productionQualified\":false}\n";
  std::cout << o.str();
  return 2;
}

enum class SyncStatus { Synced, SingleComponentImplicit, Unsupported };

SyncStatus syncControllerFromState(
    Vst::IComponent* component,
    Vst::IEditController* controller,
    BoundedStream* state,
    bool isSingleComponent) {
  // A single-component plugin may accept setComponentState without refreshing its
  // controller cache. Reload the saved component state before observing readback.
  // This is a real processor-state round trip, not a controller-only assignment.
  if (isSingleComponent) {
    state->rewind();
    const tresult loaded = component->setState(state);
    if (loaded == kNotImplemented) return SyncStatus::Unsupported;
    if (loaded != kResultOk) throw ProbeError("ERR_STATE_ROUNDTRIP", "Integrated component state reload failed");
  }
  state->rewind();
  const tresult r = controller->setComponentState(state);
  if (r == kResultOk) return SyncStatus::Synced;
  if (r == kNotImplemented) {
    return isSingleComponent ? SyncStatus::SingleComponentImplicit : SyncStatus::Unsupported;
  }
  throw ProbeError("ERR_STATE_ROUNDTRIP", "IEditController::setComponentState returned error");
}

enum class AudioErr { None, StartFailed, StopFailed, ProcessError, NonFinite, EventQueueFailed };

struct PassConfig {
  uint32_t totalBlocks = 0;
  int32 processMode = Vst::kRealtime;
  uint32_t audioInputs = 0;
  bool passInputEvents = false;
  bool submitNotes = false;
  bool submitParam = false;
  Vst::ParamID paramId = Vst::kNoParamId;
  uint32_t paramFrame = 0;
  double paramValue = 0.0;
  std::vector<float>* captureInterleaved = nullptr;
};

struct PassOutcome {
  AudioErr err = AudioErr::None;
  tresult lastResult = kResultOk;
  uint32_t blocksDone = 0;
  uint32_t processErrors = 0;
  uint32_t nonFiniteSamples = 0;
  uint32_t inputEventsRejected = 0;
  bool noteOnSubmitted = false;
  bool noteOffSubmitted = false;
  bool paramSubmitted = false;
};

PassOutcome runProcessorPassOnWorker(
    Vst::IAudioProcessor* processor,
    Vst::EventList* inEvents,
    CountingOutputEventList* outEvents,
    Vst::ParameterChanges* inParamChanges,
    BoundedOutputParamChanges* outParamChanges,
    const PassConfig& cfg) {
  // Preallocate fixed per-block buffers on main thread before spawning worker.
  std::array<float, kBlockFrames> inL{};
  std::array<float, kBlockFrames> inR{};
  std::array<float, kBlockFrames> outL{};
  std::array<float, kBlockFrames> outR{};
  float* inPtrs[2] = {inL.data(), inR.data()};
  float* outPtrs[2] = {outL.data(), outR.data()};

  PassOutcome out{};
  {
    std::thread worker([&]() {
      const tresult spRes = processor->setProcessing(true);
      if (spRes != kResultOk && spRes != kNotImplemented) {
        out.err = AudioErr::StartFailed;
        out.lastResult = spRes;
        return;
      }
      struct StopGuard {
        Vst::IAudioProcessor* proc;
        PassOutcome& outcome;
        ~StopGuard() {
          const auto result = proc->setProcessing(false);
          if (result != kResultOk && result != kNotImplemented && outcome.err == AudioErr::None) {
            outcome.err = AudioErr::StopFailed;
            outcome.lastResult = result;
          }
        }
      } stopGuard{processor, out};

      Vst::AudioBusBuffers inBus{};
      inBus.numChannels = 2;
      inBus.silenceFlags = 0;
      inBus.channelBuffers32 = inPtrs;

      Vst::AudioBusBuffers outBus{};
      outBus.numChannels = 2;
      outBus.silenceFlags = 0;
      outBus.channelBuffers32 = outPtrs;

      Vst::ProcessContext ctx{};
      ctx.state = Vst::ProcessContext::kPlaying |
                  Vst::ProcessContext::kTempoValid |
                  Vst::ProcessContext::kProjectTimeMusicValid |
                  Vst::ProcessContext::kBarPositionValid |
                  Vst::ProcessContext::kTimeSigValid |
                  Vst::ProcessContext::kContTimeValid;
      ctx.sampleRate = kSampleRate;
      ctx.tempo = kTempoBpm;
      ctx.timeSigNumerator = 4;
      ctx.timeSigDenominator = 4;

      Vst::ProcessData data{};
      data.processMode = cfg.processMode;
      data.symbolicSampleSize = Vst::kSample32;
      data.numSamples = static_cast<int32>(kBlockFrames);
      data.numInputs = static_cast<int32>(cfg.audioInputs);
      data.numOutputs = 1;
      data.inputs = (cfg.audioInputs == 1) ? &inBus : nullptr;
      data.outputs = &outBus;
      data.inputParameterChanges = inParamChanges;
      data.outputParameterChanges = outParamChanges;
      data.inputEvents = cfg.passInputEvents ? inEvents : nullptr;
      data.outputEvents = outEvents;
      data.processContext = &ctx;

      for (uint32_t blk = 0; blk < cfg.totalBlocks; ++blk) {
        const uint32_t frame = blk * kBlockFrames;
        inL.fill(0.0f);
        inR.fill(0.0f);
        outL.fill(0.0f);
        outR.fill(0.0f);
        inBus.silenceFlags = 0;
        outBus.silenceFlags = 0;

        inEvents->clear();
        outEvents->clear();
        inParamChanges->clearQueue();
        outParamChanges->clearQueue();

        ctx.projectTimeSamples = static_cast<Vst::TSamples>(frame);
        ctx.continousTimeSamples = static_cast<Vst::TSamples>(frame);
        ctx.projectTimeMusic = samplesToPpq(frame);
        ctx.barPositionMusic = std::floor(ctx.projectTimeMusic / 4.0) * 4.0;

        if (cfg.submitNotes) {
          if (kNoteOnFrame >= frame && kNoteOnFrame < frame + kBlockFrames) {
            Vst::Event ev{};
            ev.busIndex = 0;
            ev.sampleOffset = static_cast<int32>(kNoteOnFrame - frame);
            ev.ppqPosition = samplesToPpq(kNoteOnFrame);
            ev.flags = 0;
            ev.type = Vst::Event::kNoteOnEvent;
            ev.noteOn.channel = 0;
            ev.noteOn.pitch = 36;
            ev.noteOn.tuning = 0.0f;
            ev.noteOn.velocity = 0.5f;
            ev.noteOn.length = static_cast<int32>(kNoteOffFrame - kNoteOnFrame);
            ev.noteOn.noteId = 1;
            if (inEvents->addEvent(ev) == kResultOk) {
              out.noteOnSubmitted = true;
            } else {
              ++out.inputEventsRejected;
              out.err = AudioErr::EventQueueFailed;
              return;
            }
          }
          if (kNoteOffFrame >= frame && kNoteOffFrame < frame + kBlockFrames) {
            Vst::Event ev{};
            ev.busIndex = 0;
            ev.sampleOffset = static_cast<int32>(kNoteOffFrame - frame);
            ev.ppqPosition = samplesToPpq(kNoteOffFrame);
            ev.flags = 0;
            ev.type = Vst::Event::kNoteOffEvent;
            ev.noteOff.channel = 0;
            ev.noteOff.pitch = 36;
            ev.noteOff.velocity = 0.0f;
            ev.noteOff.noteId = 1;
            ev.noteOff.tuning = 0.0f;
            if (inEvents->addEvent(ev) == kResultOk) {
              out.noteOffSubmitted = true;
            } else {
              ++out.inputEventsRejected;
              out.err = AudioErr::EventQueueFailed;
              return;
            }
          }
        }

        if (cfg.submitParam && cfg.paramFrame >= frame && cfg.paramFrame < frame + kBlockFrames) {
          int32 qIdx = 0;
          if (auto* q = inParamChanges->addParameterData(cfg.paramId, qIdx)) {
            int32 pIdx = 0;
            if (q->addPoint(static_cast<int32>(cfg.paramFrame - frame), cfg.paramValue, pIdx) ==
                kResultOk) {
              out.paramSubmitted = true;
            }
          }
        }

        const tresult pr = processor->process(data);
        if (pr != kResultOk) {
          ++out.processErrors;
          out.lastResult = pr;
          out.err = AudioErr::ProcessError;
          return;
        }

        for (uint32_t i = 0; i < kBlockFrames; ++i) {
          const float l = outL[i];
          const float r = outR[i];
          if (!std::isfinite(l) || !std::isfinite(r)) {
            ++out.nonFiniteSamples;
            out.err = AudioErr::NonFinite;
            return;
          }
          if (cfg.captureInterleaved) {
            const size_t base = static_cast<size_t>(frame + i) * 2;
            (*cfg.captureInterleaved)[base] = l;
            (*cfg.captureInterleaved)[base + 1] = r;
          }
        }
        ++out.blocksDone;
      }
    });
    struct JoinGuard {
      std::thread& t;
      ~JoinGuard() {
        if (t.joinable()) t.join();
      }
    } joinGuard{worker};
  }
  return out;
}

int probeMain(int argc, char** argv) {
  Report rep;
  try {
    if constexpr (std::endian::native != std::endian::little) {
      throw ProbeError("ERR_ENDIAN", "f32le output requires little-endian host");
    }
    if (argc != 3 && argc != 4) {
      throw ProbeError("ERR_ARGS", "Usage: vst3_probe PLUGIN_BUNDLE NEW_OUTPUT_DIRECTORY [CLASS_ID]");
    }

    std::error_code ec;
    const fs::path rawBundle = toFsPath(argv[1]);
    const fs::path outDir = toFsPath(argv[2]);
    const std::string reqClassHex = (argc == 4) ? normalizeHexId(argv[3]) : std::string();

    if (fs::exists(outDir, ec) || fs::is_symlink(outDir, ec)) {
      throw ProbeError("ERR_OUTPUT_EXISTS", "Output directory must be new");
    }
    const fs::path absBundle = fs::canonical(rawBundle, ec);
    if (ec || (!fs::is_directory(absBundle, ec) && !fs::is_regular_file(absBundle, ec))) {
      throw ProbeError("ERR_PLUGIN_PATH", "Plugin bundle path must exist");
    }
    rep.pluginPath = pathToUtf8(absBundle);

    std::vector<float> rendered(static_cast<size_t>(kTotalFrames) * 2, 0.0f);

    // Scoped VST3 hosting lifecycle: strict reverse-order cleanup before module unload.
    {
      std::ostringstream sdkErrStream;
      ErrorStreamGuard errStreamGuard(&sdkErrStream);

      IPtr<Vst::HostApplication> hostApp = owned(new Vst::HostApplication());
      PluginContextGuard ctxGuard(hostApp.get());

      std::string modErr;
      VST3::Hosting::Module::Ptr module = VST3::Hosting::Module::create(rep.pluginPath, modErr);
      if (!module) {
        throw ProbeError("ERR_MODULE_LOAD",
                         modErr.empty() ? "VST3::Hosting::Module::create failed" : modErr);
      }

      const VST3::Hosting::PluginFactory factory = module->getFactory();
      if (!factory.get()) {
        throw ProbeError("ERR_FACTORY_MISSING", "Module returned null IPluginFactory");
      }
      FactoryContextGuard factoryCtxGuard(factory, hostApp.get());

      std::vector<VST3::Hosting::ClassInfo> audioClasses;
      for (const auto& ci : factory.classInfos()) {
        if (ci.category() == kVstAudioEffectClass) audioClasses.push_back(ci);
      }
      if (audioClasses.empty()) {
        throw ProbeError("ERR_CLASS_SELECT", "Module exposes zero kVstAudioEffectClass classes");
      }

      const VST3::Hosting::ClassInfo* chosen = nullptr;
      if (reqClassHex.empty()) {
        if (audioClasses.size() > 1) {
          throw ProbeError("ERR_CLASS_SELECT",
                           "Multiple kVstAudioEffectClass entries; explicit CLASS_ID required");
        }
        chosen = &audioClasses[0];
      } else {
        std::vector<const VST3::Hosting::ClassInfo*> nativeMatches;
        std::vector<const VST3::Hosting::ClassInfo*> rawMatches;
        for (const auto& ci : audioClasses) {
          if (normalizeHexId(ci.ID().toString()) == reqClassHex) nativeMatches.push_back(&ci);
          if (normalizeHexId(ci.ID().toString(false)) == reqClassHex) rawMatches.push_back(&ci);
        }
        if (nativeMatches.size() == 1) {
          chosen = nativeMatches[0];
        } else if (nativeMatches.size() > 1) {
          throw ProbeError("ERR_CLASS_SELECT", "Ambiguous CLASS_ID match");
        } else if (rawMatches.size() == 1) {
          chosen = rawMatches[0];
        } else {
          throw ProbeError("ERR_CLASS_SELECT", "Requested CLASS_ID not found");
        }
      }

      const VST3::Hosting::ClassInfo selectedClass = *chosen;
      rep.classId = selectedClass.ID().toString();
      rep.classIdRawHex = selectedClass.ID().toString(false);
      rep.classCategory = selectedClass.category();
      rep.pluginName = selectedClass.name();
      rep.pluginVendor = selectedClass.vendor();
      rep.pluginVersion = selectedClass.version();
      rep.sdkVersion = selectedClass.sdkVersion();
      rep.subCategories = selectedClass.subCategoriesString();

      int32 processMode = Vst::kRealtime;
      for (const auto& sc : selectedClass.subCategories()) {
        if (sc == Vst::PlugType::kInstrument) rep.isInstrument = true;
        if (sc == Vst::PlugType::kOnlyOfflineProcess) processMode = Vst::kOffline;
      }

      IPtr<Vst::PlugProvider> plugProvider =
          owned(new Vst::PlugProvider(factory, selectedClass, true));
      const bool initOk = plugProvider->initialize();
      const std::string providerDiag = sdkErrStream.str();

      IPtr<Vst::IComponent> component = plugProvider->getComponentPtr();
      IPtr<Vst::IEditController> controller = plugProvider->getControllerPtr();

      if (!initOk) {
        if (!component ||
            providerDiag.find("Failed to create component") != std::string::npos ||
            providerDiag.find("Failed to initialize component") != std::string::npos ||
            providerDiag.find("Failed to get IPluginBase from component") != std::string::npos) {
          throw ProbeError("ERR_PLUGIN_INIT",
                           providerDiag.empty() ? "PlugProvider component initialization failed"
                                                : providerDiag);
        }
        if (providerDiag.find("Failed to initialize controller") != std::string::npos ||
            providerDiag.find("Failed to get IPluginBase from controller") != std::string::npos) {
          throw ProbeError("ERR_CONTROLLER_INIT", providerDiag);
        }
        if (providerDiag.find("Failed to connect") != std::string::npos) {
          throw ProbeError("ERR_PLUGIN_CONNECT", providerDiag);
        }
      }
      if (!component) {
        throw ProbeError("ERR_PLUGIN_INIT", "PlugProvider returned null IComponent");
      }

      rep.isSingleComponent =
          (FUnknownPtr<Vst::IEditController>(component.get()).getInterface() != nullptr);
      rep.controllerPresent = (controller.get() != nullptr);
      rep.connectionPointsConnected = initOk && rep.controllerPresent && !rep.isSingleComponent;

      FUnknownPtr<Vst::IAudioProcessor> processor(component.get());
      if (!processor) {
        throw ProbeError("ERR_NO_AUDIO_PROCESSOR", "Component does not expose IAudioProcessor");
      }

      IPtr<ProbeComponentHandler> compHandler = owned(new ProbeComponentHandler());
      ComponentHandlerGuard handlerGuard;
      if (controller) {
        handlerGuard.attach(controller.get(), compHandler.get());
      }

      // Require float32 processing.
      if (processor->canProcessSampleSize(Vst::kSample32) != kResultTrue) {
        throw ProbeError("ERR_UNSUPPORTED_SAMPLE_SIZE", "Plugin does not support kSample32");
      }

      // Inspect and validate audio bus layout: <=1 stereo main input, 1 stereo main output.
      const int32 audioInCount = component->getBusCount(Vst::kAudio, Vst::kInput);
      const int32 audioOutCount = component->getBusCount(Vst::kAudio, Vst::kOutput);
      if (audioOutCount != 1 || audioInCount < 0 || audioInCount > 1) {
        throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT",
                         "Require <=1 stereo main input bus and 1 stereo main output bus");
      }
      rep.audioInputs = static_cast<uint32_t>(audioInCount);
      rep.audioOutputs = static_cast<uint32_t>(audioOutCount);

      Vst::SpeakerArrangement inArr = Vst::SpeakerArr::kStereo;
      Vst::SpeakerArrangement outArr = Vst::SpeakerArr::kStereo;
      const tresult setArrRes = processor->setBusArrangements(
          audioInCount == 1 ? &inArr : nullptr, audioInCount, &outArr, audioOutCount);
      if (setArrRes != kResultTrue && setArrRes != kNotImplemented) {
        throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT",
                         "Plugin rejected stereo bus arrangement");
      }

      auto verifyStereoMainBus = [&](Vst::BusDirection dir) {
        Vst::BusInfo bus{};
        if (component->getBusInfo(Vst::kAudio, dir, 0, bus) != kResultOk) {
          throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT", "IComponent::getBusInfo failed");
        }
        if (bus.busType != Vst::kMain ||
            bus.channelCount != 2 ||
            (bus.flags & Vst::BusInfo::kIsControlVoltage) != 0) {
          throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT",
                           "Audio bus must be 2-channel non-CV main bus");
        }
        Vst::SpeakerArrangement actual = 0;
        if (processor->getBusArrangement(dir, 0, actual) != kResultOk ||
            actual != Vst::SpeakerArr::kStereo) {
          throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT",
                           "Audio bus arrangement is not SpeakerArr::kStereo");
        }
      };
      verifyStereoMainBus(Vst::kOutput);
      if (audioInCount == 1) verifyStereoMainBus(Vst::kInput);

      // Inspect event busses; instruments require >=1 event input bus.
      const int32 evInCount = component->getBusCount(Vst::kEvent, Vst::kInput);
      const int32 evOutCount = component->getBusCount(Vst::kEvent, Vst::kOutput);
      if (evInCount < 0 || evOutCount < 0) {
        throw ProbeError("ERR_UNSUPPORTED_EVENT_LAYOUT", "Negative event bus count");
      }
      rep.eventInputs = static_cast<uint32_t>(evInCount);
      rep.eventOutputs = static_cast<uint32_t>(evOutCount);
      if (rep.isInstrument) {
        Vst::BusInfo evBus{};
        if (evInCount < 1 ||
            component->getBusInfo(Vst::kEvent, Vst::kInput, 0, evBus) != kResultOk) {
          throw ProbeError("ERR_UNSUPPORTED_EVENT_LAYOUT",
                           "Instrument requires at least one event input bus");
        }
      }

      if (auto ctxReq = FUnknownPtr<Vst::IProcessContextRequirements>(processor.get())) {
        rep.processContextRequirements = ctxReq->getProcessContextRequirements();
      }

      // Select one continuous writable automatable normalized parameter on main thread.
      bool hasAutoParam = false;
      Vst::ParamID autoParamId = Vst::kNoParamId;
      double initParamVal = 0.0;
      double targetParamVal = 0.0;
      if (controller) {
        const int32 pCount = controller->getParameterCount();
        if (pCount < 0) {
          throw ProbeError("ERR_PARAMS", "IEditController::getParameterCount returned negative");
        }
        rep.paramCount = static_cast<uint32_t>(pCount);
        constexpr int32 kExcludedFlags =
            Vst::ParameterInfo::kIsReadOnly |
            Vst::ParameterInfo::kIsBypass |
            Vst::ParameterInfo::kIsList |
            Vst::ParameterInfo::kIsHidden |
            Vst::ParameterInfo::kIsProgramChange;
        for (int32 i = 0; i < pCount; ++i) {
          Vst::ParameterInfo info{};
          if (controller->getParameterInfo(i, info) != kResultOk) continue;
          if (info.id > Vst::kMaxParamId) continue;
          if (info.stepCount != 0) continue;
          if ((info.flags & Vst::ParameterInfo::kCanAutomate) == 0) continue;
          if ((info.flags & kExcludedFlags) != 0) continue;
          if (!std::isfinite(info.defaultNormalizedValue)) continue;
          const double cur = controller->getParamNormalized(info.id);
          if (!std::isfinite(cur) || cur < 0.0 || cur > 1.0) continue;
          autoParamId = info.id;
          initParamVal = cur;
          targetParamVal = pickDistinct(0.0, 1.0, cur, 0.5);
          hasAutoParam = true;
          rep.paramSelected = true;
          rep.selectedParamId = autoParamId;
          rep.selectedParamInitialNormalized = initParamVal;
          rep.selectedParamTargetNormalized = targetParamVal;
          break;
        }
      }

      // Setup processing and activate required busses on main thread.
      Vst::ProcessSetup setup{};
      setup.processMode = processMode;
      setup.symbolicSampleSize = Vst::kSample32;
      setup.maxSamplesPerBlock = static_cast<int32>(kBlockFrames);
      setup.sampleRate = kSampleRate;
      if (processor->setupProcessing(setup) != kResultOk) {
        throw ProbeError("ERR_SETUP_PROCESSING", "IAudioProcessor::setupProcessing failed");
      }

      if (component->activateBus(Vst::kAudio, Vst::kOutput, 0, true) != kResultOk) {
        throw ProbeError("ERR_ACTIVATE_BUS", "Failed to activate audio output bus 0");
      }
      if (audioInCount == 1 &&
          component->activateBus(Vst::kAudio, Vst::kInput, 0, true) != kResultOk) {
        throw ProbeError("ERR_ACTIVATE_BUS", "Failed to activate audio input bus 0");
      }
      if (rep.isInstrument &&
          component->activateBus(Vst::kEvent, Vst::kInput, 0, true) != kResultOk) {
        throw ProbeError("ERR_ACTIVATE_BUS", "Failed to activate event input bus 0");
      }

      // Prepare/prewarm event lists and parameter change queues on main thread (no RT allocations).
      IPtr<Vst::EventList> inEvents = owned(new Vst::EventList(16));
      IPtr<CountingOutputEventList> outEvents = owned(new CountingOutputEventList(64));
      IPtr<Vst::ParameterChanges> inParamChanges = owned(new Vst::ParameterChanges(4));
      IPtr<BoundedOutputParamChanges> outParamChanges = owned(new BoundedOutputParamChanges());
      if (hasAutoParam) {
        int32 qIdx = 0;
        if (auto* q = inParamChanges->addParameterData(autoParamId, qIdx)) {
          int32 pIdx = 0;
          q->addPoint(0, initParamVal, pIdx);
        }
        inParamChanges->clearQueue();
      }

      // Main 96000-frame processing pass.
      ActiveGuard activeGuard;
      activeGuard.activate(component.get());

      rep.latencySamples = processor->getLatencySamples();
      rep.latencyReported = true;
      rep.tailSamples = processor->getTailSamples();
      rep.tailInfinite = (rep.tailSamples == Vst::kInfiniteTail);

      PassConfig mainCfg{};
      mainCfg.totalBlocks = kTotalFrames / kBlockFrames;
      mainCfg.processMode = processMode;
      mainCfg.audioInputs = rep.audioInputs;
      mainCfg.passInputEvents = (evInCount >= 1);
      mainCfg.submitNotes = rep.isInstrument;
      mainCfg.submitParam = hasAutoParam;
      mainCfg.paramId = autoParamId;
      mainCfg.paramFrame = kParamFrame;
      mainCfg.paramValue = targetParamVal;
      mainCfg.captureInterleaved = &rendered;

      const PassOutcome mainOut = runProcessorPassOnWorker(
          processor.get(), inEvents.get(), outEvents.get(),
          inParamChanges.get(), outParamChanges.get(), mainCfg);

      activeGuard.deactivate();

      rep.blocksProcessed = mainOut.blocksDone;
      rep.framesProcessed = mainOut.blocksDone * kBlockFrames;
      rep.processErrors = mainOut.processErrors;
      rep.nonFiniteSamples = mainOut.nonFiniteSamples;
      rep.inputEventsRejected = mainOut.inputEventsRejected;
      rep.noteOnSubmitted = mainOut.noteOnSubmitted;
      rep.noteOffSubmitted = mainOut.noteOffSubmitted;
      rep.eventInputSubmitted = rep.isInstrument && mainOut.noteOnSubmitted && mainOut.noteOffSubmitted;
      rep.paramAutomationSubmitted = mainOut.paramSubmitted;
      rep.outputEventsCount = outEvents->accepted.load(std::memory_order_relaxed);
      rep.outputEventsRejected = outEvents->rejected.load(std::memory_order_relaxed);
      rep.outputParamChangesCount = outParamChanges->accepted.load(std::memory_order_relaxed);
      rep.outputParamChangesRejected = outParamChanges->rejected.load(std::memory_order_relaxed);

      if (mainOut.err == AudioErr::StartFailed) {
        throw ProbeError("ERR_SET_PROCESSING", "IAudioProcessor::setProcessing(true) failed");
      }
      if (mainOut.err == AudioErr::StopFailed) {
        throw ProbeError("ERR_SET_PROCESSING", "IAudioProcessor::setProcessing(false) failed");
      }
      if (mainOut.err == AudioErr::EventQueueFailed) {
        throw ProbeError("ERR_EVENT_QUEUE", "Failed to enqueue input event into EventList");
      }
      if (mainOut.err == AudioErr::ProcessError) {
        throw ProbeError("ERR_PROCESS_ERROR", "IAudioProcessor::process returned error");
      }
      if (mainOut.err == AudioErr::NonFinite) {
        throw ProbeError("ERR_NON_FINITE_AUDIO", "IAudioProcessor::process emitted non-finite audio");
      }
      if (rep.framesProcessed != kTotalFrames) {
        throw ProbeError("ERR_PROCESS_ERROR", "Incomplete frame count processed");
      }
      rep.processed = true;

      // State exercise on main thread (deactivated) using bounded 1 MiB streams.
      IPtr<BoundedStream> origState = owned(new BoundedStream(kMaxStateBytes));
      const tresult getOrigRes = component->getState(origState.get());
      if (getOrigRes == kNotImplemented) {
        rep.stateSupported = false;
        rep.stateSaved = false;
        rep.stateRestoreExercised = false;
        rep.stateRestorePendingReason = "component_getState_not_implemented";
      } else if (origState->overflowed() || getOrigRes != kResultOk) {
        throw ProbeError("ERR_STATE_ROUNDTRIP",
                         origState->overflowed() ? "component->getState exceeded 1 MiB cap"
                                                 : "component->getState returned error");
      } else {
        rep.stateSupported = true;
        rep.stateSaved = true;
        rep.stateBytes = origState->size();

        if (!controller) {
          rep.stateRestorePendingReason = "no_edit_controller";
        } else if (!hasAutoParam) {
          rep.stateRestorePendingReason = "no_continuous_automatable_param";
        } else {
          const SyncStatus origSync =
              syncControllerFromState(component.get(), controller.get(), origState.get(), rep.isSingleComponent);
          if (origSync == SyncStatus::Unsupported) {
            rep.stateRestorePendingReason = "controller_setComponentState_not_implemented";
          } else {
            const double savedCtrlVal = controller->getParamNormalized(autoParamId);
            if (!std::isfinite(savedCtrlVal) || savedCtrlVal < 0.0 || savedCtrlVal > 1.0) {
              rep.stateRestorePendingReason = "non_finite_controller_value_after_save";
            } else {
              rep.paramAutomationObservedInState =
                  (std::abs(savedCtrlVal - targetParamVal) <= kParamTol);

              // Mutate selected parameter through a new short processor pass (never controller-only).
              const double mutVal = pickDistinct(0.0, 1.0, savedCtrlVal, initParamVal);
              activeGuard.activate(component.get());
              PassConfig mutCfg{};
              mutCfg.totalBlocks = kStateMutationBlocks;
              mutCfg.processMode = processMode;
              mutCfg.audioInputs = rep.audioInputs;
              mutCfg.passInputEvents = (evInCount >= 1);
              mutCfg.submitNotes = false;
              mutCfg.submitParam = true;
              mutCfg.paramId = autoParamId;
              mutCfg.paramFrame = 0;
              mutCfg.paramValue = mutVal;
              mutCfg.captureInterleaved = nullptr;

              const PassOutcome mutOut = runProcessorPassOnWorker(
                  processor.get(), inEvents.get(), outEvents.get(),
                  inParamChanges.get(), outParamChanges.get(), mutCfg);
              activeGuard.deactivate();

              if (mutOut.err != AudioErr::None) {
                throw ProbeError("ERR_STATE_ROUNDTRIP",
                                 "Short processor mutation pass failed during state test");
              }

              IPtr<BoundedStream> mutState = owned(new BoundedStream(kMaxStateBytes));
              const tresult getMutRes = component->getState(mutState.get());
              if (mutState->overflowed() || getMutRes != kResultOk) {
                throw ProbeError("ERR_STATE_ROUNDTRIP",
                                 mutState->overflowed()
                                     ? "Mutated component->getState exceeded 1 MiB cap"
                                     : "Mutated component->getState returned error");
              }
              syncControllerFromState(component.get(), controller.get(), mutState.get(), rep.isSingleComponent);
              const double mutCtrlVal = controller->getParamNormalized(autoParamId);
              const bool mutatedOk = std::isfinite(mutCtrlVal) &&
                                     std::abs(mutCtrlVal - mutVal) <= kParamTol &&
                                     std::abs(mutCtrlVal - savedCtrlVal) > kParamTol;
              rep.stateMutationVerified = mutatedOk;

              // Load original component state and sync controller.
              origState->rewind();
              const tresult setOrigRes = component->setState(origState.get());
              if (setOrigRes == kNotImplemented) {
                rep.stateRestorePendingReason = "component_setState_not_implemented";
              } else if (setOrigRes != kResultOk) {
                throw ProbeError("ERR_STATE_ROUNDTRIP", "component->setState returned error");
              } else {
                syncControllerFromState(component.get(), controller.get(), origState.get(), rep.isSingleComponent);
                const double restoredCtrlVal = controller->getParamNormalized(autoParamId);

                if (!mutatedOk) {
                  rep.stateRestorePendingReason =
                      "processor_mutation_not_observed_before_restore";
                } else {
                  // Re-read component state to verify component->setState actually restored processor.
                  IPtr<BoundedStream> verifyState = owned(new BoundedStream(kMaxStateBytes));
                  const tresult getVerRes = component->getState(verifyState.get());
                  if (verifyState->overflowed() || getVerRes != kResultOk) {
                    throw ProbeError("ERR_STATE_ROUNDTRIP",
                                     "Verification component->getState after restore failed");
                  }
                  syncControllerFromState(
                      component.get(), controller.get(), verifyState.get(), rep.isSingleComponent);
                  const double verifyCtrlVal = controller->getParamNormalized(autoParamId);

                  if (!std::isfinite(restoredCtrlVal) ||
                      std::abs(restoredCtrlVal - savedCtrlVal) > kParamTol ||
                      !std::isfinite(verifyCtrlVal) ||
                      std::abs(verifyCtrlVal - savedCtrlVal) > kParamTol) {
                    throw ProbeError("ERR_STATE_ROUNDTRIP",
                                     "Restored parameter value outside tolerance after setState");
                  }
                  rep.stateRestoreExercised = true;
                }
              }
            }
          }
        }
      }

      rep.componentHandlerEdits = compHandler->editCalls.load(std::memory_order_relaxed);
      rep.pendingRestartCount = compHandler->restartCount.load(std::memory_order_relaxed);
      rep.pendingRestartFlags = compHandler->restartFlagsMask.load(std::memory_order_relaxed);
      rep.outputEventsCount = outEvents->accepted.load(std::memory_order_relaxed);
      rep.outputEventsRejected = outEvents->rejected.load(std::memory_order_relaxed);
      rep.outputParamChangesCount = outParamChanges->accepted.load(std::memory_order_relaxed);
      rep.outputParamChangesRejected = outParamChanges->rejected.load(std::memory_order_relaxed);

      // Explicitly detach handler and drop local plugin refs before PlugProvider terminates.
      handlerGuard.detach();
      processor.reset();
      controller.reset();
      component.reset();
    }

    double energy = 0.0;
    for (float v : rendered) {
      const double dv = static_cast<double>(v);
      rep.peak = std::max(rep.peak, std::abs(dv));
      energy += dv * dv;
    }
    rep.rms = std::sqrt(energy / static_cast<double>(rendered.size()));

    if (rep.isInstrument && rep.peak == 0.0) {
      throw ProbeError("ERR_SILENT_INSTRUMENT", "Selected instrument produced silent output");
    }

    if (!fs::create_directory(outDir, ec) || ec) {
      throw ProbeError("ERR_OUTPUT_DIR", "Failed to create new output directory");
    }

    auto writeFile = [&](const fs::path& p, const char* data, size_t len, bool bin) {
      std::ofstream f(p, bin ? (std::ios::binary | std::ios::trunc) : std::ios::trunc);
      f.write(data, static_cast<std::streamsize>(len));
      f.close();
      if (!f) throw ProbeError("ERR_IO", "Failed writing " + p.filename().string());
    };

    const std::string json = buildSuccessJson(rep);
    const std::string renderManifest =
        "{\"format\":\"f32le\",\"sampleRate\":48000,\"channels\":2,\"frames\":" +
        std::to_string(kTotalFrames) + ",\"data\":\"audio.f32\"}\n";

    writeFile(outDir / "audio.f32",
              reinterpret_cast<const char*>(rendered.data()),
              rendered.size() * sizeof(float),
              true);
    writeFile(outDir / "render.json", renderManifest.data(), renderManifest.size(), false);
    writeFile(outDir / "probe.json", json.data(), json.size(), false);

    std::cout << json;
    return 0;
  } catch (const ProbeError& e) {
    return emitError(e.code, e.what(), rep);
  } catch (const std::exception& e) {
    return emitError("ERR_UNEXPECTED", e.what(), rep);
  }
}

} // namespace

#if defined(_WIN32)
int wmain(int argc, wchar_t** argv) {
  try {
    std::vector<std::string> utf8;
    utf8.reserve(static_cast<size_t>(argc > 0 ? argc : 0));
    for (int i = 0; i < argc; ++i) {
      utf8.push_back(wideToUtf8(argv[i] ? argv[i] : L""));
    }
    std::vector<char*> pointers;
    pointers.reserve(utf8.size());
    for (auto& value : utf8) pointers.push_back(value.data());
    return probeMain(argc, pointers.data());
  } catch (const std::exception& e) {
    Report rep;
    return emitError("ERR_PATH_UTF8", e.what(), rep);
  }
}
#else
int main(int argc, char** argv) {
  return probeMain(argc, argv);
}
#endif
