#if !defined(__linux__)
#error "clap_editor_probe.cpp requires Linux X11"
#endif

#include <clap/clap.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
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
#include <thread>
#include <vector>
#include <dlfcn.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

namespace {
namespace fs = std::filesystem;
using SteadyClock = std::chrono::steady_clock;
static_assert(std::atomic<bool>::is_always_lock_free && std::atomic<uint32_t>::is_always_lock_free &&
              std::atomic<uint64_t>::is_always_lock_free, "lock-free atomics required");

constexpr size_t kMaxTimers = 64, kMaxFds = 64, kMaxOutEvents = 64;
constexpr uint32_t kMinTimerMs = 1, kMaxTimerMs = 600000, kMaxGuiDim = 8192, kMaxShotDim = 4096, kInstancesToRun = 2;
constexpr uint32_t kMaxPluginResizesPerCycle = 16, kMaxXEventsPerTick = 256, kMaxXEventsDrainOnDestroy = 1024, kMaxPumpIterations = 2000;
constexpr uint64_t kMaxShotPixels = 4ULL * 1024ULL * 1024ULL;
constexpr int kOpenCycleMs = 150; constexpr int64_t kBudgetMs = 8500;
constexpr clap_posix_fd_flags_t kValidFdFlags = CLAP_POSIX_FD_READ | CLAP_POSIX_FD_WRITE | CLAP_POSIX_FD_ERROR;

std::atomic<uint32_t> g_x11ErrCount{0}, g_x11LastErr{0}, g_x11LastReq{0};
int x11ErrorHandler(Display*, XErrorEvent* ev) {
  g_x11ErrCount.fetch_add(1, std::memory_order_relaxed);
  if (ev) { g_x11LastErr.store(static_cast<uint32_t>(ev->error_code), std::memory_order_relaxed); g_x11LastReq.store(static_cast<uint32_t>(ev->request_code), std::memory_order_relaxed); }
  return 0;
}

struct ProbeError : std::runtime_error { std::string code; ProbeError(std::string c, const std::string& m) : std::runtime_error(m), code(std::move(c)) {} };

// Plugin/global-destructor diagnostics may occur after main returns. Route
// their stdout to stderr, retaining a separate descriptor for the one receipt.
int receiptFd = STDOUT_FILENO;
struct ReceiptChannel {
  int saved = -1;
  void redirectDiagnostics() {
    std::cout.flush();
    saved = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3);
    if (saved < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
      throw ProbeError("ERR_IO", "Cannot isolate plugin diagnostics from receipt");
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

std::string jsonEsc(const std::string& s) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out; out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { out.push_back('\\'); out.push_back(static_cast<char>(c)); }
    else if (c == '\b') out += "\\b"; else if (c == '\f') out += "\\f";
    else if (c == '\n') out += "\\n"; else if (c == '\r') out += "\\r"; else if (c == '\t') out += "\\t";
    else if (c < 0x20) { out += "\\u00"; out.push_back(kHex[c >> 4]); out.push_back(kHex[c & 0xf]); }
    else out.push_back(static_cast<char>(c));
  }
  return out;
}

int64_t elapsedMs(SteadyClock::time_point t0) { return std::chrono::duration_cast<std::chrono::milliseconds>(SteadyClock::now() - t0).count(); }
void checkBudget(SteadyClock::time_point t0) { if (elapsedMs(t0) >= kBudgetMs) throw ProbeError("ERR_TIMEOUT", "Exceeded bounded duration budget"); }
uint32_t parseCycles(const char* a) {
  const std::string s(a ? a : "");
  if (s == "1") return 1; if (s == "2") return 2; if (s == "3") return 3;
  throw ProbeError("ERR_ARGS", "CYCLES must be an integer in 1..3");
}

struct DsoGuard {
  void* h = nullptr;
  DsoGuard() = default; DsoGuard(const DsoGuard&) = delete; DsoGuard& operator=(const DsoGuard&) = delete;
  ~DsoGuard() noexcept { if (h) dlclose(h); }
  void open(const fs::path& p) { h = dlopen(p.c_str(), RTLD_LOCAL | RTLD_NOW); if (!h) { const char* e = dlerror(); throw ProbeError("ERR_DSO_LOAD", e ? e : "dlopen failed"); } }
  const clap_plugin_entry_t* resolveEntry() const { return reinterpret_cast<const clap_plugin_entry_t*>(dlsym(h, "clap_entry")); }
};
struct EntryGuard {
  const clap_plugin_entry_t* entry = nullptr; bool initialized = false;
  EntryGuard() = default; EntryGuard(const EntryGuard&) = delete; EntryGuard& operator=(const EntryGuard&) = delete;
  void init(const clap_plugin_entry_t* e, const std::string& path) { entry = e; if (!entry->init(path.c_str())) throw ProbeError("ERR_ENTRY_INIT", "clap_entry->init returned false"); initialized = true; }
  ~EntryGuard() noexcept { if (initialized && entry && entry->deinit) entry->deinit(); }
};
struct XDisplayGuard {
  Display* dpy = nullptr; XErrorHandler prev = nullptr;
  XDisplayGuard() = default; XDisplayGuard(const XDisplayGuard&) = delete; XDisplayGuard& operator=(const XDisplayGuard&) = delete;
  void open() {
    static const bool init = (XInitThreads() != 0); (void)init;
    prev = XSetErrorHandler(&x11ErrorHandler); dpy = XOpenDisplay(nullptr);
    if (!dpy) throw ProbeError("ERR_X11_DISPLAY", "XOpenDisplay failed; X11 DISPLAY required");
  }
  ~XDisplayGuard() noexcept { if (dpy) { XCloseDisplay(dpy); dpy = nullptr; } if (prev) { XSetErrorHandler(prev); prev = nullptr; } }
};
struct XParentWindowGuard {
  Display* dpy = nullptr; Window win = 0;
  explicit XParentWindowGuard(Display* d) : dpy(d) {}
  XParentWindowGuard(const XParentWindowGuard&) = delete; XParentWindowGuard& operator=(const XParentWindowGuard&) = delete;
  void create(uint32_t w, uint32_t h) {
    const int scr = DefaultScreen(dpy);
    win = XCreateSimpleWindow(dpy, RootWindow(dpy, scr), 0, 0, w, h, 0, BlackPixel(dpy, scr), BlackPixel(dpy, scr));
    if (win == 0) throw ProbeError("ERR_X11_WINDOW", "XCreateSimpleWindow returned 0");
    XSelectInput(dpy, win, StructureNotifyMask | SubstructureNotifyMask | ExposureMask);
    XStoreName(dpy, win, "fractal_clap_editor_probe"); XSync(dpy, False);
  }
  void destroy() noexcept {
    if (dpy && win != 0) {
      XUnmapWindow(dpy, win); XDestroyWindow(dpy, win); XSync(dpy, False);
      uint32_t drained = 0;
      while (drained < kMaxXEventsDrainOnDestroy && XPending(dpy) > 0) { XEvent ev{}; XNextEvent(dpy, &ev); ++drained; }
      win = 0;
    }
  }
  ~XParentWindowGuard() noexcept { destroy(); }
};
struct XImageGuard {
  XImage* img = nullptr;
  explicit XImageGuard(XImage* p) : img(p) {}
  XImageGuard(const XImageGuard&) = delete; XImageGuard& operator=(const XImageGuard&) = delete;
  ~XImageGuard() noexcept { if (img) XDestroyImage(img); }
};
struct PluginGuard {
  const clap_plugin_t* plugin = nullptr; bool active = false;
  PluginGuard() = default; PluginGuard(const PluginGuard&) = delete; PluginGuard& operator=(const PluginGuard&) = delete;
  void deactivate() noexcept { if (active && plugin && plugin->deactivate) { plugin->deactivate(plugin); active = false; } }
  ~PluginGuard() noexcept { deactivate(); if (plugin && plugin->destroy) { plugin->destroy(plugin); plugin = nullptr; } }
};

struct TimerSlot { bool active = false; clap_id id = CLAP_INVALID_ID; uint32_t periodMs = 0; SteadyClock::time_point nextDue{}; };
struct FdSlot { bool active = false; bool dead = false; int fd = -1; clap_posix_fd_flags_t flags = 0; };
struct TimerStats { uint32_t regReqs = 0, regOk = 0, unregReqs = 0, unregOk = 0, badReqs = 0, badIds = 0, overflows = 0, peakActive = 0, dispatches = 0, missingExtDrops = 0, leakedAfterGui = 0, leakedAfterPlugin = 0; };
struct FdStats { uint32_t regReqs = 0, regOk = 0, modReqs = 0, unregReqs = 0, unregOk = 0, badFlags = 0, badIds = 0, overflows = 0, peakActive = 0, dispatches = 0, invalidPollEvents = 0, missingExtDrops = 0, leakedAfterGui = 0, leakedAfterPlugin = 0; };
struct OutEventCapture {
  struct Entry { uint32_t size = 0, time = 0; uint16_t spaceId = 0, type = 0; };
  std::array<Entry, kMaxOutEvents> items{};
  uint32_t captured = 0, overflow = 0, invalid = 0;
  static bool CLAP_ABI pushFn(const clap_output_events_t* l, const clap_event_header_t* ev) {
    auto* s = static_cast<OutEventCapture*>(l->ctx);
    if (!ev || ev->size < sizeof(clap_event_header_t)) { ++s->invalid; return false; }
    if (s->captured >= kMaxOutEvents) { ++s->overflow; return false; }
    s->items[s->captured++] = {ev->size, ev->time, ev->space_id, ev->type}; return true;
  }
  clap_output_events_t view() { return {this, &pushFn}; }
};
uint32_t CLAP_ABI emptyInSize(const clap_input_events_t*) { return 0; }
const clap_event_header_t* CLAP_ABI emptyInGet(const clap_input_events_t*, uint32_t) { return nullptr; }

struct HostCtx {
  const std::thread::id mainThreadId = std::this_thread::get_id();
  std::atomic<bool> inCreate{false}, allowExt{false}, callbackReq{false}, guiOpenPhase{false}, pluginClosedGui{false}, pluginDestroyedGui{false};
  std::atomic<bool> pendingResizeHints{false}, pendingShow{false}, pendingHide{false}, pendingParamFlush{false};
  std::atomic<uint64_t> pendingResizeWH{0};
  std::atomic<uint32_t> acceptedResizesThisCycle{0};
  std::atomic<uint32_t> pendingRestart{0}, pendingProcess{0}, callbackReqCount{0}, unsupportedExtQueries{0}, createViolations{0}, threadViolations{0};
  std::atomic<uint32_t> guiHintsChanged{0}, guiResizeReqs{0}, guiResizeApplied{0}, guiResizeRejected{0}, guiResizeOverflow{0}, guiReqShow{0}, guiReqHide{0}, guiClosedNotes{0};
  std::atomic<uint32_t> paramRescanCount{0}, paramRescanMask{0}, paramClearCount{0}, paramClearMask{0}, paramFlushReqs{0};
  std::array<TimerSlot, kMaxTimers> timers{}; clap_id nextTimerId = 1; TimerStats tStat{};
  std::array<FdSlot, kMaxFds> fds{}; FdStats fStat{};

