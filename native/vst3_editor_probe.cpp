#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/base/smartpointer.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivsthostapplication.h"
#include "pluginterfaces/vst/ivstmessage.h"
#include "pluginterfaces/vst/ivstpluginterfacesupport.h"

#include <X11/Xlib.h>
#include <X11/Xutil.h>

#include <poll.h>
#include <unistd.h>
#include <fcntl.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <locale>
#include <sstream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#if !defined(__linux__)
#error "vst3_editor_probe is the Linux X11 editor probe only"
#endif

namespace {

namespace fs = std::filesystem;
using Steinberg::FUnknown;
using Steinberg::IPtr;
using Steinberg::TUID;
using Steinberg::ViewRect;
using Steinberg::int32;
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
namespace XLoop = Steinberg::Linux;

constexpr int kInstances = 2;
constexpr int kMaxDim = 4096;
constexpr int kMaxHandlers = 64;
constexpr int kMaxTimers = 64;
constexpr int kMaxPendingResize = 32;
constexpr int kMaxResizeCascade = 8;
constexpr int kShowPumpMs = 700;
constexpr int kPostResizePumpMs = 300;
constexpr int kMinPumpMs = 100;
constexpr int kMaxPumpIterations = 2000;
constexpr int kScreenshotMaxEdge = 2048;
constexpr int kTotalBudgetMs = 10000;
constexpr uint32_t kXEmbedMapped = 1u << 0;
constexpr long kXEmbedEmbeddedNotify = 0;
constexpr long kXEmbedWindowActivate = 1;
constexpr long kXEmbedFocusIn = 4;

struct ProbeError : std::runtime_error {
  std::string code;
  ProbeError(std::string c, const std::string& message)
      : std::runtime_error(message), code(std::move(c)) {}
};

struct XErrorState {
  std::atomic<int> count{0};
  std::atomic<int> code{0};
  std::atomic<unsigned long> request{0};
};

XErrorState gXError;
std::atomic<int> gGuiExercised{0};
std::atomic<int> gCompletedCycles{0};
std::atomic<int> gInstancesCompleted{0};
std::atomic<int> gRequestedCycles{0};
std::vector<std::vector<uint8_t>> screenshotBytes;
int receiptFd = STDOUT_FILENO;
struct ReceiptChannel {
  int saved = -1;
  void redirect() {
    std::cout.flush();
    saved = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3);
    if (saved < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) throw ProbeError("ERR_IO", "Cannot isolate plugin diagnostics");
    receiptFd = saved;
  }
  ~ReceiptChannel() { if (saved >= 0) close(saved); }
};
bool printReceipt(const std::string& json) {
  std::cout.flush();
  size_t offset = 0;
  while (offset < json.size()) {
    const auto n = write(receiptFd, json.data() + offset, json.size() - offset);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return false;
    offset += static_cast<size_t>(n);
  }
  return true;
}

int onXError(Display*, XErrorEvent* event) {
  if (!event) return 0;
  gXError.count.fetch_add(1, std::memory_order_relaxed);
  gXError.code.store(event->error_code, std::memory_order_relaxed);
  gXError.request.store(event->request_code, std::memory_order_relaxed);
  return 0;
}

int onXIoError(Display*) {
  const int gui = gGuiExercised.load(std::memory_order_relaxed);
  const int cycles = gCompletedCycles.load(std::memory_order_relaxed);
  const int instances = gInstancesCompleted.load(std::memory_order_relaxed);
  const int requested = gRequestedCycles.load(std::memory_order_relaxed);
  std::ostringstream out;
  out.imbue(std::locale::classic());
  out << "{\"ok\":false,\"format\":\"vst3\",\"errorCode\":\"ERR_X11_IO\""
      << ",\"error\":\"X server connection lost\""
      << ",\"guiExercised\":" << (gui ? "true" : "false")
      << ",\"audioProcessed\":false,\"productionQualified\":false"
      << ",\"requestedCycles\":" << requested
      << ",\"completedCycles\":" << cycles
      << ",\"instancesCompleted\":" << instances
      << ",\"resizeSupported\":false,\"resizeStatus\":\"not_attempted\""
      << ",\"errors\":1,\"pendingRestartCount\":0,\"pendingResizeCount\":0"
      << ",\"eventHandlerOverflow\":0,\"timerOverflow\":0,\"pendingOverflow\":0"
      << ",\"leakCount\":0}\n";
  const std::string text = out.str();
  const ssize_t unused = ::write(receiptFd, text.data(), text.size());
  (void)unused;
  _exit(3);
}

std::string jsonEsc(const std::string& text) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(text.size() + 8);
  for (unsigned char c : text) {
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

int parseCycles(const char* text) {
  if (!text || !text[0]) {
    throw ProbeError("ERR_ARGS", "Usage: vst3_editor_probe PLUGIN_PATH NEW_OUTPUT_DIRECTORY [CYCLES]");
  }
  int value = 0;
  for (const char* p = text; *p; ++p) {
    if (*p < '0' || *p > '9') {
      throw ProbeError("ERR_ARGS", "CYCLES must be an integer from 1 to 3");
    }
    value = value * 10 + (*p - '0');
    if (value > 3) throw ProbeError("ERR_ARGS", "CYCLES must be an integer from 1 to 3");
  }
  if (value < 1) throw ProbeError("ERR_ARGS", "CYCLES must be an integer from 1 to 3");
  return value;
}

bool succeeded(tresult result) { return result == kResultOk || result == kResultTrue; }

bool dimensions(const ViewRect& rect, int32& width, int32& height) {
  const int64_t w = int64_t(rect.right) - rect.left, h = int64_t(rect.bottom) - rect.top;
  if (w < 1 || h < 1 || w > kMaxDim || h > kMaxDim) return false;
  width = static_cast<int32>(w); height = static_cast<int32>(h); return true;
}


struct Report {
  std::string pluginPath;
  std::string pluginName;
  std::string pluginVendor;
  std::string pluginVersion;
  std::string sdkVersion;
  std::string classId;
  std::string classIdRaw;
  std::string subCategories;
  std::string resizeStatus = "not_attempted";
  std::string screenshotNote;
  std::vector<std::string> screenshotFiles;
  std::array<int, kInstances> instanceCycles{{0, 0}};

  int requestedCycles = 2;
  int completedCycles = 0;
  int instancesCompleted = 0;
  int errors = 0;
  int pendingRestartCount = 0;
  int pendingResizeCount = 0;
  int eventHandlerOverflow = 0;
  int timerOverflow = 0;
  int pendingOverflow = 0;
  int leakCount = 0;
  int leftoverEventHandlers = 0;
  int leftoverTimers = 0;
  int hostRefLeaks = 0;
  int rejectedResize = 0;
  int offThreadCalls = 0;
  int timerFires = 0;
  int fdDispatches = 0;
  int fdErrors = 0;
  int xErrors = 0;
  int xErrorsTeardown = 0;
  int childWindows = 0;
  int xembedInfoMissing = 0;
  int maxEventHandlers = 0;
  int maxTimers = 0;
  int editCalls = 0;
  int restartFlags = 0;
  int initialWidth = 0;
  int initialHeight = 0;
  int appliedWidth = 0;
  int appliedHeight = 0;
  int actualWidth = 0;
  int actualHeight = 0;
  int x11Width = 0;
  int x11Height = 0;
  int screenWidth = 0;
  int screenHeight = 0;

  bool resizeSupported = false;
  bool resizeExercised = false;
  bool resizeMatched = false;
  bool singleComponent = false;
  bool controllerPresent = false;
  bool screenshotCaptured = false;
  bool onSizeDeferred = false;
  bool audioActivated = false;
};

class Session;

class ProbeRunLoop final : public XLoop::IRunLoop {
public:
  explicit ProbeRunLoop(Session* session) : session(session) {}

  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override;
  uint32 PLUGIN_API addRef() override;
  uint32 PLUGIN_API release() override;
  tresult PLUGIN_API registerEventHandler(XLoop::IEventHandler* handler, XLoop::FileDescriptor fd) override;
  tresult PLUGIN_API unregisterEventHandler(XLoop::IEventHandler* handler) override;
  tresult PLUGIN_API registerTimer(XLoop::ITimerHandler* handler, XLoop::TimerInterval milliseconds) override;
  tresult PLUGIN_API unregisterTimer(XLoop::ITimerHandler* handler) override;

  int32 refCount() const { return ref.load(std::memory_order_acquire); }
  int liveEvents() const;
  int liveTimers() const;
  void clear();
  void service(Display* display, int timeoutMs);
  std::chrono::milliseconds nextTimerDelay(std::chrono::steady_clock::time_point now) const;

  Session* session = nullptr;
  bool accepting = true;

private:
  struct EventSlot {
    bool used = false;
    bool suspended = false;
    int fd = -1;
    uint64_t generation = 0;
    IPtr<XLoop::IEventHandler> handler;
  };
  struct TimerSlot {
    bool used = false;
    XLoop::TimerInterval intervalMs = 0;
    std::chrono::steady_clock::time_point next{};
    IPtr<XLoop::ITimerHandler> handler;
  };

  std::atomic<int32> ref{1};
  std::array<EventSlot, kMaxHandlers> events{};
  std::array<TimerSlot, kMaxTimers> timers{};
};

class ProbeFrame final : public Steinberg::IPlugFrame {
public:
  ProbeFrame(Session* session, ProbeRunLoop* loop) : session(session), loop(loop) {}

  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override;
  uint32 PLUGIN_API addRef() override;
  uint32 PLUGIN_API release() override;
  tresult PLUGIN_API resizeView(Steinberg::IPlugView* view, ViewRect* newSize) override;
  int32 refCount() const { return ref.load(std::memory_order_acquire); }

  Session* session = nullptr;
  ProbeRunLoop* loop = nullptr;

private:
  std::atomic<int32> ref{1};
};

class ProbeInterfaceSupport final : public Vst::IPlugInterfaceSupport {
public:
  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override;
  uint32 PLUGIN_API addRef() override;
  uint32 PLUGIN_API release() override;
  tresult PLUGIN_API isPlugInterfaceSupported(const TUID iid) override;
  int32 refCount() const { return ref.load(std::memory_order_acquire); }

private:
  std::atomic<int32> ref{1};
};

class ProbeHostApp final : public Vst::IHostApplication {
public:
  explicit ProbeHostApp(Session* session)
      : session(session),
        runLoop(owned(new ProbeRunLoop(session))),
        support(owned(new ProbeInterfaceSupport())) {}

  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override;
  uint32 PLUGIN_API addRef() override;
  uint32 PLUGIN_API release() override;
  tresult PLUGIN_API getName(Steinberg::Vst::String128 name) override;
  tresult PLUGIN_API createInstance(TUID cid, TUID iid, void** obj) override;
  int32 refCount() const { return ref.load(std::memory_order_acquire); }

  Session* session = nullptr;
  IPtr<ProbeRunLoop> runLoop;
  IPtr<ProbeInterfaceSupport> support;

private:
  std::atomic<int32> ref{1};
};

class ProbeComponentHandler final : public Vst::IComponentHandler {
public:
  ProbeComponentHandler(Session* session, Report* report) : session(session), report(report) {}

  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override;
  uint32 PLUGIN_API addRef() override;
  uint32 PLUGIN_API release() override;
  tresult PLUGIN_API beginEdit(Vst::ParamID) override;
  tresult PLUGIN_API performEdit(Vst::ParamID, Vst::ParamValue) override;
  tresult PLUGIN_API endEdit(Vst::ParamID) override;
  tresult PLUGIN_API restartComponent(int32 flags) override;
  int32 refCount() const { return ref.load(std::memory_order_acquire); }

  Session* session = nullptr;
  Report* report = nullptr;

private:
  std::atomic<int32> ref{1};
};

struct ResizeReq {
  int32 left = 0;
  int32 top = 0;
  int32 right = 0;
  int32 bottom = 0;
};

class Session {
  friend class ProbeRunLoop;
  friend class ProbeFrame;
  friend struct EditorGuard;
public:
  std::atomic<int> rejectedOffThread{0};
  int pluginResizeDepth = 0;
  bool requireMain() {
    if (std::this_thread::get_id() == mainThread) return true;
    rejectedOffThread.fetch_add(1, std::memory_order_relaxed);
    return false;
  }
  Report* report = nullptr;
  std::thread::id mainThread{};
  IPtr<ProbeHostApp> host;
  IPtr<ProbeFrame> frame;
  ProbeRunLoop* loop = nullptr;
  Display* display = nullptr;
  int screen = 0;
  Steinberg::IPlugView* activeView = nullptr;
  ::Window topWindow = 0;
  ::Window plugParent = 0;
  ::Window plugWindow = 0;
  Atom xembedAtom = 0;
  Atom xembedInfoAtom = 0;
  bool windowsReady = false;
  bool attachedNow = false;
  bool closing = false;
  bool draining = false;
  bool x11Ready = false;
  int callbackDepth = 0;
  int xErrorBaseline = 0;
  std::string deferredCode;
  std::string deferredMessage;
  std::array<ResizeReq, kMaxPendingResize> resizeQ{};
  int resizeCount = 0;
  ResizeReq pluginTold{};
  bool hasPluginTold = false;
  std::chrono::steady_clock::time_point deadline{};

  void open(Report& target);
  void shutdown();
  void runInstances(int cycles);
  void raiseDeferred();
  void setDeferred(const ProbeError& error);
  void setDeferred(const std::string& code, const std::string& message);
  tresult enqueueResize(const ViewRect& rect);
  void drainResizes();
  void pump(std::chrono::milliseconds budget, std::chrono::milliseconds minimum);
  void exerciseResize();
  bool captureParent(std::vector<uint8_t>& ppm, std::string& note);

  template <class Fn>
  void callPlugin(Fn&& fn) {
    {
      struct Depth {
        Session* session;
        explicit Depth(Session* s) : session(s) { ++session->callbackDepth; }
        ~Depth() noexcept {
          --session->callbackDepth;
          if (session->callbackDepth < 0) session->callbackDepth = 0;
          if (session->callbackDepth == 0 && !session->closing && std::uncaught_exceptions() == 0) {
            try {
              session->drainResizes();
            } catch (const ProbeError& error) {
              session->setDeferred(error);
            } catch (const std::exception& error) {
              session->setDeferred("ERR_UNEXPECTED", error.what());
            }
          }
        }
      } depth{this};
      fn();
    }
    if (deferredCode.empty()) checkCapacity();
    raiseDeferred();
  }

private:
  void adoptChild(::Window child);
  void drainX();
  void sendXEmbed(::Window child, long opcode, long detail);
  bool readXEmbedInfo(::Window child, uint32_t& version, uint32_t& flags);
  void applyResize(const ResizeReq& req);
  void destroyWindows();
  bool windowSize(::Window window, int32& width, int32& height) const;
  void noteXErrors();
  void checkCapacity();
  void rememberPluginSize(const ViewRect& rect);
};

tresult PLUGIN_API ProbeRunLoop::queryInterface(const TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  if (Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, XLoop::IRunLoop::iid)) {
    addRef();
    *obj = static_cast<XLoop::IRunLoop*>(this);
    return kResultOk;
  }
  *obj = nullptr;
  return kNoInterface;
}

uint32 PLUGIN_API ProbeRunLoop::addRef() {
  return static_cast<uint32>(ref.fetch_add(1, std::memory_order_relaxed) + 1);
}

uint32 PLUGIN_API ProbeRunLoop::release() {
  const int32 next = ref.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0) {
    delete this;
    return 0;
  }
  return static_cast<uint32>(next);
}

int ProbeRunLoop::liveEvents() const {
  int count = 0;
  for (const auto& slot : events) {
    if (slot.used) ++count;
  }
  return count;
}

int ProbeRunLoop::liveTimers() const {
  int count = 0;
  for (const auto& slot : timers) {
    if (slot.used) ++count;
  }
  return count;
}

void ProbeRunLoop::clear() {
  accepting = false;
  for (auto& slot : events) {
    if (!slot.used && !slot.handler) continue;
    slot.used = false;
    slot.suspended = false;
    slot.fd = -1;
    XLoop::IEventHandler* raw = slot.handler.take();
    if (raw) raw->release();
  }
  for (auto& slot : timers) {
    if (!slot.used && !slot.handler) continue;
    slot.used = false;
    slot.intervalMs = 0;
    XLoop::ITimerHandler* raw = slot.handler.take();
    if (raw) raw->release();
  }
  accepting = true;
}

tresult PLUGIN_API ProbeRunLoop::registerEventHandler(XLoop::IEventHandler* handler,
                                                      XLoop::FileDescriptor fd) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (!accepting || !handler || fd < 0 || fcntl(fd, F_GETFD) < 0) return kInvalidArgument;
  for (const auto& slot : events) {
    if (slot.used && (slot.fd == fd || slot.handler.get() == handler)) return kInvalidArgument;
  }
  for (auto& slot : events) {
    if (slot.used) continue;
    slot.used = true;
    slot.suspended = false;
    slot.fd = fd;
    ++slot.generation;
    slot.handler = handler;
    if (session->report) {
      session->report->maxEventHandlers =
          std::max(session->report->maxEventHandlers, liveEvents());
    }
    return kResultOk;
  }
  if (session->report) ++session->report->eventHandlerOverflow;
  return kOutOfMemory;
}

tresult PLUGIN_API ProbeRunLoop::unregisterEventHandler(XLoop::IEventHandler* handler) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (!handler) return kInvalidArgument;
  for (auto& slot : events) {
    if (!slot.used || slot.handler.get() != handler) continue;
    slot.used = false;
    slot.suspended = false;
    slot.fd = -1;
    ++slot.generation;
    slot.handler = nullptr;
    return kResultOk;
  }
  return kResultFalse;
}

tresult PLUGIN_API ProbeRunLoop::registerTimer(XLoop::ITimerHandler* handler,
                                               XLoop::TimerInterval milliseconds) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (!accepting || !handler || milliseconds == 0) return kInvalidArgument;
  for (const auto& slot : timers) {
    if (slot.used && slot.handler.get() == handler) return kInvalidArgument;
  }
  if (milliseconds > 60ull * 60ull * 1000ull) return kInvalidArgument;
  const auto capped = milliseconds;
  for (auto& slot : timers) {
    if (slot.used) continue;
    slot.used = true;
    slot.intervalMs = capped;
    slot.next = std::chrono::steady_clock::now() +
                std::chrono::milliseconds(static_cast<int64_t>(capped));
    slot.handler = handler;
    if (session->report) {
      session->report->maxTimers = std::max(session->report->maxTimers, liveTimers());
    }
    return kResultOk;
  }
  if (session->report) ++session->report->timerOverflow;
  return kOutOfMemory;
}