  clap_host_thread_check_t threadCheck{&isMain, &isAudio};
  clap_host_timer_support_t timerSupport{&regTimer, &unregTimer};
  clap_host_posix_fd_support_t posixFdSupport{&regFd, &modFd, &unregFd};
  clap_host_gui_t hostGui{&onResizeHints, &onReqResize, &onReqShow, &onReqHide, &onClosed};
  clap_host_params_t hostParams{&onParamsRescan, &onParamsClear, &onParamsReqFlush};
  clap_host_t host{CLAP_VERSION, this, "fractal_clap_editor_probe", "Fractal DAW", "", "0.1.0", &getExt, &reqRestart, &reqProcess, &reqCallback};

  static HostCtx* ctx(const clap_host_t* h) { return h ? static_cast<HostCtx*>(h->host_data) : nullptr; }
  static bool CLAP_ABI isMain(const clap_host_t* h) { auto* c = ctx(h); return c && std::this_thread::get_id() == c->mainThreadId; }
  static bool CLAP_ABI isAudio(const clap_host_t*) { return false; }
  static bool checkCreate(HostCtx* c) { if (!c->inCreate.load(std::memory_order_acquire)) return false; c->createViolations.fetch_add(1, std::memory_order_relaxed); return true; }
  static bool requireMain(HostCtx* c) { if (std::this_thread::get_id() == c->mainThreadId) return true; c->threadViolations.fetch_add(1, std::memory_order_relaxed); return false; }
  uint32_t activeTimers() const { uint32_t n = 0; for (const auto& s : timers) if (s.active) ++n; return n; }
  uint32_t activeFds() const { uint32_t n = 0; for (const auto& s : fds) if (s.active) ++n; return n; }
  clap_id allocTimerId() {
    for (uint32_t t = 0; t < 256; ++t) {
      clap_id cand = nextTimerId++; if (cand == 0 || cand == CLAP_INVALID_ID) { nextTimerId = 1; continue; }
      bool used = false; for (const auto& s : timers) if (s.active && s.id == cand) { used = true; break; }
      if (!used) return cand;
    }
    return CLAP_INVALID_ID;
  }

  static const void* CLAP_ABI getExt(const clap_host_t* h, const char* id) {
    auto* c = ctx(h); if (!c) return nullptr;
    if (!c->allowExt.load(std::memory_order_acquire)) { c->createViolations.fetch_add(1, std::memory_order_relaxed); return nullptr; }
    if (!id) { c->unsupportedExtQueries.fetch_add(1, std::memory_order_relaxed); return nullptr; }
    if (std::strcmp(id, CLAP_EXT_THREAD_CHECK) == 0) return &c->threadCheck;
    if (std::strcmp(id, CLAP_EXT_TIMER_SUPPORT) == 0) return &c->timerSupport;
    if (std::strcmp(id, CLAP_EXT_POSIX_FD_SUPPORT) == 0) return &c->posixFdSupport;
    if (std::strcmp(id, CLAP_EXT_GUI) == 0) return &c->hostGui;
    if (std::strcmp(id, CLAP_EXT_PARAMS) == 0) return &c->hostParams;
    c->unsupportedExtQueries.fetch_add(1, std::memory_order_relaxed); return nullptr;
  }
  static void CLAP_ABI reqRestart(const clap_host_t* h) { if (auto* c = ctx(h)) { checkCreate(c); c->pendingRestart.fetch_add(1, std::memory_order_relaxed); } }
  static void CLAP_ABI reqProcess(const clap_host_t* h) { if (auto* c = ctx(h)) { checkCreate(c); c->pendingProcess.fetch_add(1, std::memory_order_relaxed); } }
  static void CLAP_ABI reqCallback(const clap_host_t* h) { if (auto* c = ctx(h); c && !checkCreate(c)) { c->callbackReqCount.fetch_add(1, std::memory_order_relaxed); c->callbackReq.store(true, std::memory_order_release); } }

  static bool CLAP_ABI regTimer(const clap_host_t* h, uint32_t periodMs, clap_id* timerId) {
    auto* c = ctx(h); if (!c) return false;
    if (timerId) *timerId = CLAP_INVALID_ID;
    if (checkCreate(c) || !requireMain(c)) return false;
    ++c->tStat.regReqs;
    if (!timerId || periodMs < kMinTimerMs || periodMs > kMaxTimerMs) { ++c->tStat.badReqs; return false; }
    for (auto& s : c->timers) if (!s.active) {
      const clap_id id = c->allocTimerId(); if (id == CLAP_INVALID_ID) { ++c->tStat.overflows; return false; }
      s = {true, id, periodMs, SteadyClock::now() + std::chrono::milliseconds(periodMs)};
      *timerId = id; ++c->tStat.regOk; c->tStat.peakActive = std::max(c->tStat.peakActive, c->activeTimers()); return true;
    }
    ++c->tStat.overflows; return false;
  }
  static bool CLAP_ABI unregTimer(const clap_host_t* h, clap_id timerId) {
    auto* c = ctx(h); if (!c || checkCreate(c) || !requireMain(c)) return false;
    ++c->tStat.unregReqs;
    if (timerId == CLAP_INVALID_ID) { ++c->tStat.badIds; return false; }
    for (auto& s : c->timers) if (s.active && s.id == timerId) { s.active = false; s.id = CLAP_INVALID_ID; ++c->tStat.unregOk; return true; }
    ++c->tStat.badIds; return false;
  }
  static bool CLAP_ABI regFd(const clap_host_t* h, int fd, clap_posix_fd_flags_t flags) {
    auto* c = ctx(h); if (!c || checkCreate(c) || !requireMain(c)) return false;
    ++c->fStat.regReqs;
    if (flags == 0 || (flags & ~kValidFdFlags) != 0) { ++c->fStat.badFlags; return false; }
    if (fd < 0 || fcntl(fd, F_GETFD) == -1) { ++c->fStat.badIds; return false; }
    for (const auto& s : c->fds) if (s.active && s.fd == fd) { ++c->fStat.badIds; return false; }
    for (auto& s : c->fds) if (!s.active) { s = {true, false, fd, flags}; ++c->fStat.regOk; c->fStat.peakActive = std::max(c->fStat.peakActive, c->activeFds()); return true; }
    ++c->fStat.overflows; return false;
  }
  static bool CLAP_ABI modFd(const clap_host_t* h, int fd, clap_posix_fd_flags_t flags) {
    auto* c = ctx(h); if (!c || checkCreate(c) || !requireMain(c)) return false;
    ++c->fStat.modReqs;
    if (flags == 0 || (flags & ~kValidFdFlags) != 0) { ++c->fStat.badFlags; return false; }
    if (fd < 0 || fcntl(fd, F_GETFD) == -1) { ++c->fStat.badIds; return false; }
    for (auto& s : c->fds) if (s.active && s.fd == fd) { s.flags = flags; s.dead = false; return true; }
    ++c->fStat.badIds; return false;
  }
  static bool CLAP_ABI unregFd(const clap_host_t* h, int fd) {
    auto* c = ctx(h); if (!c || checkCreate(c) || !requireMain(c)) return false;
    ++c->fStat.unregReqs;
    if (fd < 0) { ++c->fStat.badIds; return false; }
    for (auto& s : c->fds) if (s.active && s.fd == fd) { s = {}; ++c->fStat.unregOk; return true; }
    ++c->fStat.badIds; return false;
  }