tresult PLUGIN_API ProbeRunLoop::unregisterTimer(XLoop::ITimerHandler* handler) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (!handler) return kInvalidArgument;
  for (auto& slot : timers) {
    if (!slot.used || slot.handler.get() != handler) continue;
    slot.used = false;
    slot.intervalMs = 0;
    slot.handler = nullptr;
    return kResultOk;
  }
  return kResultFalse;
}

std::chrono::milliseconds ProbeRunLoop::nextTimerDelay(
    std::chrono::steady_clock::time_point now) const {
  auto wait = std::chrono::milliseconds(20);
  for (const auto& slot : timers) {
    if (!slot.used) continue;
    if (slot.next <= now) return std::chrono::milliseconds(0);
    const auto due = std::chrono::duration_cast<std::chrono::milliseconds>(slot.next - now);
    if (due < wait) wait = due;
  }
  return wait;
}

void ProbeRunLoop::service(Display* display, int timeoutMs) {
  if (!session) return;
  pollfd fds[kMaxHandlers + 1];
  int eventIndex[kMaxHandlers + 1];
  uint64_t generations[kMaxHandlers + 1]{};
  int count = 0;
  if (display) {
    fds[count].fd = XConnectionNumber(display);
    fds[count].events = POLLIN;
    fds[count].revents = 0;
    eventIndex[count] = -1;
    ++count;
  }
  for (int i = 0; i < kMaxHandlers; ++i) {
    if (!events[i].used || events[i].suspended || events[i].fd < 0) continue;
    fds[count].fd = events[i].fd;
    fds[count].events = POLLIN;
    fds[count].revents = 0;
    eventIndex[count] = i;
    generations[count] = events[i].generation;
    ++count;
  }
  if (count == 0) {
    if (timeoutMs > 0) std::this_thread::sleep_for(std::chrono::milliseconds(timeoutMs));
  } else {
    const int polled = ::poll(fds, static_cast<nfds_t>(count), std::max(0, timeoutMs));
    if (polled < 0 && errno != EINTR && session->report) ++session->report->fdErrors;
  }
  if (display) session->drainX();
  for (int n = 0; n < count; ++n) {
    const int index = eventIndex[n];
    if (index < 0) continue;
    if (!events[index].used || events[index].generation != generations[n] || events[index].fd != fds[n].fd) continue;
    const short revents = fds[n].revents;
    if (revents & (POLLERR | POLLNVAL | POLLHUP)) {
      if (session->report) ++session->report->fdErrors;
      if (revents & POLLNVAL) events[index].suspended = true;
    }
    if ((revents & POLLIN) == 0) continue;
    IPtr<XLoop::IEventHandler> handler = events[index].handler;
    const int fd = events[index].fd;
    if (!handler) continue;
    if (session->report) ++session->report->fdDispatches;
    session->callPlugin([&] { handler->onFDIsSet(fd); });
  }
  const auto now = std::chrono::steady_clock::now();
  for (int i = 0; i < kMaxTimers; ++i) {
    if (!timers[i].used || timers[i].next > now) continue;
    IPtr<XLoop::ITimerHandler> handler = timers[i].handler;
    const auto interval =
        std::chrono::milliseconds(static_cast<int64_t>(timers[i].intervalMs));
    timers[i].next = std::chrono::steady_clock::now() + interval;
    if (!handler) continue;
    if (session->report) ++session->report->timerFires;
    session->callPlugin([&] { handler->onTimer(); });
  }
}

tresult PLUGIN_API ProbeFrame::queryInterface(const TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  if (Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Steinberg::IPlugFrame::iid)) {
    addRef();
    *obj = static_cast<Steinberg::IPlugFrame*>(this);
    return kResultOk;
  }
  if (loop && Steinberg::FUnknownPrivate::iidEqual(iid, XLoop::IRunLoop::iid)) {
    return loop->queryInterface(iid, obj);
  }
  *obj = nullptr;
  return kNoInterface;
}

uint32 PLUGIN_API ProbeFrame::addRef() {
  return static_cast<uint32>(ref.fetch_add(1, std::memory_order_relaxed) + 1);
}

uint32 PLUGIN_API ProbeFrame::release() {
  const int32 next = ref.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0) {
    delete this;
    return 0;
  }
  return static_cast<uint32>(next);
}

tresult PLUGIN_API ProbeFrame::resizeView(Steinberg::IPlugView* view, ViewRect* newSize) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (!view || !newSize || view != session->activeView) return kInvalidArgument;
  if (session->closing || !session->windowsReady) return kResultFalse;
  const int64_t width = int64_t(newSize->right) - newSize->left;
  const int64_t height = int64_t(newSize->bottom) - newSize->top;
  if (width < 1 || height < 1 || width > kMaxDim || height > kMaxDim) return kInvalidArgument;
  if (session->pluginResizeDepth >= kMaxResizeCascade) {
    ++session->report->pendingOverflow;
    return kResultFalse;
  }
  struct Depth { int& value; Depth(int& v) : value(v) { ++value; } ~Depth() { --value; } } depth(session->pluginResizeDepth);
  try {
    session->applyResize({newSize->left, newSize->top, newSize->right, newSize->bottom});
    return kResultOk;
  } catch (const ProbeError& error) {
    session->setDeferred(error);
  } catch (const std::exception& error) {
    session->setDeferred("ERR_GUI_RESIZE", error.what());
  }
  return kResultFalse;
}

tresult PLUGIN_API ProbeInterfaceSupport::queryInterface(const TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  if (Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IPlugInterfaceSupport::iid)) {
    addRef();
    *obj = static_cast<Vst::IPlugInterfaceSupport*>(this);
    return kResultOk;
  }
  *obj = nullptr;
  return kNoInterface;
}

uint32 PLUGIN_API ProbeInterfaceSupport::addRef() {
  return static_cast<uint32>(ref.fetch_add(1, std::memory_order_relaxed) + 1);
}

uint32 PLUGIN_API ProbeInterfaceSupport::release() {
  const int32 next = ref.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0) {
    delete this;
    return 0;
  }
  return static_cast<uint32>(next);
}

tresult PLUGIN_API ProbeInterfaceSupport::isPlugInterfaceSupported(const TUID iid) {
  // Host calls these plugin interfaces. Audio processing is intentionally absent.
  if (Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IComponent::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IEditController::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IConnectionPoint::iid)) {
    return kResultOk;
  }
  return kResultFalse;
}

tresult PLUGIN_API ProbeHostApp::queryInterface(const TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  if (Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IHostApplication::iid)) {
    addRef();
    *obj = static_cast<Vst::IHostApplication*>(this);
    return kResultOk;
  }
  if (support && Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IPlugInterfaceSupport::iid)) {
    return support->queryInterface(iid, obj);
  }
  if (runLoop && Steinberg::FUnknownPrivate::iidEqual(iid, XLoop::IRunLoop::iid)) {
    return runLoop->queryInterface(iid, obj);
  }
  *obj = nullptr;
  return kNoInterface;
}

uint32 PLUGIN_API ProbeHostApp::addRef() {
  return static_cast<uint32>(ref.fetch_add(1, std::memory_order_relaxed) + 1);
}

uint32 PLUGIN_API ProbeHostApp::release() {
  const int32 next = ref.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0) {
    delete this;
    return 0;
  }
  return static_cast<uint32>(next);
}

tresult PLUGIN_API ProbeHostApp::getName(Steinberg::Vst::String128 name) {
  if (!name) return kInvalidArgument;
  static constexpr char kName[] = "Fractal VST3 Editor Probe";
  size_t i = 0;
  for (; kName[i] && i + 1 < 128; ++i) name[i] = static_cast<Steinberg::Vst::TChar>(kName[i]);
  name[i] = 0;
  return kResultOk;
}

tresult PLUGIN_API ProbeHostApp::createInstance(TUID cid, TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  *obj = nullptr;
  if (Steinberg::FUnknownPrivate::iidEqual(cid, Vst::IMessage::iid) &&
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IMessage::iid)) {
    *obj = new Vst::HostMessage();
    return kResultOk;
  }
  if (Steinberg::FUnknownPrivate::iidEqual(cid, Vst::IAttributeList::iid) &&
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IAttributeList::iid)) {
    if (auto list = Vst::HostAttributeList::make()) {
      *obj = list.take();
      return kResultOk;
    }
    return kOutOfMemory;
  }
  return kResultFalse;
}

tresult PLUGIN_API ProbeComponentHandler::queryInterface(const TUID iid, void** obj) {
  if (!obj) return kInvalidArgument;
  if (Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) ||
      Steinberg::FUnknownPrivate::iidEqual(iid, Vst::IComponentHandler::iid)) {
    addRef();
    *obj = static_cast<Vst::IComponentHandler*>(this);
    return kResultOk;
  }
  *obj = nullptr;
  return kNoInterface;
}

uint32 PLUGIN_API ProbeComponentHandler::addRef() {
  return static_cast<uint32>(ref.fetch_add(1, std::memory_order_relaxed) + 1);
}

uint32 PLUGIN_API ProbeComponentHandler::release() {
  const int32 next = ref.fetch_sub(1, std::memory_order_acq_rel) - 1;
  if (next == 0) {
    delete this;
    return 0;
  }
  return static_cast<uint32>(next);
}

tresult PLUGIN_API ProbeComponentHandler::beginEdit(Vst::ParamID) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (report) ++report->editCalls;
  return kResultOk;
}

tresult PLUGIN_API ProbeComponentHandler::performEdit(Vst::ParamID, Vst::ParamValue) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (report) ++report->editCalls;
  return kResultOk;
}

tresult PLUGIN_API ProbeComponentHandler::endEdit(Vst::ParamID) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (report) ++report->editCalls;
  return kResultOk;
}

tresult PLUGIN_API ProbeComponentHandler::restartComponent(int32 flags) {
  if (!session || !session->requireMain()) return kResultFalse;
  if (report) {
    ++report->pendingRestartCount;
    report->restartFlags |= flags;
  }
  return kResultOk;
}

void Session::setDeferred(const ProbeError& error) { setDeferred(error.code, error.what()); }

void Session::setDeferred(const std::string& code, const std::string& message) {
  if (deferredCode.empty()) {
    deferredCode = code;
    deferredMessage = message;
  }
}

void Session::raiseDeferred() {
  if (deferredCode.empty()) return;
  const std::string code = std::move(deferredCode);
  const std::string message = std::move(deferredMessage);
  deferredCode.clear();
  deferredMessage.clear();
  throw ProbeError(code, message);
}

void Session::checkCapacity() {
  if (!report) return;
  if (report->eventHandlerOverflow || report->timerOverflow || report->pendingOverflow) {
    throw ProbeError("ERR_GUI_CAPACITY", "Fixed GUI registration or pending-resize capacity was exceeded");
  }
}

void Session::noteXErrors() {
  if (!report) return;
  const int now = gXError.count.load(std::memory_order_relaxed);
  if (now != xErrorBaseline) {
    report->xErrors += now - xErrorBaseline;
    xErrorBaseline = now;
    throw ProbeError("ERR_X11", "Xlib reported an error while the editor was attached");
  }
}

bool Session::windowSize(::Window window, int32& width, int32& height) const {
  if (!display || !window) return false;
  ::Window root = 0;
  int x = 0;
  int y = 0;
  unsigned int w = 0;
  unsigned int h = 0;
  unsigned int border = 0;
  unsigned int depth = 0;
  if (!XGetGeometry(display, window, &root, &x, &y, &w, &h, &border, &depth)) return false;
  if (w == 0 || h == 0 || w > static_cast<unsigned int>(kMaxDim) ||
      h > static_cast<unsigned int>(kMaxDim)) {
    return false;
  }
  width = static_cast<int32>(w);
  height = static_cast<int32>(h);
  return true;
}

void Session::sendXEmbed(::Window child, long opcode, long detail) {
  if (!display || !child || !xembedAtom) return;
  XEvent event{};
  event.xclient.type = ClientMessage;
  event.xclient.window = child;
  event.xclient.message_type = xembedAtom;
  event.xclient.format = 32;
  event.xclient.data.l[0] = CurrentTime;
  event.xclient.data.l[1] = opcode;
  event.xclient.data.l[2] = detail;
  event.xclient.data.l[3] = static_cast<long>(plugParent);
  event.xclient.data.l[4] = 0;
  XSendEvent(display, child, False, NoEventMask, &event);
}

bool Session::readXEmbedInfo(::Window child, uint32_t& version, uint32_t& flags) {
  version = 0;
  flags = 0;
  if (!display || !child || !xembedInfoAtom) return false;
  Atom actualType = 0;
  int actualFormat = 0;
  unsigned long items = 0;
  unsigned long bytesAfter = 0;
  unsigned char* data = nullptr;
  const int status = XGetWindowProperty(display, child, xembedInfoAtom, 0, 2, False, xembedInfoAtom,
                                        &actualType, &actualFormat, &items, &bytesAfter, &data);
  if (status != 0 || !data) {
    if (data) XFree(data);
    return false;
  }
  bool ok = false;
  if (actualFormat == 32 && items >= 2) {
    const long* values = reinterpret_cast<const long*>(data);
    version = static_cast<uint32_t>(values[0]);
    flags = static_cast<uint32_t>(values[1]);
    ok = true;
  }
  XFree(data);
  return ok;
}

void Session::adoptChild(::Window child) {
  if (!child || child == plugParent || child == topWindow) return;
  plugWindow = child;
  if (report) ++report->childWindows;
  XSelectInput(display, child, PropertyChangeMask | StructureNotifyMask);
  uint32_t version = 0;
  uint32_t flags = 0;
  const bool infoMissing = !readXEmbedInfo(child, version, flags);
  if (infoMissing && report) ++report->xembedInfoMissing;
  XEvent event{};
  event.xclient.type = ClientMessage;
  event.xclient.window = child;
  event.xclient.message_type = xembedAtom;
  event.xclient.format = 32;
  event.xclient.data.l[0] = CurrentTime;
  event.xclient.data.l[1] = kXEmbedEmbeddedNotify;
  event.xclient.data.l[2] = 0;
  event.xclient.data.l[3] = static_cast<long>(plugParent);
  event.xclient.data.l[4] = static_cast<long>(version);
  XSendEvent(display, child, False, NoEventMask, &event);
  int32 width = 0;
  int32 height = 0;
  if (!windowSize(plugParent, width, height)) return;
  if (infoMissing || (flags & kXEmbedMapped)) XMapWindow(display, child);
  sendXEmbed(child, kXEmbedWindowActivate, 0);
  sendXEmbed(child, kXEmbedFocusIn, 0);
}

void Session::drainX() {
  if (!display) return;
  for (int count = 0; count < 256 && XPending(display); ++count) {
    if (std::chrono::steady_clock::now() >= deadline) throw ProbeError("ERR_GUI_BUDGET", "X11 event budget exceeded");
    XEvent event{};
    XNextEvent(display, &event);
    if (event.type == CreateNotify && event.xcreatewindow.parent == plugParent) {
      adoptChild(event.xcreatewindow.window);
    } else if (event.type == ReparentNotify && event.xreparent.parent == plugParent &&
               event.xreparent.window != plugParent) {
      adoptChild(event.xreparent.window);
    } else if (event.type == DestroyNotify && event.xdestroywindow.window == plugWindow) {
      plugWindow = 0;
    } else if (event.type == PropertyNotify && event.xproperty.window == plugWindow &&
               event.xproperty.atom == xembedInfoAtom) {
      uint32_t version = 0;
      uint32_t flags = 0;
      if (readXEmbedInfo(plugWindow, version, flags) && (flags & kXEmbedMapped)) {
        XMapWindow(display, plugWindow);
      }
    }
  }
}

void Session::destroyWindows() {
  windowsReady = false;
  if (!display) {
    topWindow = 0;
    plugParent = 0;
    plugWindow = 0;
    return;
  }
  const int before = gXError.count.load(std::memory_order_relaxed);
  if (plugParent) {
    XDestroyWindow(display, plugParent);
    plugParent = 0;
  }
  if (topWindow) {
    XDestroyWindow(display, topWindow);
    topWindow = 0;
  }
  plugWindow = 0;
  XSync(display, False);
  if (report) {
    const int after = gXError.count.load(std::memory_order_relaxed);
    report->xErrorsTeardown += std::max(0, after - before);
  }
  xErrorBaseline = gXError.count.load(std::memory_order_relaxed);
}

void Session::rememberPluginSize(const ViewRect& rect) {
  pluginTold = ResizeReq{rect.left, rect.top, rect.right, rect.bottom};
  hasPluginTold = true;
}

tresult Session::enqueueResize(const ViewRect& rect) {
  int32 width = 0, height = 0;
  if (!dimensions(rect, width, height)) {
    if (report) ++report->rejectedResize;
    return kInvalidArgument;
  }
  if (resizeCount >= kMaxPendingResize) {
    if (report) ++report->pendingOverflow;
    return kOutOfMemory;
  }
  resizeQ[static_cast<size_t>(resizeCount++)] =
      ResizeReq{rect.left, rect.top, rect.right, rect.bottom};
  if (report) report->pendingResizeCount = resizeCount;
  return kResultOk;
}