  static void CLAP_ABI onResizeHints(const clap_host_t* h) { if (auto* c = ctx(h); c && !checkCreate(c)) { c->guiHintsChanged.fetch_add(1, std::memory_order_relaxed); c->pendingResizeHints.store(true, std::memory_order_release); } }
  static bool CLAP_ABI onReqResize(const clap_host_t* h, uint32_t w, uint32_t hgt) {
    auto* c = ctx(h); if (!c || checkCreate(c)) return false;
    c->guiResizeReqs.fetch_add(1, std::memory_order_relaxed);
    if (!c->guiOpenPhase.load(std::memory_order_acquire) || w == 0 || hgt == 0 || w > kMaxGuiDim || hgt > kMaxGuiDim) { c->guiResizeRejected.fetch_add(1, std::memory_order_relaxed); return false; }
    // Never acknowledge a request that the bounded main-thread queue will drop.
    if (c->acceptedResizesThisCycle.fetch_add(1, std::memory_order_relaxed) >= kMaxPluginResizesPerCycle) {
      c->guiResizeRejected.fetch_add(1, std::memory_order_relaxed);
      return false;
    }
    const uint64_t packed = (static_cast<uint64_t>(w) << 32) | static_cast<uint64_t>(hgt);
    uint64_t empty = 0;
    if (!c->pendingResizeWH.compare_exchange_strong(empty, packed, std::memory_order_acq_rel)) {
      c->guiResizeRejected.fetch_add(1, std::memory_order_relaxed);
      return false;
    }
    return true;
  }
  static bool CLAP_ABI onReqShow(const clap_host_t* h) {
    auto* c = ctx(h); if (!c || checkCreate(c)) return false;
    c->guiReqShow.fetch_add(1, std::memory_order_relaxed);
    if (!c->guiOpenPhase.load(std::memory_order_acquire)) return false;
    c->pendingShow.store(true, std::memory_order_release); return true;
  }
  static bool CLAP_ABI onReqHide(const clap_host_t* h) {
    auto* c = ctx(h); if (!c || checkCreate(c)) return false;
    c->guiReqHide.fetch_add(1, std::memory_order_relaxed);
    if (!c->guiOpenPhase.load(std::memory_order_acquire)) return false;
    c->pendingHide.store(true, std::memory_order_release); return true;
  }
  static void CLAP_ABI onClosed(const clap_host_t* h, bool wasDestroyed) {
    if (auto* c = ctx(h); c && !checkCreate(c)) {
      c->guiClosedNotes.fetch_add(1, std::memory_order_relaxed);
      if (c->guiOpenPhase.load(std::memory_order_acquire)) c->pluginClosedGui.store(true, std::memory_order_release);
      if (wasDestroyed) c->pluginDestroyedGui.store(true, std::memory_order_release);
    }
  }
  static void CLAP_ABI onParamsRescan(const clap_host_t* h, clap_param_rescan_flags flags) {
    if (auto* c = ctx(h); c && !checkCreate(c)) { requireMain(c); c->paramRescanCount.fetch_add(1, std::memory_order_relaxed); c->paramRescanMask.fetch_or(flags, std::memory_order_relaxed); }
  }
  static void CLAP_ABI onParamsClear(const clap_host_t* h, clap_id, clap_param_clear_flags flags) {
    if (auto* c = ctx(h); c && !checkCreate(c)) { requireMain(c); c->paramClearCount.fetch_add(1, std::memory_order_relaxed); c->paramClearMask.fetch_or(flags, std::memory_order_relaxed); }
  }
  static void CLAP_ABI onParamsReqFlush(const clap_host_t* h) {
    if (auto* c = ctx(h); c && !checkCreate(c)) { c->paramFlushReqs.fetch_add(1, std::memory_order_relaxed); c->pendingParamFlush.store(true, std::memory_order_release); }
  }
};

struct EditorGuard {
  const clap_plugin_t* plug = nullptr; const clap_plugin_gui_t* gui = nullptr; HostCtx* hostCtx = nullptr;
  bool created = false, shown = false;
  EditorGuard(const clap_plugin_t* p, const clap_plugin_gui_t* g, HostCtx* h) : plug(p), gui(g), hostCtx(h) {}
  EditorGuard(const EditorGuard&) = delete; EditorGuard& operator=(const EditorGuard&) = delete;
  void closeAndDestroy(bool throwOnHideErr) {
    if (hostCtx) hostCtx->guiOpenPhase.store(false, std::memory_order_release);
    const bool plugGone = hostCtx && hostCtx->pluginDestroyedGui.load(std::memory_order_acquire);
    bool hideFailed = false;
    if (shown && !plugGone && gui && gui->hide && !gui->hide(plug)) hideFailed = true;
    shown = false;
    // Per clap/ext/gui.h, gui->destroy() must still be called when closed(was_destroyed=true) occurred.
    if (created && gui && gui->destroy) gui->destroy(plug);
    created = false;
    if (hideFailed && throwOnHideErr) throw ProbeError("ERR_GUI_HIDE", "gui->hide returned false");
  }
  ~EditorGuard() noexcept { closeAndDestroy(false); }
};

struct CycleReport {
  uint32_t cycleIndex = 0, initialW = 0, initialH = 0, finalW = 0, finalH = 0; uint64_t parentWindowId = 0;
  bool canResize = false, adjustSizeCalled = false, adjustSizeOk = false, setSizeCalled = false, setSizeOk = false;
  std::string resizeStatus = "unsupported"; int64_t openDurationMs = 0;
  uint32_t xEventsPumped = 0, xChildAttachEvents = 0, xExposeEvents = 0, childWindowCount = 0, activeTimersAfterDestroy = 0, activeFdsAfterDestroy = 0;
};
struct InstanceReport {
  uint32_t instanceIndex = 0, cyclesCompleted = 0, mainCallbacks = 0, pendingRestart = 0, pendingProcess = 0, callbackReqCount = 0, unsupportedExtQueries = 0, createViolations = 0, threadViolations = 0;
  TimerStats tStat{}; FdStats fStat{};
  uint32_t guiHintsChanged = 0, guiResizeReqs = 0, guiResizeApplied = 0, guiResizeRejected = 0, guiResizeOverflow = 0, guiReqShow = 0, guiReqHide = 0, guiClosedNotes = 0;
  bool paramsExtPresent = false;
  uint32_t paramCount = 0, paramRescanCount = 0, paramRescanMask = 0, paramClearCount = 0, paramClearMask = 0, paramFlushReqs = 0, paramFlushFromReqs = 0, paramFlushExecs = 0, paramFlushOutCaptured = 0, paramFlushOutOverflow = 0, paramFlushOutInvalid = 0;
  std::vector<CycleReport> cycles;
};
struct ScreenshotData { bool captured = false; std::string file, reason = "not_attempted", ppmBytes; uint32_t width = 0, height = 0; uint64_t nonZeroPixels = 0; };
struct Report {
  std::string pluginPath, pluginId, pluginName, pluginVersion, clapVersion, pluginClass, guiPreferredApi, resizeStatus = "not_tested";
  bool isInstrument = false, isAudioEffect = false, guiExtPresent = false, embeddedX11Supported = false, guiPreferredFloating = false;
  bool guiExercised = false, resizeSupported = false;
  uint32_t factoryPluginCount = 0, requestedCycles = 2, completedCycles = 0, instancesCompleted = 0;
  uint32_t pendingRestart = 0, pendingProcess = 0, timerOverflows = 0, fdOverflows = 0, paramFlushOutOverflow = 0, guiResizeOverflow = 0;
  uint32_t leakedTimersAfterGui = 0, leakedTimersAfterPlugin = 0, leakedFdsAfterGui = 0, leakedFdsAfterPlugin = 0;
  int64_t totalElapsedMs = 0;
  ScreenshotData screenshot{}; std::vector<InstanceReport> instances;
};

uint8_t extractChannel(unsigned long px, unsigned long mask) {
  if (mask == 0) return 0;
  const unsigned int shift = static_cast<unsigned int>(std::countr_zero(mask));
  const unsigned long maxVal = mask >> shift, val = (px & mask) >> shift;
  return (maxVal == 0) ? 0 : static_cast<uint8_t>((val * 255UL + maxVal / 2) / maxVal);
}

void captureOwnWindowPpm(Display* dpy, Window parentWin, ScreenshotData& out) {
  XSync(dpy, False); XWindowAttributes attrs{};
  if (!XGetWindowAttributes(dpy, parentWin, &attrs) || attrs.map_state != IsViewable || attrs.width <= 0 || attrs.height <= 0) { out.reason = "window_not_viewable"; return; }
  const int scr = DefaultScreen(dpy); int rx = 0, ry = 0; Window childRet = 0;
  if (!XTranslateCoordinates(dpy, parentWin, RootWindow(dpy, scr), 0, 0, &rx, &ry, &childRet) || rx < 0 || ry < 0) { out.reason = "window_offscreen"; return; }
  const uint32_t w = static_cast<uint32_t>(std::min<int>(std::min(attrs.width, std::max(0, DisplayWidth(dpy, scr) - rx)), static_cast<int>(kMaxShotDim)));
  const uint32_t h = static_cast<uint32_t>(std::min<int>(std::min(attrs.height, std::max(0, DisplayHeight(dpy, scr) - ry)), static_cast<int>(kMaxShotDim)));
  if (w == 0 || h == 0 || static_cast<uint64_t>(w) * static_cast<uint64_t>(h) > kMaxShotPixels) { out.reason = "bounds_unavailable"; return; }
  const uint32_t errBefore = g_x11ErrCount.load(std::memory_order_relaxed);
  XImageGuard imgGuard(XGetImage(dpy, parentWin, 0, 0, w, h, AllPlanes, ZPixmap)); XSync(dpy, False);
  if (!imgGuard.img || g_x11ErrCount.load(std::memory_order_relaxed) != errBefore) { out.reason = "xgetimage_unavailable"; return; }
  unsigned long rM = imgGuard.img->red_mask, gM = imgGuard.img->green_mask, bM = imgGuard.img->blue_mask;
  if ((rM | gM | bM) == 0 && attrs.visual) { rM = attrs.visual->red_mask; gM = attrs.visual->green_mask; bM = attrs.visual->blue_mask; }
  if ((rM | gM | bM) == 0) { out.reason = "unsupported_visual"; return; }
  std::ostringstream hdr; hdr.imbue(std::locale::classic()); hdr << "P6\n" << w << " " << h << "\n255\n";
  const std::string header = hdr.str();
  out.ppmBytes.clear(); out.ppmBytes.reserve(header.size() + static_cast<size_t>(w) * static_cast<size_t>(h) * 3); out.ppmBytes += header;
  uint64_t nonZero = 0;
  for (uint32_t y = 0; y < h; ++y)
    for (uint32_t x = 0; x < w; ++x) {
      const unsigned long px = XGetPixel(imgGuard.img, static_cast<int>(x), static_cast<int>(y));
      const uint8_t r = extractChannel(px, rM), g = extractChannel(px, gM), b = extractChannel(px, bM);
      if (r || g || b) ++nonZero;
      out.ppmBytes.push_back(static_cast<char>(r)); out.ppmBytes.push_back(static_cast<char>(g)); out.ppmBytes.push_back(static_cast<char>(b));
    }
  out.captured = true; out.file = "editor-instance0-cycle0.ppm"; out.width = w; out.height = h; out.nonZeroPixels = nonZero; out.reason = "ok";
}

void execInactiveParamFlush(const clap_plugin_t* plug, const clap_plugin_params_t* paramsExt, InstanceReport& ir, bool fromReq) {
  if (!paramsExt || !paramsExt->flush) return;
  clap_input_events_t inEv{nullptr, &emptyInSize, &emptyInGet}; OutEventCapture cap{}; clap_output_events_t outEv = cap.view();
  paramsExt->flush(plug, &inEv, &outEv);
  ++ir.paramFlushExecs; if (fromReq) ++ir.paramFlushFromReqs;
  ir.paramFlushOutCaptured += cap.captured; ir.paramFlushOutOverflow += cap.overflow; ir.paramFlushOutInvalid += cap.invalid;
}

void serviceQueues(const clap_plugin_t* plug, const clap_plugin_gui_t* guiExt, const clap_plugin_params_t* paramsExt,
                   Display* dpy, Window parentWin, EditorGuard* editor, HostCtx& hc, InstanceReport& ir,
                   uint32_t& curW, uint32_t& curH, uint32_t& appliedResizes) {
  if (hc.callbackReq.exchange(false, std::memory_order_acq_rel)) { plug->on_main_thread(plug); ++ir.mainCallbacks; }
  if (hc.pendingParamFlush.exchange(false, std::memory_order_acq_rel)) execInactiveParamFlush(plug, paramsExt, ir, true);
  if (editor && editor->created && !hc.pluginDestroyedGui.load(std::memory_order_acquire)) {
    if (hc.pendingResizeHints.exchange(false, std::memory_order_acq_rel) && guiExt->get_resize_hints) { clap_gui_resize_hints_t h{}; guiExt->get_resize_hints(plug, &h); }
    const uint64_t wh = hc.pendingResizeWH.exchange(0, std::memory_order_acq_rel);
    if (wh != 0) {
      if (parentWin == 0 || appliedResizes >= kMaxPluginResizesPerCycle) {
        hc.guiResizeOverflow.fetch_add(1, std::memory_order_relaxed);
      } else {
        const uint32_t rw = static_cast<uint32_t>(wh >> 32), rh = static_cast<uint32_t>(wh & 0xffffffffu);
        if (rw > 0 && rh > 0 && rw <= kMaxGuiDim && rh <= kMaxGuiDim && (rw != curW || rh != curH)) {
          // Per clap/ext/gui.h, once request_resize() returns true, the host resizes the parent without calling set_size().
          XResizeWindow(dpy, parentWin, rw, rh); XSync(dpy, False);
          uint32_t w2 = rw, h2 = rh;
          if (guiExt->get_size(plug, &w2, &h2) && w2 > 0 && h2 > 0 && w2 <= kMaxGuiDim && h2 <= kMaxGuiDim) { curW = w2; curH = h2; }
          else { curW = rw; curH = rh; }
          hc.guiResizeApplied.fetch_add(1, std::memory_order_relaxed); ++appliedResizes;
        }
      }
    }
    if (hc.pendingShow.exchange(false, std::memory_order_acq_rel) && !editor->shown) {
      if (!guiExt->show(plug)) throw ProbeError("ERR_GUI_SHOW", "Deferred show failed");
      editor->shown = true;
    }
    if (hc.pendingHide.exchange(false, std::memory_order_acq_rel) && editor->shown) {
      if (!guiExt->hide(plug)) throw ProbeError("ERR_GUI_HIDE", "Deferred hide failed");
      editor->shown = false;
    }
  }
}

void pumpOpenCycle(const clap_plugin_t* plug, const clap_plugin_gui_t* guiExt, const clap_plugin_timer_support_t* timerExt,
                   const clap_plugin_posix_fd_support_t* fdExt, const clap_plugin_params_t* paramsExt, Display* dpy, Window parentWin,
                   EditorGuard& editor, HostCtx& hc, InstanceReport& ir, CycleReport& cr, uint32_t& curW, uint32_t& curH, SteadyClock::time_point procStart) {
  const auto cycleStart = SteadyClock::now(), cycleEnd = cycleStart + std::chrono::milliseconds(kOpenCycleMs);
  uint32_t appliedResizes = 0, pumpTicks = 0;
  while (pumpTicks < kMaxPumpIterations) {
    ++pumpTicks;
    checkBudget(procStart);
    uint32_t xTick = 0;
    while (xTick < kMaxXEventsPerTick && XPending(dpy) > 0) {
      XEvent ev{}; XNextEvent(dpy, &ev); ++cr.xEventsPumped; ++xTick;
      if (ev.type == CreateNotify || ev.type == ReparentNotify) ++cr.xChildAttachEvents;
      else if (ev.type == Expose) ++cr.xExposeEvents;
    }
    serviceQueues(plug, guiExt, paramsExt, dpy, parentWin, &editor, hc, ir, curW, curH, appliedResizes);
    if (hc.pluginClosedGui.load(std::memory_order_acquire) || hc.pluginDestroyedGui.load(std::memory_order_acquire)) break;
    const auto now = SteadyClock::now();
    std::array<clap_id, kMaxTimers> due{}; size_t dueN = 0; int nextTimerMs = 10;
    for (const auto& s : hc.timers) {
      if (!s.active) continue;
      if (s.nextDue <= now) due[dueN++] = s.id;
      else nextTimerMs = std::min<int>(nextTimerMs, static_cast<int>(std::max<int64_t>(1, std::chrono::duration_cast<std::chrono::milliseconds>(s.nextDue - now).count())));
    }
    for (size_t i = 0; i < dueN; ++i) {
      bool alive = false;
      for (auto& s : hc.timers) if (s.active && s.id == due[i]) { s.nextDue = SteadyClock::now() + std::chrono::milliseconds(s.periodMs); alive = true; break; }
      if (!alive) continue;
      if (timerExt && timerExt->on_timer) { timerExt->on_timer(plug, due[i]); ++hc.tStat.dispatches; } else ++hc.tStat.missingExtDrops;
    }
    if (hc.pluginClosedGui.load(std::memory_order_acquire) || hc.pluginDestroyedGui.load(std::memory_order_acquire)) break;
    const auto afterT = SteadyClock::now();
    if (afterT >= cycleEnd) break;
    const int remMs = static_cast<int>(std::chrono::duration_cast<std::chrono::milliseconds>(cycleEnd - afterT).count());
    std::array<pollfd, kMaxFds + 1> pfds{}; std::array<int, kMaxFds + 1> fdMap{}; nfds_t nfds = 0;
    const int xFd = ConnectionNumber(dpy);
    if (xFd >= 0) pfds[nfds++] = {xFd, POLLIN, 0};
    const nfds_t firstPlugFd = nfds;
    for (const auto& s : hc.fds) if (s.active && !s.dead) {
      short m = 0; if (s.flags & CLAP_POSIX_FD_READ) m |= POLLIN; if (s.flags & CLAP_POSIX_FD_WRITE) m |= POLLOUT;
      fdMap[nfds] = s.fd; pfds[nfds++] = {s.fd, m, 0};
    }
    const int pr = poll(pfds.data(), nfds, std::clamp(std::min(remMs, nextTimerMs), 0, 10));
    if (pr < 0 && errno != EINTR) throw ProbeError("ERR_POLL", "poll() failed in main editor loop");
    if (pr > 0) for (nfds_t i = firstPlugFd; i < nfds; ++i) {
      const short re = pfds[i].revents; if (re == 0) continue;
      const int fd = fdMap[i]; clap_posix_fd_flags_t sf = 0; bool alive = false;
      for (auto& s : hc.fds) if (s.active && s.fd == fd) { sf = s.flags; alive = true; if (re & POLLNVAL) { s.dead = true; ++hc.fStat.invalidPollEvents; } break; }
      if (!alive) continue;
      clap_posix_fd_flags_t ready = 0;
      if ((re & POLLIN) && (sf & CLAP_POSIX_FD_READ)) ready |= CLAP_POSIX_FD_READ;
      if ((re & POLLOUT) && (sf & CLAP_POSIX_FD_WRITE)) ready |= CLAP_POSIX_FD_WRITE;
      if (re & (POLLERR | POLLHUP | POLLNVAL)) ready |= CLAP_POSIX_FD_ERROR;
      if (ready == 0) continue;
      if (fdExt && fdExt->on_fd) { fdExt->on_fd(plug, fd, ready); ++hc.fStat.dispatches; } else ++hc.fStat.missingExtDrops;
    }
    serviceQueues(plug, guiExt, paramsExt, dpy, parentWin, &editor, hc, ir, curW, curH, appliedResizes);
    if (hc.pluginClosedGui.load(std::memory_order_acquire) || hc.pluginDestroyedGui.load(std::memory_order_acquire)) break;
  }
  cr.openDurationMs = elapsedMs(cycleStart);
}

void copyHostStats(const HostCtx& h, InstanceReport& r) {
  auto ld = [](const std::atomic<uint32_t>& a) { return a.load(std::memory_order_relaxed); };
  r.pendingRestart = ld(h.pendingRestart); r.pendingProcess = ld(h.pendingProcess); r.callbackReqCount = ld(h.callbackReqCount);
  r.unsupportedExtQueries = ld(h.unsupportedExtQueries); r.createViolations = ld(h.createViolations); r.threadViolations = ld(h.threadViolations);
  r.tStat = h.tStat; r.fStat = h.fStat;
  r.guiHintsChanged = ld(h.guiHintsChanged); r.guiResizeReqs = ld(h.guiResizeReqs); r.guiResizeApplied = ld(h.guiResizeApplied);
  r.guiResizeRejected = ld(h.guiResizeRejected); r.guiResizeOverflow = ld(h.guiResizeOverflow);
  r.guiReqShow = ld(h.guiReqShow); r.guiReqHide = ld(h.guiReqHide); r.guiClosedNotes = ld(h.guiClosedNotes);
  r.paramRescanCount = ld(h.paramRescanCount); r.paramRescanMask = ld(h.paramRescanMask);
  r.paramClearCount = ld(h.paramClearCount); r.paramClearMask = ld(h.paramClearMask); r.paramFlushReqs = ld(h.paramFlushReqs);
}

std::string buildSuccessJson(const Report& r) {
  std::ostringstream o; o.imbue(std::locale::classic());
  o << std::boolalpha << "{\"format\":\"clap\",\"ok\":true,\"probe\":\"clap_editor_lifecycle\",\"platform\":\"linux-x11\""
    << ",\"pluginPath\":\"" << jsonEsc(r.pluginPath) << "\",\"pluginId\":\"" << jsonEsc(r.pluginId)
    << "\",\"pluginName\":\"" << jsonEsc(r.pluginName) << "\",\"pluginVersion\":\"" << jsonEsc(r.pluginVersion)
    << "\",\"clapVersion\":\"" << jsonEsc(r.clapVersion) << "\",\"pluginClass\":\"" << jsonEsc(r.pluginClass)
    << "\",\"isInstrument\":" << r.isInstrument << ",\"isAudioEffect\":" << r.isAudioEffect
    << ",\"factoryPluginCount\":" << r.factoryPluginCount
    << ",\"requestedCycles\":" << r.requestedCycles << ",\"completedCycles\":" << r.completedCycles
    << ",\"instancesCompleted\":" << r.instancesCompleted << ",\"openCycleMs\":" << kOpenCycleMs << ",\"elapsedMs\":" << r.totalElapsedMs
    << ",\"guiExercised\":" << r.guiExercised << ",\"audioProcessed\":false,\"pluginActivated\":false,\"liveIntegratedHosting\":false,\"paramAutomationVerified\":false,\"productionQualified\":false"
    << ",\"resizeSupported\":" << r.resizeSupported << ",\"resizeStatus\":\"" << jsonEsc(r.resizeStatus) << "\",\"errors\":[]"
    << ",\"pending\":{\"restart\":" << r.pendingRestart << ",\"process\":" << r.pendingProcess << "}"
    << ",\"overflows\":{\"timers\":" << r.timerOverflows << ",\"posixFds\":" << r.fdOverflows
    << ",\"paramFlushOutEvents\":" << r.paramFlushOutOverflow << ",\"guiResizeRequests\":" << r.guiResizeOverflow << "}"
    << ",\"leaks\":{\"timersAfterGuiDestroy\":" << r.leakedTimersAfterGui << ",\"timersAfterPluginDestroy\":" << r.leakedTimersAfterPlugin
    << ",\"posixFdsAfterGuiDestroy\":" << r.leakedFdsAfterGui << ",\"posixFdsAfterPluginDestroy\":" << r.leakedFdsAfterPlugin << "}"
    << ",\"advertisedHostExtensions\":[\"clap.thread-check\",\"clap.timer-support\",\"clap.posix-fd-support\",\"clap.gui\",\"clap.params\"]"
    << ",\"gui\":{\"extensionPresent\":" << r.guiExtPresent << ",\"embeddedX11Supported\":" << r.embeddedX11Supported
    << ",\"preferredApi\":\"" << jsonEsc(r.guiPreferredApi) << "\",\"preferredFloating\":" << r.guiPreferredFloating << "}"
    << ",\"screenshot\":{\"captured\":" << r.screenshot.captured << ",\"file\":\"" << jsonEsc(r.screenshot.file)
    << "\",\"format\":\"ppm-p6\",\"width\":" << r.screenshot.width << ",\"height\":" << r.screenshot.height
    << ",\"bytes\":" << r.screenshot.ppmBytes.size() << ",\"nonZeroPixels\":" << r.screenshot.nonZeroPixels
    << ",\"reason\":\"" << jsonEsc(r.screenshot.reason) << "\"}"
    << ",\"x11Errors\":{\"count\":" << g_x11ErrCount.load(std::memory_order_relaxed)
    << ",\"lastErrorCode\":" << g_x11LastErr.load(std::memory_order_relaxed)
    << ",\"lastRequestCode\":" << g_x11LastReq.load(std::memory_order_relaxed) << "},\"instances\":[";
  for (size_t i = 0; i < r.instances.size(); ++i) {
    const auto& in = r.instances[i]; if (i > 0) o << ",";
    o << "{\"instanceIndex\":" << in.instanceIndex << ",\"cyclesCompleted\":" << in.cyclesCompleted << ",\"mainCallbacks\":" << in.mainCallbacks
      << ",\"host\":{\"pendingRestartCount\":" << in.pendingRestart << ",\"pendingProcessCount\":" << in.pendingProcess
      << ",\"callbackRequestCount\":" << in.callbackReqCount << ",\"unsupportedHostExtQueries\":" << in.unsupportedExtQueries
      << ",\"createCallbackViolations\":" << in.createViolations << ",\"threadViolations\":" << in.threadViolations
      << ",\"timers\":{\"capacity\":" << kMaxTimers << ",\"registerRequests\":" << in.tStat.regReqs << ",\"registered\":" << in.tStat.regOk
      << ",\"unregisterRequests\":" << in.tStat.unregReqs << ",\"unregistered\":" << in.tStat.unregOk << ",\"badRequests\":" << in.tStat.badReqs
      << ",\"badIds\":" << in.tStat.badIds << ",\"overflows\":" << in.tStat.overflows << ",\"peakActive\":" << in.tStat.peakActive
      << ",\"dispatches\":" << in.tStat.dispatches << ",\"leakedAfterGuiDestroy\":" << in.tStat.leakedAfterGui
      << ",\"leakedAfterPluginDestroy\":" << in.tStat.leakedAfterPlugin << ",\"missingPluginExtDrops\":" << in.tStat.missingExtDrops << "}"
      << ",\"posixFds\":{\"capacity\":" << kMaxFds << ",\"registerRequests\":" << in.fStat.regReqs << ",\"registered\":" << in.fStat.regOk
      << ",\"modifyRequests\":" << in.fStat.modReqs << ",\"unregisterRequests\":" << in.fStat.unregReqs << ",\"unregistered\":" << in.fStat.unregOk
      << ",\"badFlags\":" << in.fStat.badFlags << ",\"badIds\":" << in.fStat.badIds << ",\"overflows\":" << in.fStat.overflows
      << ",\"peakActive\":" << in.fStat.peakActive << ",\"dispatches\":" << in.fStat.dispatches << ",\"invalidPollEvents\":" << in.fStat.invalidPollEvents
      << ",\"leakedAfterGuiDestroy\":" << in.fStat.leakedAfterGui << ",\"leakedAfterPluginDestroy\":" << in.fStat.leakedAfterPlugin
      << ",\"missingPluginExtDrops\":" << in.fStat.missingExtDrops << "}"
      << ",\"gui\":{\"resizeHintsChanged\":" << in.guiHintsChanged << ",\"resizeRequests\":" << in.guiResizeReqs
      << ",\"resizeRequestsApplied\":" << in.guiResizeApplied << ",\"resizeRequestsRejected\":" << in.guiResizeRejected
      << ",\"resizeRequestsOverflow\":" << in.guiResizeOverflow
      << ",\"requestShow\":" << in.guiReqShow << ",\"requestHide\":" << in.guiReqHide << ",\"closedNotifications\":" << in.guiClosedNotes << "}"
      << ",\"params\":{\"extensionPresent\":" << in.paramsExtPresent << ",\"paramCount\":" << in.paramCount
      << ",\"rescanCount\":" << in.paramRescanCount << ",\"rescanFlagsMask\":" << in.paramRescanMask
      << ",\"clearCount\":" << in.paramClearCount << ",\"clearFlagsMask\":" << in.paramClearMask
      << ",\"flushRequestCount\":" << in.paramFlushReqs << ",\"flushFromRequests\":" << in.paramFlushFromReqs
      << ",\"flushExecutions\":" << in.paramFlushExecs << ",\"flushOutputEventsCaptured\":" << in.paramFlushOutCaptured
      << ",\"flushOutputEventsOverflow\":" << in.paramFlushOutOverflow << ",\"flushOutputEventsInvalid\":" << in.paramFlushOutInvalid << "}},\"cycles\":[";
    for (size_t j = 0; j < in.cycles.size(); ++j) {
      const auto& c = in.cycles[j]; if (j > 0) o << ",";
      o << "{\"cycleIndex\":" << c.cycleIndex << ",\"parentWindowId\":" << c.parentWindowId
        << ",\"initialWidth\":" << c.initialW << ",\"initialHeight\":" << c.initialH << ",\"finalWidth\":" << c.finalW << ",\"finalHeight\":" << c.finalH
        << ",\"canResize\":" << c.canResize << ",\"resizeStatus\":\"" << jsonEsc(c.resizeStatus)
        << "\",\"adjustSizeCalled\":" << c.adjustSizeCalled << ",\"adjustSizeOk\":" << c.adjustSizeOk
        << ",\"setSizeCalled\":" << c.setSizeCalled << ",\"setSizeOk\":" << c.setSizeOk
        << ",\"openDurationMs\":" << c.openDurationMs << ",\"xEventsPumped\":" << c.xEventsPumped
        << ",\"xChildAttachEvents\":" << c.xChildAttachEvents << ",\"xExposeEvents\":" << c.xExposeEvents
        << ",\"childWindowCount\":" << c.childWindowCount << ",\"activeTimersAfterDestroy\":" << c.activeTimersAfterDestroy
        << ",\"activeFdsAfterDestroy\":" << c.activeFdsAfterDestroy << "}";
    }
    o << "]}";
  }
  o << "],\"limitations\":[\"no_audio_processing_inactive_plugin_only\",\"not_live_integrated_hosting\","
    << "\"two_sequential_instances_not_simultaneous_or_arbitrary_compatibility\","
    << "\"param_flush_requests_not_meaningful_automation_verification\",\"host_advertises_only_thread_check_timer_posix_fd_gui_params\","
    << "\"screenshot_hash_delegated_to_parent_supervisor\",\"crash_and_timeout_isolation_delegated_to_parent_supervisor\"]}\n";
  return o.str();
}

int emitError(const std::string& code, const std::string& msg, const Report& r, SteadyClock::time_point start) {
  std::cerr << "[" << code << "] " << msg << "\n";
  std::ostringstream o; o.imbue(std::locale::classic());
  o << std::boolalpha << "{\"format\":\"clap\",\"ok\":false,\"probe\":\"clap_editor_lifecycle\",\"platform\":\"linux-x11\""
    << ",\"errorCode\":\"" << jsonEsc(code) << "\",\"error\":\"" << jsonEsc(msg)
    << "\",\"errors\":[{\"code\":\"" << jsonEsc(code) << "\",\"message\":\"" << jsonEsc(msg) << "\"}]"
    << ",\"pluginPath\":\"" << jsonEsc(r.pluginPath) << "\",\"pluginId\":\"" << jsonEsc(r.pluginId)
    << "\",\"pluginName\":\"" << jsonEsc(r.pluginName) << "\",\"clapVersion\":\"" << jsonEsc(r.clapVersion)
    << "\",\"requestedCycles\":" << r.requestedCycles << ",\"completedCycles\":" << r.completedCycles
    << ",\"instancesCompleted\":" << r.instancesCompleted << ",\"elapsedMs\":" << elapsedMs(start)
    << ",\"guiExercised\":" << r.guiExercised << ",\"audioProcessed\":false,\"pluginActivated\":false,\"liveIntegratedHosting\":false,\"paramAutomationVerified\":false,\"productionQualified\":false"
    << ",\"resizeSupported\":" << r.resizeSupported << ",\"resizeStatus\":\"" << jsonEsc(r.resizeStatus)
    << "\",\"pending\":{\"restart\":" << r.pendingRestart << ",\"process\":" << r.pendingProcess << "}"
    << ",\"overflows\":{\"timers\":" << r.timerOverflows << ",\"posixFds\":" << r.fdOverflows
    << ",\"paramFlushOutEvents\":" << r.paramFlushOutOverflow << ",\"guiResizeRequests\":" << r.guiResizeOverflow << "}"
    << ",\"leaks\":{\"timersAfterGuiDestroy\":" << r.leakedTimersAfterGui << ",\"timersAfterPluginDestroy\":" << r.leakedTimersAfterPlugin
    << ",\"posixFdsAfterGuiDestroy\":" << r.leakedFdsAfterGui << ",\"posixFdsAfterPluginDestroy\":" << r.leakedFdsAfterPlugin << "}"
    << ",\"guiExtensionPresent\":" << r.guiExtPresent << ",\"embeddedX11Supported\":" << r.embeddedX11Supported
    << ",\"x11ErrorCount\":" << g_x11ErrCount.load(std::memory_order_relaxed) << "}\n";
  printReceipt(o.str()); return 2;
}
} // namespace