void Session::applyResize(const ResizeReq& req) {
  int32 width = 0, height = 0;
  if (!dimensions(ViewRect{req.left, req.top, req.right, req.bottom}, width, height))
    throw ProbeError("ERR_GUI_RESIZE", "Invalid resize rectangle");
  if (!display || !topWindow || !plugParent || !activeView) {
    throw ProbeError("ERR_GUI_RESIZE", "Resize requested without an attached X11 parent");
  }
  if (width <= 0 || height <= 0 || width > kMaxDim || height > kMaxDim) {
    throw ProbeError("ERR_GUI_RESIZE", "Resize request has invalid dimensions");
  }
  XResizeWindow(display, topWindow, static_cast<unsigned int>(width), static_cast<unsigned int>(height));
  XResizeWindow(display, plugParent, static_cast<unsigned int>(width), static_cast<unsigned int>(height));
  XSync(display, False);
  noteXErrors();
  if (hasPluginTold && pluginTold.right - pluginTold.left == width &&
      pluginTold.bottom - pluginTold.top == height) {
    if (report) {
      report->appliedWidth = width;
      report->appliedHeight = height;
      report->x11Width = width;
      report->x11Height = height;
    }
    return;
  }
  ViewRect applied{req.left, req.top, req.right, req.bottom};
  rememberPluginSize(applied);
  tresult sized = kResultFalse;
  callPlugin([&] { sized = activeView->onSize(&applied); });
  if (!succeeded(sized)) {
    throw ProbeError("ERR_GUI_RESIZE", "IPlugView::onSize rejected the host resize");
  }
  ViewRect got{};
  tresult read = kResultFalse;
  callPlugin([&] { read = activeView->getSize(&got); });
  int32 gotWidth = 0, gotHeight = 0;
  if (!succeeded(read) || !dimensions(got, gotWidth, gotHeight) || gotWidth != width || gotHeight != height) {
    throw ProbeError("ERR_GUI_RESIZE", "IPlugView::getSize after onSize did not match the applied size");
  }
  int32 xw = 0;
  int32 xh = 0;
  if (!windowSize(plugParent, xw, xh) || xw != width || xh != height) {
    throw ProbeError("ERR_GUI_RESIZE", "X11 parent geometry did not match the applied size");
  }
  rememberPluginSize(got);
  if (report) {
    report->appliedWidth = width;
    report->appliedHeight = height;
    report->actualWidth = got.getWidth();
    report->actualHeight = got.getHeight();
    report->x11Width = xw;
    report->x11Height = xh;
    report->resizeMatched = true;
  }
}

void Session::drainResizes() {
  if (draining || closing || !attachedNow || !activeView || !windowsReady) return;
  draining = true;
  struct Clear {
    bool& flag;
    ~Clear() { flag = false; }
  } clear{draining};
  int guard = 0;
  while (resizeCount > 0) {
    if (++guard > kMaxResizeCascade) {
      resizeCount = 0;
      if (report) {
        ++report->pendingOverflow;
        report->pendingResizeCount = 0;
      }
      throw ProbeError("ERR_GUI_RESIZE", "Plugin resize requests exceeded the cascade limit");
    }
    const ResizeReq req = resizeQ[0];
    std::move(resizeQ.begin() + 1, resizeQ.begin() + resizeCount, resizeQ.begin());
    --resizeCount;
    if (report) report->pendingResizeCount = resizeCount;
    applyResize(req);
  }
}

void Session::pump(std::chrono::milliseconds budget, std::chrono::milliseconds minimum) {
  const auto start = std::chrono::steady_clock::now();
  auto localEnd = start + budget;
  if (localEnd > deadline) localEnd = deadline;
  auto minimumEnd = start + minimum;
  if (minimumEnd > localEnd) minimumEnd = localEnd;
  if (std::chrono::steady_clock::now() >= localEnd) {
    throw ProbeError("ERR_GUI_BUDGET", "Editor probe exceeded its 10 second event-loop budget");
  }
  int iterations = 0;
  bool hot = false;
  while (iterations < kMaxPumpIterations) {
    const auto now = std::chrono::steady_clock::now();
    if (now >= localEnd) break;
    drainResizes();
    raiseDeferred();
    checkCapacity();
    auto wait = loop->nextTimerDelay(now);
    const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(localEnd - now);
    if (remaining < wait) wait = remaining;
    if (hot && wait > std::chrono::milliseconds(5)) wait = std::chrono::milliseconds(5);
    if (wait.count() > 20) wait = std::chrono::milliseconds(20);
    const auto sliceStart = std::chrono::steady_clock::now();
    loop->service(display, static_cast<int>(std::max<int64_t>(0, wait.count())));
    const auto elapsed = std::chrono::steady_clock::now() - sliceStart;
    hot = elapsed < std::chrono::milliseconds(1);
    ++iterations;
    noteXErrors();
    const bool idle = loop->liveEvents() == 0 && loop->liveTimers() == 0 && resizeCount == 0 &&
                      display && XPending(display) == 0;
    if (std::chrono::steady_clock::now() >= minimumEnd && idle) break;
  }
  drainResizes();
  raiseDeferred();
  checkCapacity();
  noteXErrors();
}

void Session::exerciseResize() {
  if (!activeView || !report) return;
  tresult can = kResultFalse;
  callPlugin([&] { can = activeView->canResize(); });
  if (can == kResultFalse || can == kNotImplemented) {
    if (report->resizeExercised && report->resizeSupported) {
      throw ProbeError("ERR_GUI_RESIZE", "Instances disagreed on IPlugView::canResize");
    }
    report->resizeSupported = false;
    report->resizeStatus = "unsupported";
    report->resizeExercised = true;
    return;
  }
  if (!succeeded(can)) {
    throw ProbeError("ERR_GUI_RESIZE", "IPlugView::canResize returned an unexpected result");
  }
  if (report->resizeExercised && !report->resizeSupported) {
    throw ProbeError("ERR_GUI_RESIZE", "Instances disagreed on IPlugView::canResize");
  }
  report->resizeSupported = true;
  ViewRect current{};
  tresult got = kResultFalse;
  callPlugin([&] { got = activeView->getSize(&current); });
  if (!succeeded(got)) throw ProbeError("ERR_GUI_SIZE", "IPlugView::getSize failed during resize");
  int32 cw = 0, ch = 0;
  if (!dimensions(current, cw, ch)) throw ProbeError("ERR_GUI_SIZE", "Invalid current view rectangle");
  const std::array<std::pair<int32, int32>, 4> candidates{{
      {cw + 48, ch + 32},
      {cw + 48, ch},
      {std::max<int32>(1, cw - 40), std::max<int32>(1, ch - 24)},
      {std::max<int32>(1, cw / 2), std::max<int32>(1, ch / 2)},
  }};
  bool found = false;
  ViewRect chosen = current;
  for (const auto& candidate : candidates) {
    if (candidate.first <= 0 || candidate.second <= 0 || candidate.first > kMaxDim ||
        candidate.second > kMaxDim) {
      continue;
    }
    if (candidate.first == cw && candidate.second == ch) continue;
    ViewRect trial{current.left, current.top, current.left + candidate.first,
                   current.top + candidate.second};
    tresult constrained = kNotImplemented;
    callPlugin([&] { constrained = activeView->checkSizeConstraint(&trial); });
    if (constrained == kNotImplemented) {
      chosen = ViewRect{current.left, current.top, current.left + candidate.first,
                        current.top + candidate.second};
    } else if (succeeded(constrained) || constrained == kResultFalse) {
      if (trial.getWidth() <= 0 || trial.getHeight() <= 0 || trial.getWidth() > kMaxDim ||
          trial.getHeight() > kMaxDim) {
        continue;
      }
      chosen = trial;
    } else {
      throw ProbeError("ERR_GUI_RESIZE", "IPlugView::checkSizeConstraint failed");
    }
    if (chosen.getWidth() != cw || chosen.getHeight() != ch) {
      found = true;
      break;
    }
  }
  report->resizeExercised = true;
  if (!found) {
    if (report->resizeStatus != "applied") {
      report->resizeStatus = "supported_constraint_fixed";
      report->resizeMatched = true;
      report->appliedWidth = cw;
      report->appliedHeight = ch;
      report->actualWidth = cw;
      report->actualHeight = ch;
    }
    return;
  }
  const tresult queued = enqueueResize(chosen);
  if (!succeeded(queued)) {
    throw ProbeError("ERR_GUI_CAPACITY", "Could not queue the host resize exercise");
  }
  drainResizes();
  report->resizeStatus = "applied";
  report->resizeExercised = true;
}

bool Session::captureParent(std::vector<uint8_t>& ppm, std::string& note) {
  ppm.clear();
  if (!display || !plugParent) {
    note = "parent_absent";
    return false;
  }
  const ::Window root = RootWindow(display, screen);
  if (plugParent == root || plugParent == topWindow) {
    note = "refused_non_parent";
    return false;
  }
  int32 width = 0;
  int32 height = 0;
  if (!windowSize(plugParent, width, height)) {
    note = "geometry_failed";
    return false;
  }
  if (width > kScreenshotMaxEdge || height > kScreenshotMaxEdge) {
    note = "parent_larger_than_screenshot_cap";
    return false;
  }
  const int before = gXError.count.load(std::memory_order_relaxed);
  XSync(display, False);
  XImage* image = XGetImage(display, plugParent, 0, 0, static_cast<unsigned int>(width),
                            static_cast<unsigned int>(height), AllPlanes, ZPixmap);
  const int after = gXError.count.load(std::memory_order_relaxed);
  if (report) report->xErrorsTeardown += std::max(0, after - before);
  xErrorBaseline = gXError.count.load(std::memory_order_relaxed);
  if (!image) {
    note = "xgetimage_failed";
    return false;
  }
  ppm.reserve(static_cast<size_t>(width) * static_cast<size_t>(height) * 3 + 64);
  std::ostringstream header;
  header.imbue(std::locale::classic());
  header << "P6\n" << width << " " << height << "\n255\n";
  const std::string headerText = header.str();
  ppm.insert(ppm.end(), headerText.begin(), headerText.end());
  auto shiftOf = [](unsigned long mask) {
    int shift = 0;
    if (!mask) return 0;
    while ((mask & 1ul) == 0ul && shift < 63) {
      mask >>= 1;
      ++shift;
    }
    int bits = 0;
    unsigned long probe = mask;
    while ((probe & 1ul) && bits < 64) {
      probe >>= 1;
      ++bits;
    }
    return std::min(63, shift + std::max(0, bits - 8));
  };
  const int rs = shiftOf(image->red_mask);
  const int gs = shiftOf(image->green_mask);
  const int bs = shiftOf(image->blue_mask);
  for (int32 y = 0; y < height; ++y) {
    for (int32 x = 0; x < width; ++x) {
      const unsigned long pixel = XGetPixel(image, x, y);
      ppm.push_back(static_cast<uint8_t>((pixel & image->red_mask) >> rs));
      ppm.push_back(static_cast<uint8_t>((pixel & image->green_mask) >> gs));
      ppm.push_back(static_cast<uint8_t>((pixel & image->blue_mask) >> bs));
    }
  }
  XDestroyImage(image);
  note.clear();
  return true;
}

void Session::open(Report& target) {
  report = &target;
  mainThread = std::this_thread::get_id();
  deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(kTotalBudgetMs);
  if (!XInitThreads()) {
    throw ProbeError("ERR_X11_DISPLAY", "XInitThreads failed");
  }
  XSetErrorHandler(onXError);
  XSetIOErrorHandler(onXIoError);
  display = XOpenDisplay(nullptr);
  if (!display) {
    throw ProbeError("ERR_X11_DISPLAY", "XOpenDisplay failed; this probe requires an X11 display");
  }
  x11Ready = true;
  screen = DefaultScreen(display);
  report->screenWidth = DisplayWidth(display, screen);
  report->screenHeight = DisplayHeight(display, screen);
  xembedAtom = XInternAtom(display, "_XEMBED", False);
  xembedInfoAtom = XInternAtom(display, "_XEMBED_INFO", False);
  host = owned(new ProbeHostApp(this));
  loop = host->runLoop.get();
  frame = owned(new ProbeFrame(this, loop));
  Vst::PluginContextFactory::instance().setPluginContext(host.get());
  xErrorBaseline = gXError.count.load(std::memory_order_relaxed);
}

void Session::shutdown() {
  closing = true;
  if (report) report->offThreadCalls = rejectedOffThread.load(std::memory_order_relaxed);
  resizeCount = 0;
  activeView = nullptr;
  attachedNow = false;
  destroyWindows();
  if (loop) loop->clear();
  frame.reset();
  host.reset();
  loop = nullptr;
  Vst::PluginContextFactory::instance().setPluginContext(nullptr);
  if (display) {
    const int before = gXError.count.load(std::memory_order_relaxed);
    XCloseDisplay(display);
    display = nullptr;
    if (report) report->xErrorsTeardown += std::max(0, gXError.count.load(std::memory_order_relaxed) - before);
  }
  x11Ready = false;
  closing = false;
}

struct InstanceGuard {
  Session& session;
  VST3::Hosting::Module::Ptr module;
  IPtr<Vst::PlugProvider> provider;
  IPtr<ProbeComponentHandler> handler;
  Vst::IEditController* controller = nullptr;
  bool handlerSet = false;

  explicit InstanceGuard(Session& s) : session(s) {}
  InstanceGuard(const InstanceGuard&) = delete;
  InstanceGuard& operator=(const InstanceGuard&) = delete;

  ~InstanceGuard() {
    if (handlerSet && controller) {
      try {
        controller->setComponentHandler(nullptr);
      } catch (...) {
      }
      handlerSet = false;
    }
    controller = nullptr;
    provider.reset();
    if (module) {
      try {
        module->getFactory().setHostContext(nullptr);
      } catch (...) {
      }
    }
    if (session.loop && session.report) {
      const int events = session.loop->liveEvents();
      const int timers = session.loop->liveTimers();
      session.report->leftoverEventHandlers += events;
      session.report->leftoverTimers += timers;
      session.report->leakCount += events + timers;
    }
    if (session.loop) session.loop->clear();
    module.reset();
    if (handler && session.report) {
      const int extra = handler->refCount() > 1 ? static_cast<int>(handler->refCount() - 1) : 0;
      session.report->hostRefLeaks += extra;
    }
    handler.reset();
  }
};

struct EditorGuard {
  Session& session;
  IPtr<Steinberg::IPlugView> view;
  bool frameSet = false;
  bool attached = false;
  bool closed = false;

  explicit EditorGuard(Session& s) : session(s) {}
  EditorGuard(const EditorGuard&) = delete;
  EditorGuard& operator=(const EditorGuard&) = delete;
  ~EditorGuard() { close(); }

  void close() noexcept {
    if (closed) return;
    closed = true;
    session.closing = true;
    session.attachedNow = false;
    session.resizeCount = 0;
    if (session.report) session.report->pendingResizeCount = 0;
    if (attached && view) {
      attached = false;
      try {
        view->removed();
      } catch (...) {
        session.setDeferred("ERR_GUI_REMOVE", "IPlugView::removed threw");
      }
    }
    if (frameSet && view) {
      frameSet = false;
      try {
        view->setFrame(nullptr);
      } catch (...) {
        session.setDeferred("ERR_GUI_FRAME", "IPlugView::setFrame(nullptr) threw");
      }
    }
    session.activeView = nullptr;
    view.reset();
    session.destroyWindows();
    session.closing = false;
  }
};

VST3::Hosting::ClassInfo selectSingleAudio(const VST3::Hosting::PluginFactory& factory) {
  std::vector<VST3::Hosting::ClassInfo> audio;
  for (const auto& info : factory.classInfos()) {
    if (info.category() == kVstAudioEffectClass) audio.push_back(info);
  }
  if (audio.empty()) {
    throw ProbeError("ERR_CLASS_SELECT", "Module exposes zero Audio Module Class entries");
  }
  if (audio.size() != 1) {
    throw ProbeError("ERR_CLASS_SELECT",
                     "Module exposes multiple Audio Module Class entries; the editor probe does not choose one");
  }
  return audio[0];
}

bool samePlug(const VST3::Hosting::ClassInfo& info, const Report& report) {
  return report.classId.empty() || info.ID().toString() == report.classId;
}