int main(int argc, char** argv) {
  const auto procStart = SteadyClock::now();
  Report rep;
  ReceiptChannel receipt;
  try {
    receipt.redirectDiagnostics();
    if (argc < 3 || argc > 5) throw ProbeError("ERR_ARGS", "Usage: clap_editor_probe PLUGIN_FILE NEW_OUTPUT_DIRECTORY [CYCLES1..3] [PLUGIN_ID]");
    rep.requestedCycles = (argc >= 4) ? parseCycles(argv[3]) : 2u;
    if (argc == 5 && !argv[4][0]) throw ProbeError("ERR_ARGS", "Explicit plugin ID must not be empty");
    std::error_code ec;
    const fs::path outDir(argv[2]);
    const auto outSt = fs::symlink_status(outDir, ec);
    if (outSt.type() != fs::file_type::not_found || (ec && ec != std::errc::no_such_file_or_directory))
      throw ProbeError("ERR_OUTPUT_EXISTS", "Output directory must be new and not an existing path/symlink");
    ec.clear();
    const fs::path absPlugin = fs::canonical(fs::path(argv[1]), ec);
    if (ec || !fs::is_regular_file(absPlugin, ec) || ec) throw ProbeError("ERR_PLUGIN_PATH", "PLUGIN_FILE must be an existing regular file");
    rep.pluginPath = absPlugin.string();

    {
      DsoGuard dso; dso.open(absPlugin);
      const clap_plugin_entry_t* entry = dso.resolveEntry();
      if (!entry || !entry->init || !entry->deinit || !entry->get_factory) throw ProbeError("ERR_SYMBOL_MISSING", "Invalid or missing clap_entry");
      if (!clap_version_is_compatible(entry->clap_version)) throw ProbeError("ERR_CLAP_VERSION", "Incompatible CLAP entry version");
      rep.clapVersion = std::to_string(entry->clap_version.major) + "." + std::to_string(entry->clap_version.minor) + "." + std::to_string(entry->clap_version.revision);

      EntryGuard entryGuard; entryGuard.init(entry, rep.pluginPath);
      const auto* factory = static_cast<const clap_plugin_factory_t*>(entry->get_factory(CLAP_PLUGIN_FACTORY_ID));
      if (!factory || !factory->get_plugin_count || !factory->get_plugin_descriptor || !factory->create_plugin)
        throw ProbeError("ERR_FACTORY_MISSING", "Missing or incomplete clap.plugin-factory");
      rep.factoryPluginCount = factory->get_plugin_count(factory);
      if (rep.factoryPluginCount == 0) throw ProbeError("ERR_PLUGIN_SELECT", "Factory exposes zero plugins");
      if (rep.factoryPluginCount > 1024) throw ProbeError("ERR_PLUGIN_SELECT", "Factory exceeds bounded selection capacity");
      if (rep.factoryPluginCount > 1 && argc != 5) throw ProbeError("ERR_PLUGIN_SELECT", "Factory exposes multiple plugins; supply explicit PLUGIN_ID");
      const clap_plugin_descriptor_t* selected = nullptr;
      if (argc == 5) {
        for (uint32_t i = 0; i < rep.factoryPluginCount; ++i) {
          const auto* descriptor = factory->get_plugin_descriptor(factory, i);
          if (descriptor && descriptor->id && std::strcmp(descriptor->id, argv[4]) == 0) {
            if (selected) throw ProbeError("ERR_PLUGIN_SELECT", "Duplicate selected plugin ID");
            selected = descriptor;
          }
        }
      } else selected = factory->get_plugin_descriptor(factory, 0);
      if (!selected || !clap_version_is_compatible(selected->clap_version) || !selected->id || !selected->id[0] || !selected->name || !selected->name[0])
        throw ProbeError("ERR_PLUGIN_SELECT", "Invalid plugin descriptor in factory");
      bool selInstr = false, selFx = false;
      if (selected->features) for (size_t f = 0; f < 256 && selected->features[f]; ++f) {
        if (std::strcmp(selected->features[f], CLAP_PLUGIN_FEATURE_INSTRUMENT) == 0) selInstr = true;
        if (std::strcmp(selected->features[f], CLAP_PLUGIN_FEATURE_AUDIO_EFFECT) == 0) selFx = true;
      }
      rep.pluginId = selected->id; rep.pluginName = selected->name; rep.pluginVersion = selected->version ? selected->version : "";
      rep.isInstrument = selInstr; rep.isAudioEffect = selFx;
      rep.pluginClass = (selInstr && selFx) ? "instrument+audio-effect" : (selInstr ? "instrument" : (selFx ? "audio-effect" : "other"));

      XDisplayGuard xDisplay;
      for (uint32_t instIdx = 0; instIdx < kInstancesToRun; ++instIdx) {
        checkBudget(procStart);
        HostCtx hostCtx; InstanceReport instRep; instRep.instanceIndex = instIdx;
        struct InstanceFinalizeGuard {
          HostCtx& hc; InstanceReport& ir; Report& r;
          ~InstanceFinalizeGuard() noexcept {
            hc.tStat.leakedAfterPlugin = hc.activeTimers();
            hc.fStat.leakedAfterPlugin = hc.activeFds();
            copyHostStats(hc, ir);
            r.pendingRestart += ir.pendingRestart; r.pendingProcess += ir.pendingProcess;
            r.timerOverflows += ir.tStat.overflows; r.fdOverflows += ir.fStat.overflows;
            r.paramFlushOutOverflow += ir.paramFlushOutOverflow; r.guiResizeOverflow += ir.guiResizeOverflow;
            r.leakedTimersAfterGui += ir.tStat.leakedAfterGui; r.leakedTimersAfterPlugin += ir.tStat.leakedAfterPlugin;
            r.leakedFdsAfterGui += ir.fStat.leakedAfterGui; r.leakedFdsAfterPlugin += ir.fStat.leakedAfterPlugin;
            try { r.instances.push_back(std::move(ir)); } catch (...) {}
          }
        } finalizeGuard{hostCtx, instRep, rep};
        {
          PluginGuard pluginGuard;
          hostCtx.inCreate.store(true, std::memory_order_release);
          pluginGuard.plugin = factory->create_plugin(factory, &hostCtx.host, selected->id);
          hostCtx.inCreate.store(false, std::memory_order_release);
          if (hostCtx.createViolations.load(std::memory_order_relaxed) > 0)
            throw ProbeError("ERR_CONTRACT_VIOLATION", "Plugin invoked host callback during create_plugin");
          const clap_plugin_t* plug = pluginGuard.plugin;
          if (!plug || !plug->init || !plug->destroy || !plug->activate || !plug->deactivate || !plug->start_processing ||
              !plug->stop_processing || !plug->reset || !plug->process || !plug->get_extension || !plug->on_main_thread)
            throw ProbeError("ERR_CREATE_PLUGIN", "create_plugin returned null or incomplete clap_plugin_t");

          hostCtx.allowExt.store(true, std::memory_order_release);
          if (!plug->init(plug)) throw ProbeError("ERR_PLUGIN_INIT", "plugin->init returned false");

          const auto* guiExt = static_cast<const clap_plugin_gui_t*>(plug->get_extension(plug, CLAP_EXT_GUI));
          rep.guiExtPresent = (guiExt != nullptr);
          if (!guiExt || !guiExt->is_api_supported || !guiExt->create || !guiExt->destroy || !guiExt->get_size ||
              !guiExt->set_parent || !guiExt->show || !guiExt->hide)
            throw ProbeError("ERR_GUI_UNSUPPORTED", guiExt ? "Incomplete clap.gui extension" : "Plugin does not expose clap.gui");
          if (instIdx == 0 && guiExt->get_preferred_api) {
            const char* api = nullptr; bool flt = false;
            if (guiExt->get_preferred_api(plug, &api, &flt) && api) { rep.guiPreferredApi = api; rep.guiPreferredFloating = flt; }
          }
          if (!guiExt->is_api_supported(plug, CLAP_WINDOW_API_X11, false))
            throw ProbeError("ERR_GUI_UNSUPPORTED", "Plugin does not support embedded X11 GUI");
          rep.embeddedX11Supported = true;
          if (!xDisplay.dpy) xDisplay.open();

          const auto* timerExt = static_cast<const clap_plugin_timer_support_t*>(plug->get_extension(plug, CLAP_EXT_TIMER_SUPPORT));
          const auto* fdExt = static_cast<const clap_plugin_posix_fd_support_t*>(plug->get_extension(plug, CLAP_EXT_POSIX_FD_SUPPORT));
          const auto* paramsExt = static_cast<const clap_plugin_params_t*>(plug->get_extension(plug, CLAP_EXT_PARAMS));
          instRep.paramsExtPresent = (paramsExt != nullptr);
          if (paramsExt && paramsExt->count) instRep.paramCount = paramsExt->count(plug);

          for (uint32_t cycIdx = 0; cycIdx < rep.requestedCycles; ++cycIdx) {
            checkBudget(procStart);
            CycleReport cycRep; cycRep.cycleIndex = cycIdx;
            hostCtx.pluginClosedGui.store(false, std::memory_order_release);
            hostCtx.pluginDestroyedGui.store(false, std::memory_order_release);
            hostCtx.pendingResizeWH.store(0, std::memory_order_release);
            hostCtx.acceptedResizesThisCycle.store(0, std::memory_order_relaxed);
            hostCtx.pendingShow.store(false, std::memory_order_release); hostCtx.pendingHide.store(false, std::memory_order_release);
            {
              XParentWindowGuard parentWin(xDisplay.dpy); EditorGuard editorGuard(plug, guiExt, &hostCtx);
              hostCtx.guiOpenPhase.store(true, std::memory_order_release);
              if (!guiExt->create(plug, CLAP_WINDOW_API_X11, false)) throw ProbeError("ERR_GUI_CREATE", "gui->create(x11, embedded) returned false");
              editorGuard.created = true;
              uint32_t curW = 0, curH = 0;
              if (!guiExt->get_size(plug, &curW, &curH) || curW == 0 || curH == 0 || curW > kMaxGuiDim || curH > kMaxGuiDim)
                throw ProbeError("ERR_GUI_GET_SIZE", "gui->get_size failed or returned invalid dimensions");
              cycRep.initialW = curW; cycRep.initialH = curH;
              parentWin.create(curW, curH); cycRep.parentWindowId = static_cast<uint64_t>(parentWin.win);
              clap_window_t cw{}; cw.api = CLAP_WINDOW_API_X11; cw.x11 = static_cast<clap_xwnd>(parentWin.win);
              if (!guiExt->set_parent(plug, &cw)) throw ProbeError("ERR_GUI_SET_PARENT", "gui->set_parent returned false");
              XMapWindow(xDisplay.dpy, parentWin.win); XSync(xDisplay.dpy, False);
              if (!guiExt->show(plug)) throw ProbeError("ERR_GUI_SHOW", "gui->show returned false");
              editorGuard.shown = true; XSync(xDisplay.dpy, False);

              cycRep.canResize = (guiExt->can_resize != nullptr) && guiExt->can_resize(plug);
              if (cycRep.canResize) {
                rep.resizeSupported = true;
                clap_gui_resize_hints_t hints{};
                const bool hasHints = (guiExt->get_resize_hints != nullptr) && guiExt->get_resize_hints(plug, &hints);
                const bool allowH = !hasHints || hints.can_resize_horizontally || !hints.can_resize_vertically;
                const bool allowV = !hasHints || hints.can_resize_vertically || !hints.can_resize_horizontally;
                uint32_t tW = allowH ? ((curW <= kMaxGuiDim - 64) ? (curW + 64) : (curW > 64 ? curW - 64 : curW)) : curW;
                uint32_t tH = allowV ? ((curH <= kMaxGuiDim - 48) ? (curH + 48) : (curH > 48 ? curH - 48 : curH)) : curH;
                if (hasHints && hints.can_resize_horizontally && hints.can_resize_vertically &&
                    hints.preserve_aspect_ratio && hints.aspect_ratio_width > 0 && hints.aspect_ratio_height > 0) {
                  const uint64_t scaledH = (static_cast<uint64_t>(tW) * hints.aspect_ratio_height + hints.aspect_ratio_width / 2) / hints.aspect_ratio_width;
                  if (scaledH >= 1 && scaledH <= kMaxGuiDim) tH = static_cast<uint32_t>(scaledH);
                }
                if (guiExt->adjust_size) {
                  cycRep.adjustSizeCalled = true; uint32_t aW = tW, aH = tH;
                  if ((cycRep.adjustSizeOk = guiExt->adjust_size(plug, &aW, &aH))) {
                    if (aW == 0 || aH == 0 || aW > kMaxGuiDim || aH > kMaxGuiDim) { cycRep.resizeStatus = "failed"; rep.resizeStatus = "failed"; throw ProbeError("ERR_GUI_RESIZE", "gui->adjust_size returned invalid dimensions"); }
                    tW = aW; tH = aH;
                  }
                }
                if (!guiExt->set_size) { cycRep.resizeStatus = "failed"; rep.resizeStatus = "failed"; throw ProbeError("ERR_GUI_RESIZE", "can_resize true but set_size is null"); }
                XResizeWindow(xDisplay.dpy, parentWin.win, tW, tH); XSync(xDisplay.dpy, False);
                cycRep.setSizeCalled = true; cycRep.setSizeOk = guiExt->set_size(plug, tW, tH);
                if (!cycRep.setSizeOk) { cycRep.resizeStatus = "failed"; rep.resizeStatus = "failed"; throw ProbeError("ERR_GUI_RESIZE", "gui->set_size returned false on resizable GUI"); }
                uint32_t pW = 0, pH = 0;
                if (!guiExt->get_size(plug, &pW, &pH) || pW == 0 || pH == 0 || pW > kMaxGuiDim || pH > kMaxGuiDim) { cycRep.resizeStatus = "failed"; rep.resizeStatus = "failed"; throw ProbeError("ERR_GUI_RESIZE", "gui->get_size failed after set_size"); }
                if (pW != tW || pH != tH) { XResizeWindow(xDisplay.dpy, parentWin.win, pW, pH); XSync(xDisplay.dpy, False); }
                curW = pW; curH = pH; cycRep.resizeStatus = "applied"; rep.resizeStatus = "applied";
              } else {
                cycRep.resizeStatus = "unsupported";
                if (rep.resizeStatus == "not_tested") rep.resizeStatus = "unsupported";
              }

              pumpOpenCycle(plug, guiExt, timerExt, fdExt, paramsExt, xDisplay.dpy, parentWin.win, editorGuard, hostCtx, instRep, cycRep, curW, curH, procStart);
              if (hostCtx.pluginClosedGui.load(std::memory_order_acquire) || hostCtx.pluginDestroyedGui.load(std::memory_order_acquire))
                throw ProbeError("ERR_GUI_CLOSED", "Plugin closed or lost GUI connection during open cycle");
              Window rRet = 0, pRet = 0; Window* kids = nullptr; unsigned int nKids = 0;
              if (XQueryTree(xDisplay.dpy, parentWin.win, &rRet, &pRet, &kids, &nKids) != 0) { cycRep.childWindowCount = nKids; if (kids) XFree(kids); }
              if (instIdx == 0 && cycIdx == 0) captureOwnWindowPpm(xDisplay.dpy, parentWin.win, rep.screenshot);
              cycRep.finalW = curW; cycRep.finalH = curH;
              editorGuard.closeAndDestroy(true);
              cycRep.activeTimersAfterDestroy = hostCtx.activeTimers(); cycRep.activeFdsAfterDestroy = hostCtx.activeFds();
              hostCtx.tStat.leakedAfterGui = std::max(hostCtx.tStat.leakedAfterGui, cycRep.activeTimersAfterDestroy);
              hostCtx.fStat.leakedAfterGui = std::max(hostCtx.fStat.leakedAfterGui, cycRep.activeFdsAfterDestroy);
              parentWin.destroy();
            }
            uint32_t dW = 0, dH = 0, dA = 0; serviceQueues(plug, guiExt, paramsExt, xDisplay.dpy, 0, nullptr, hostCtx, instRep, dW, dH, dA);
            instRep.cycles.push_back(std::move(cycRep)); ++instRep.cyclesCompleted; ++rep.completedCycles; rep.guiExercised = true;
          }
          hostCtx.tStat.leakedAfterGui = std::max(hostCtx.tStat.leakedAfterGui, hostCtx.activeTimers());
          hostCtx.fStat.leakedAfterGui = std::max(hostCtx.fStat.leakedAfterGui, hostCtx.activeFds());
          if (paramsExt && paramsExt->flush) execInactiveParamFlush(plug, paramsExt, instRep, false);
          uint32_t dW = 0, dH = 0, dA = 0; serviceQueues(plug, guiExt, paramsExt, xDisplay.dpy, 0, nullptr, hostCtx, instRep, dW, dH, dA);
        }
        ++rep.instancesCompleted;
      }
    }

    if (rep.instances.size() != kInstancesToRun || rep.instancesCompleted != kInstancesToRun ||
        rep.completedCycles != kInstancesToRun * rep.requestedCycles)
      throw ProbeError("ERR_INCOMPLETE", "Editor lifecycle did not complete");
    if (g_x11ErrCount.load(std::memory_order_relaxed) != 0)
      throw ProbeError("ERR_X11", "X11 errors occurred during editor lifecycle");
    for (const auto& instance : rep.instances) {
      // Registrations may legitimately live beyond a GUI cycle, but not plugin destruction.
      if (instance.createViolations || instance.threadViolations || instance.tStat.leakedAfterPlugin ||
          instance.fStat.leakedAfterPlugin || instance.tStat.missingExtDrops || instance.fStat.missingExtDrops ||
          instance.fStat.invalidPollEvents || instance.paramFlushOutInvalid || instance.paramFlushOutOverflow)
        throw ProbeError("ERR_CONTRACT_VIOLATION", "Host contract violations, callback loss or registrations leaked after plugin destruction");
    }
    rep.totalElapsedMs = elapsedMs(procStart);
    if (!fs::create_directory(outDir, ec) || ec) throw ProbeError("ERR_OUTPUT_DIR", "Failed to create new output directory");
    auto writeFile = [&](const fs::path& p, const char* data, size_t len, bool bin) {
      std::ofstream f(p, bin ? (std::ios::binary | std::ios::trunc) : std::ios::trunc);
      f.write(data, static_cast<std::streamsize>(len)); f.close();
      if (!f) throw ProbeError("ERR_IO", "Failed writing " + p.filename().string());
    };
    if (rep.screenshot.captured) writeFile(outDir / rep.screenshot.file, rep.screenshot.ppmBytes.data(), rep.screenshot.ppmBytes.size(), true);
    const std::string json = buildSuccessJson(rep);
    writeFile(outDir / "probe.json", json.data(), json.size(), false);
    return printReceipt(json) ? 0 : 2;
  } catch (const ProbeError& e) { return emitError(e.code, e.what(), rep, procStart); }
  catch (const std::exception& e) { return emitError("ERR_UNEXPECTED", e.what(), rep, procStart); }
}