void Session::runInstances(int cycles) {
  std::ostringstream sdkErrors;
  struct ErrorStream {
    std::ostringstream& buffer;
    explicit ErrorStream(std::ostringstream& b) : buffer(b) {
      Vst::PlugProvider::setErrorStream(&buffer);
    }
    ~ErrorStream() {
      const std::string text = buffer.str();
      if (!text.empty()) std::cerr << text;
      Vst::PlugProvider::setErrorStream(nullptr);
    }
  } errorStream{sdkErrors};

  // One loaded module owns two sequential component/controller instances.
  // Hot unload/reload is a separate compatibility boundary, not editor reopen.
  std::string moduleError;
  auto sharedModule = VST3::Hosting::Module::create(report->pluginPath, moduleError);
  if (!sharedModule) throw ProbeError("ERR_MODULE_LOAD", moduleError.empty() ? "Module::create failed" : moduleError);
  for (int instance = 0; instance < kInstances; ++instance) {
    InstanceGuard loaded{*this};
    loaded.module = sharedModule;
    const VST3::Hosting::PluginFactory factory = loaded.module->getFactory();
    if (!factory.get()) throw ProbeError("ERR_FACTORY_MISSING", "Module returned a null factory");
    factory.setHostContext(host.get());
    const VST3::Hosting::ClassInfo selected = selectSingleAudio(factory);
    if (!samePlug(selected, *report)) {
      throw ProbeError("ERR_CLASS_SELECT", "The second module load did not expose the same single audio class");
    }
    if (report->classId.empty()) {
      report->classId = selected.ID().toString();
      report->classIdRaw = selected.ID().toString(false);
      report->pluginName = selected.name();
      report->pluginVendor = selected.vendor();
      report->pluginVersion = selected.version();
      report->sdkVersion = selected.sdkVersion();
      report->subCategories = selected.subCategoriesString();
    }
    loaded.provider = owned(new Vst::PlugProvider(factory, selected, true));
    const bool initialized = loaded.provider->initialize();
    Vst::IComponent* component = loaded.provider->getComponentPtr().get();
    loaded.controller = loaded.provider->getControllerPtr().get();
    bool single = false;
    if (component) {
      Vst::IEditController* raw = nullptr;
      if (succeeded(component->queryInterface(Vst::IEditController::iid, reinterpret_cast<void**>(&raw))) &&
          raw) {
        single = true;
        raw->release();
      }
    }
    report->singleComponent = single;
    report->controllerPresent = loaded.controller != nullptr;
    const std::string detail = sdkErrors.str();
    if (!component) {
      throw ProbeError("ERR_PLUGIN_INIT",
                       detail.empty() ? "PlugProvider could not create the component" : detail);
    }
    if (!loaded.controller) {
      throw ProbeError("ERR_GUI_UNSUPPORTED",
                       detail.empty() ? "Plugin has no edit controller" : detail);
    }
    if (!initialized) {
      throw ProbeError("ERR_PLUGIN_INIT",
                       detail.empty() ? "PlugProvider initialization failed" : detail);
    }
    checkCapacity();
    loaded.handler = owned(new ProbeComponentHandler(this, report));
    const tresult handlerResult = loaded.controller->setComponentHandler(loaded.handler.get());
    if (!succeeded(handlerResult)) {
      throw ProbeError("ERR_COMPONENT_HANDLER", "IEditController::setComponentHandler failed");
    }
    loaded.handlerSet = true;

    for (int cycle = 0; cycle < cycles; ++cycle) {
      if (std::chrono::steady_clock::now() >= deadline) {
        throw ProbeError("ERR_GUI_BUDGET", "Editor probe exceeded its 10 second event-loop budget");
      }
      std::cerr << "vst3_editor_probe instance " << (instance + 1) << " cycle " << (cycle + 1)
                << std::endl;
      EditorGuard editor{*this};
      callPlugin([&] { editor.view = owned(loaded.controller->createView(Vst::ViewType::kEditor)); });
      if (!editor.view) {
        throw ProbeError(report->completedCycles > 0 ? "ERR_GUI_REOPEN" : "ERR_GUI_UNSUPPORTED",
                         "Edit controller did not return an editor view");
      }
      activeView = editor.view.get();
      tresult platform = kResultFalse;
      callPlugin([&] {
        platform = editor.view->isPlatformTypeSupported(Steinberg::kPlatformTypeX11EmbedWindowID);
      });
      if (!succeeded(platform)) {
        throw ProbeError("ERR_GUI_UNSUPPORTED", "Editor does not support X11EmbedWindowID");
      }
      ViewRect size{};
      tresult sized = kResultFalse;
      callPlugin([&] { sized = editor.view->getSize(&size); });
      int32 width = 0, height = 0;
      if (!succeeded(sized) || !dimensions(size, width, height))
        throw ProbeError("ERR_GUI_SIZE", "Initial view rectangle is invalid");
      ResizeReq desired{size.left, size.top, size.right, size.bottom};
      resizeCount = 0;
      report->pendingResizeCount = 0;
      if (report->initialWidth == 0) {
        report->initialWidth = width;
        report->initialHeight = height;
        report->actualWidth = width;
        report->actualHeight = height;
        report->appliedWidth = width;
        report->appliedHeight = height;
        report->x11Width = width;
        report->x11Height = height;
      }
      Visual* visual = DefaultVisual(display, screen);
      const int depth = DefaultDepth(display, screen);
      XSetWindowAttributes attr{};
      attr.background_pixel = BlackPixel(display, screen);
      attr.border_pixel = BlackPixel(display, screen);
      attr.override_redirect = True;
      attr.event_mask = StructureNotifyMask | ExposureMask | FocusChangeMask;
      topWindow = XCreateWindow(display, RootWindow(display, screen), 40, 40,
                                static_cast<unsigned int>(width), static_cast<unsigned int>(height), 0,
                                depth, InputOutput, visual,
                                CWBackPixel | CWBorderPixel | CWOverrideRedirect | CWEventMask, &attr);
      if (!topWindow) throw ProbeError("ERR_X11", "XCreateWindow failed for the editor window");
      attr = {};
      attr.override_redirect = True;
      attr.event_mask = SubstructureNotifyMask | StructureNotifyMask | PropertyChangeMask;
      plugParent = XCreateWindow(
          display, topWindow, 0, 0, static_cast<unsigned int>(width), static_cast<unsigned int>(height),
          0, CopyFromParent, InputOutput, CopyFromParent, CWOverrideRedirect | CWEventMask, &attr);
      if (!plugParent) throw ProbeError("ERR_X11", "XCreateWindow failed for the editor parent");
      XStoreName(display, topWindow, "Fractal VST3 editor probe");
      XMapWindow(display, plugParent);
      XMapWindow(display, topWindow);
      XRaiseWindow(display, topWindow);
      XSync(display, False);
      noteXErrors();
      windowsReady = true;
      rememberPluginSize(ViewRect{size.left, size.top, size.right, size.bottom});
      tresult framed = kResultFalse;
      callPlugin([&] { framed = editor.view->setFrame(frame.get()); });
      if (!succeeded(framed) && framed != kNotImplemented) {
        throw ProbeError("ERR_GUI_FRAME", "IPlugView::setFrame failed");
      }
      editor.frameSet = succeeded(framed);
      tresult attach = kResultFalse;
      callPlugin([&] {
        attach = editor.view->attached(reinterpret_cast<void*>(static_cast<uintptr_t>(plugParent)),
                                       Steinberg::kPlatformTypeX11EmbedWindowID);
      });
      if (!succeeded(attach)) throw ProbeError("ERR_GUI_ATTACH", "IPlugView::attached failed");
      editor.attached = true;
      attachedNow = true;
      if (desired.right - desired.left != pluginTold.right - pluginTold.left ||
          desired.bottom - desired.top != pluginTold.bottom - pluginTold.top) {
        const tresult queued =
            enqueueResize(ViewRect{desired.left, desired.top, desired.right, desired.bottom});
        if (!succeeded(queued)) {
          throw ProbeError("ERR_GUI_CAPACITY", "Could not queue the editor size requested before attach");
        }
      }
      drainResizes();
      drainX();
      noteXErrors();
      callPlugin([&] { editor.view->onFocus(true); });
      pump(std::chrono::milliseconds(kShowPumpMs), std::chrono::milliseconds(kMinPumpMs));
      exerciseResize();
      pump(std::chrono::milliseconds(kPostResizePumpMs), std::chrono::milliseconds(50));
      std::vector<uint8_t> ppm;
      std::string note;
      if (cycle == cycles - 1 && captureParent(ppm, note)) {
        report->screenshotFiles.push_back("parent-instance-" + std::to_string(instance + 1) + ".ppm");
        report->screenshotCaptured = true;
        report->screenshotNote = report->screenshotFiles.back();
        screenshotBytes.push_back(std::move(ppm));
      } else if (!note.empty() && report->screenshotNote.empty()) {
        report->screenshotNote = note;
      }
      callPlugin([&] { editor.view->onFocus(false); });
      tresult removed = kResultFalse;
      closing = true;
      attachedNow = false;
      try {
        removed = editor.view->removed();
      } catch (...) {
        editor.attached = false;
        editor.close();
        throw ProbeError("ERR_GUI_REMOVE", "IPlugView::removed threw");
      }
      editor.attached = false;
      if (!succeeded(removed)) {
        editor.close();
        throw ProbeError("ERR_GUI_REMOVE", "IPlugView::removed failed");
      }
      tresult cleared = kResultFalse;
      if (editor.frameSet) {
        try {
          cleared = editor.view->setFrame(nullptr);
        } catch (...) {
          editor.frameSet = false;
          editor.close();
          throw ProbeError("ERR_GUI_FRAME", "IPlugView::setFrame(nullptr) threw");
        }
        editor.frameSet = false;
        if (!succeeded(cleared) && cleared != kNotImplemented) {
          editor.close();
          throw ProbeError("ERR_GUI_FRAME", "IPlugView::setFrame(nullptr) failed");
        }
      }
      editor.close();
      ++report->completedCycles;
      ++report->instanceCycles[static_cast<size_t>(instance)];
      gCompletedCycles.store(report->completedCycles, std::memory_order_relaxed);
      gGuiExercised.store(1, std::memory_order_relaxed);
      noteXErrors();
    }
    ++report->instancesCompleted;
    gInstancesCompleted.store(report->instancesCompleted, std::memory_order_relaxed);
  }
  sharedModule.reset(); // Release module globals before inspecting retained host references.
  const auto excess = [&](int32 refs) { return refs > 1 ? static_cast<int>(refs - 1) : 0; };
  if (host) report->hostRefLeaks += excess(host->refCount());
  if (loop) report->hostRefLeaks += excess(loop->refCount());
  if (frame) report->hostRefLeaks += excess(frame->refCount());
  if (host && host->support) report->hostRefLeaks += excess(host->support->refCount());
  report->leakCount += report->hostRefLeaks;
  if (report->leakCount) {
    throw ProbeError("ERR_GUI_LEAK", "Plugin GUI callbacks left event, timer, or host references");
  }
  if (resizeCount) {
    throw ProbeError("ERR_GUI_RESIZE", "Resize requests were still pending after the editor closed");
  }
  report->offThreadCalls = rejectedOffThread.load(std::memory_order_relaxed);
  if (report->offThreadCalls || report->fdErrors || report->xErrorsTeardown)
    throw ProbeError("ERR_GUI_CONTRACT", "Wrong-thread calls, FD errors or teardown errors occurred");
}

std::vector<std::string> limitations(const Report& report) {
  std::vector<std::string> items = {
      "linux_x11_embed_only",
      "sequential_two_instance_lifecycle",
      "no_audio_activation_or_processing",
      "host_advertises_component_edit_controller_connection_point_only",
      "restarts_and_editor_edits_counted_not_applied_to_a_processor",
      "bounded_synchronous_on_size_per_vst3_contract",
      "selected_public_fixture_only_not_general_compatibility",
      "one_module_two_sequential_instances_hot_unload_reload_not_qualified",
      "private_psy_bass_linux_build_has_no_usable_gui",
      "wayland_content_scale_keyboard_and_windows_not_exercised",
      "screenshot_is_the_x11_parent_drawable_only",
  };
  if (!report.resizeSupported) items.emplace_back("fixed_size_lifecycle");
  return items;
}

std::string buildJson(const Report& report, bool ok, const std::string& code, const std::string& message) {
  std::ostringstream out;
  out.imbue(std::locale::classic());
  out << std::boolalpha
      << "{\"ok\":" << ok
      << ",\"format\":\"vst3\""
      << ",\"guiExercised\":" << (report.completedCycles > 0)
      << ",\"audioProcessed\":false"
      << ",\"audioActivated\":" << report.audioActivated
      << ",\"productionQualified\":false"
      << ",\"requestedCycles\":" << report.requestedCycles
      << ",\"completedCycles\":" << report.completedCycles
      << ",\"instancesRequested\":" << kInstances
      << ",\"instancesCompleted\":" << report.instancesCompleted
      << ",\"instanceCycles\":[" << report.instanceCycles[0] << "," << report.instanceCycles[1] << "]"
      << ",\"resizeSupported\":" << report.resizeSupported
      << ",\"resizeStatus\":\"" << jsonEsc(report.resizeStatus) << "\""
      << ",\"resizeExercised\":" << report.resizeExercised
      << ",\"resizeMatched\":" << report.resizeMatched
      << ",\"errors\":" << report.errors
      << ",\"pendingRestartCount\":" << report.pendingRestartCount
      << ",\"pendingResizeCount\":" << report.pendingResizeCount
      << ",\"eventHandlerOverflow\":" << report.eventHandlerOverflow
      << ",\"timerOverflow\":" << report.timerOverflow
      << ",\"pendingOverflow\":" << report.pendingOverflow
      << ",\"leakCount\":" << report.leakCount
      << ",\"leftoverEventHandlers\":" << report.leftoverEventHandlers
      << ",\"leftoverTimers\":" << report.leftoverTimers
      << ",\"hostRefLeaks\":" << report.hostRefLeaks
      << ",\"rejectedResize\":" << report.rejectedResize
      << ",\"offThreadCalls\":" << report.offThreadCalls
      << ",\"timerFires\":" << report.timerFires
      << ",\"fdDispatches\":" << report.fdDispatches
      << ",\"fdErrors\":" << report.fdErrors
      << ",\"xErrors\":" << report.xErrors
      << ",\"xErrorsTeardown\":" << report.xErrorsTeardown
      << ",\"childWindows\":" << report.childWindows
      << ",\"xembedInfoMissing\":" << report.xembedInfoMissing
      << ",\"maxEventHandlers\":" << report.maxEventHandlers
      << ",\"maxTimers\":" << report.maxTimers
      << ",\"editCalls\":" << report.editCalls
      << ",\"restartFlags\":" << report.restartFlags
      << ",\"onSizeDeferred\":" << report.onSizeDeferred;
  if (!ok) {
    out << ",\"errorCode\":\"" << jsonEsc(code) << "\""
        << ",\"error\":\"" << jsonEsc(message) << "\"";
  }
  out << ",\"pluginPath\":\"" << jsonEsc(report.pluginPath) << "\""
      << ",\"classId\":\"" << jsonEsc(report.classId) << "\""
      << ",\"classIdRaw\":\"" << jsonEsc(report.classIdRaw) << "\""
      << ",\"pluginName\":\"" << jsonEsc(report.pluginName) << "\""
      << ",\"pluginVendor\":\"" << jsonEsc(report.pluginVendor) << "\""
      << ",\"pluginVersion\":\"" << jsonEsc(report.pluginVersion) << "\""
      << ",\"sdkVersion\":\"" << jsonEsc(report.sdkVersion) << "\""
      << ",\"subCategories\":\"" << jsonEsc(report.subCategories) << "\""
      << ",\"singleComponent\":" << report.singleComponent
      << ",\"controllerPresent\":" << report.controllerPresent
      << ",\"initialWidth\":" << report.initialWidth
      << ",\"initialHeight\":" << report.initialHeight
      << ",\"appliedWidth\":" << report.appliedWidth
      << ",\"appliedHeight\":" << report.appliedHeight
      << ",\"actualWidth\":" << report.actualWidth
      << ",\"actualHeight\":" << report.actualHeight
      << ",\"x11Width\":" << report.x11Width
      << ",\"x11Height\":" << report.x11Height
      << ",\"screenWidth\":" << report.screenWidth
      << ",\"screenHeight\":" << report.screenHeight
      << ",\"screenshotCaptured\":" << report.screenshotCaptured
      << ",\"screenshotNote\":\"" << jsonEsc(report.screenshotNote) << "\""
      << ",\"screenshots\":[";
  for (size_t i = 0; i < report.screenshotFiles.size(); ++i) {
    if (i) out << ",";
    out << "\"" << jsonEsc(report.screenshotFiles[i]) << "\"";
  }
  out << "],\"platform\":\"X11EmbedWindowID\",\"limitations\":[";
  const auto items = limitations(report);
  for (size_t i = 0; i < items.size(); ++i) {
    if (i) out << ",";
    out << "\"" << jsonEsc(items[i]) << "\"";
  }
  out << "]}\n";
  return out.str();
}

int emit(const Report& report, bool ok, const std::string& code, const std::string& message) {
  Report copy = report;
  if (!ok) ++copy.errors;
  const std::string json = buildJson(copy, ok, code, message);
  const bool written = printReceipt(json);
  return ok && written ? 0 : 2;
}

void writeOutputs(const fs::path& directory, const Report& report, const std::string& json) {
  std::error_code ec;
  if (!fs::create_directory(directory, ec) || ec) {
    throw ProbeError("ERR_OUTPUT_DIR", "Failed to create the new output directory");
  }
  for (size_t i = 0; i < report.screenshotFiles.size() && i < screenshotBytes.size(); ++i) {
    std::ofstream shot(directory / report.screenshotFiles[i], std::ios::binary | std::ios::trunc);
    shot.write(reinterpret_cast<const char*>(screenshotBytes[i].data()),
               static_cast<std::streamsize>(screenshotBytes[i].size()));
    shot.close();
    if (!shot) throw ProbeError("ERR_IO", "Failed to write the parent screenshot");
  }
  std::ofstream receipt(directory / "probe.json", std::ios::binary | std::ios::trunc);
  receipt.write(json.data(), static_cast<std::streamsize>(json.size()));
  receipt.close();
  if (!receipt) throw ProbeError("ERR_IO", "Failed to write probe.json");
}

int probeMain(int argc, char** argv) {
  Report report;
  fs::path outDir;
  bool outputReady = false;
  ReceiptChannel receipt;
  try {
    receipt.redirect();
    if (argc != 3 && argc != 4) {
      throw ProbeError("ERR_ARGS", "Usage: vst3_editor_probe PLUGIN_PATH NEW_OUTPUT_DIRECTORY [CYCLES]");
    }
    if (!argv[1] || !argv[1][0] || !argv[2] || !argv[2][0]) {
      throw ProbeError("ERR_ARGS", "Plugin path and output directory are required");
    }
    report.requestedCycles = (argc == 4) ? parseCycles(argv[3]) : 2;
    gRequestedCycles.store(report.requestedCycles, std::memory_order_relaxed);
    std::error_code ec;
    outDir = fs::path(argv[2]);
    if (fs::exists(outDir, ec) || fs::is_symlink(outDir, ec)) {
      throw ProbeError("ERR_OUTPUT_EXISTS", "Output directory must be new");
    }
    const fs::path plugin = fs::canonical(fs::path(argv[1]), ec);
    if (ec || (!fs::is_regular_file(plugin, ec) && !fs::is_directory(plugin, ec))) {
      throw ProbeError("ERR_PLUGIN_PATH", "Plugin path must be an existing file or bundle directory");
    }
    report.pluginPath = plugin.string();
    outputReady = true;
    Session session;
    struct Shutdown {
      Session& session;
      ~Shutdown() { session.shutdown(); }
    } shutdown{session};
    session.open(report);
    session.runInstances(report.requestedCycles);
    if (report.instancesCompleted != kInstances ||
        report.completedCycles != report.requestedCycles * kInstances) {
      throw ProbeError("ERR_GUI_REOPEN", "Editor cycles did not complete for both instances");
    }
    if (report.resizeSupported && report.resizeStatus == "applied" && !report.resizeMatched) {
      throw ProbeError("ERR_GUI_RESIZE", "Supported resize did not report the applied size");
    }
    session.shutdown();
    if (report.xErrorsTeardown) throw ProbeError("ERR_X11", "X11 teardown failed");
    const std::string json = buildJson(report, true, "", "");
    writeOutputs(outDir, report, json);
    return printReceipt(json) ? 0 : 2;
  } catch (const ProbeError& error) {
    std::cerr << error.code << ": " << error.what() << std::endl;
    if (outputReady) screenshotBytes.clear();
    return emit(report, false, error.code, error.what());
  } catch (const std::exception& error) {
    std::cerr << "ERR_UNEXPECTED: " << error.what() << std::endl;
    return emit(report, false, "ERR_UNEXPECTED", error.what());
  }
}

}  // namespace

#ifndef FRACTAL_VST3_EDITOR_CONTRACT_TEST
int main(int argc, char** argv) { return probeMain(argc, argv); }
#endif
