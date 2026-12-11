#include <clap/clap.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <chrono>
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
#include <thread>
#include <vector>
#if defined(_WIN32)
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#endif
namespace {
namespace fs = std::filesystem;
static_assert(std::atomic<bool>::is_always_lock_free && std::atomic<uint32_t>::is_always_lock_free, "lock-free atomics required");
constexpr double kSampleRate = 48000.0;
constexpr uint32_t kBlockFrames = 128, kTotalFrames = 96000; // 2s @ 48 kHz (750 exact blocks)
constexpr uint32_t kNoteOnFrame = 37, kParamFrame = 73, kNoteOffFrame = 24037;
constexpr size_t kMaxStateBytes = 1024 * 1024; // 1 MiB
thread_local bool g_isAudioThread = false;
struct ProbeError : std::runtime_error {
  std::string code;
  ProbeError(std::string c, const std::string& m) : std::runtime_error(m), code(std::move(c)) {}
};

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

fs::path toFsPath(const char* arg) {
#if defined(_WIN32)
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg, -1, nullptr, 0);
  if (n > 0) {
    std::wstring w(static_cast<size_t>(n), L'\0');
    if(MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, arg, -1, w.data(), n)!=n)throw ProbeError("ERR_PATH_UTF8","Path conversion failed");
    w.pop_back();
    return fs::path(std::move(w));
  }
#endif
  return fs::path(arg);
}

std::string pathToUtf8(const fs::path& p) {
#if defined(_WIN32)
  const std::wstring w = p.wstring();
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.c_str(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  if (n <= 0) throw ProbeError("ERR_PATH_UTF8", "UTF-8 path conversion failed");
  std::string out(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.c_str(), static_cast<int>(w.size()), out.data(), n, nullptr, nullptr);
  return out;
#else
  return p.string();
#endif
}

struct DsoGuard {
#if defined(_WIN32)
  HMODULE h = nullptr;
  ~DsoGuard() { if (h) FreeLibrary(h); }
  void open(const fs::path& p) {
    const std::wstring w = p.wstring();
    h = LoadLibraryExW(w.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!h) throw ProbeError("ERR_DSO_LOAD", "LoadLibraryExW failed: " + std::to_string(GetLastError()));
  }
  const clap_plugin_entry_t* resolveEntry() const {
    return reinterpret_cast<const clap_plugin_entry_t*>(reinterpret_cast<const void*>(GetProcAddress(h, "clap_entry")));
  }
#else
  void* h = nullptr;
  ~DsoGuard() { if (h) dlclose(h); }
  void open(const fs::path& p) {
    h = dlopen(p.c_str(), RTLD_LOCAL | RTLD_NOW);
    if (!h) { const char* e = dlerror(); throw ProbeError("ERR_DSO_LOAD", e ? e : "dlopen failed"); }
  }
  const clap_plugin_entry_t* resolveEntry() const { return reinterpret_cast<const clap_plugin_entry_t*>(dlsym(h, "clap_entry")); }
#endif
  DsoGuard() = default; DsoGuard(const DsoGuard&) = delete; DsoGuard& operator=(const DsoGuard&) = delete;
};

struct EntryGuard {
  const clap_plugin_entry_t* entry = nullptr; bool initialized = false;
  EntryGuard() = default; EntryGuard(const EntryGuard&) = delete; EntryGuard& operator=(const EntryGuard&) = delete;
  void init(const clap_plugin_entry_t* e, const std::string& path) {
    entry = e; if (!entry->init(path.c_str())) throw ProbeError("ERR_ENTRY_INIT", "clap_entry->init returned false"); initialized = true;
  }
  ~EntryGuard() { if (initialized && entry && entry->deinit) entry->deinit(); }
};
struct PluginGuard {
  const clap_plugin_t* plugin = nullptr; bool active = false;
  PluginGuard() = default; PluginGuard(const PluginGuard&) = delete; PluginGuard& operator=(const PluginGuard&) = delete;
  void deactivate() { if (active && plugin && plugin->deactivate) { plugin->deactivate(plugin); active = false; } }
  ~PluginGuard() { deactivate(); if (plugin && plugin->destroy) plugin->destroy(plugin); }
};
struct HostCtx {
  const std::thread::id mainThreadId = std::this_thread::get_id();
  std::atomic<bool> inCreate{false}, allowExt{false}, callbackReq{false};
  std::atomic<uint32_t> callbackReqCount{0}, pendingRestart{0}, pendingProcess{0};
  std::atomic<uint32_t> unsupportedExtQueries{0}, createViolations{0}, outEventsRejected{0};
  clap_host_thread_check_t threadCheck{&isMain, &isAudio};
  clap_host_t host{CLAP_VERSION, this, "fractal_clap_probe", "Fractal DAW", "", "0.1.0", &getExt, &reqRestart, &reqProcess, &reqCallback};
  static HostCtx* ctx(const clap_host_t* h) { return static_cast<HostCtx*>(h->host_data); }
  static bool CLAP_ABI isMain(const clap_host_t* h) { return std::this_thread::get_id() == ctx(h)->mainThreadId; }
  static bool CLAP_ABI isAudio(const clap_host_t*) { return g_isAudioThread; }
  static bool checkCreate(HostCtx* c) { if (!c->inCreate.load(std::memory_order_acquire)) return false; c->createViolations.fetch_add(1, std::memory_order_relaxed); return true; }
  static const void* CLAP_ABI getExt(const clap_host_t* h, const char* id) {
    HostCtx* c = ctx(h);
    if (!c->allowExt.load(std::memory_order_acquire)) { c->createViolations.fetch_add(1, std::memory_order_relaxed); return nullptr; }
    if (id && std::strcmp(id, CLAP_EXT_THREAD_CHECK) == 0) return &c->threadCheck;
    c->unsupportedExtQueries.fetch_add(1, std::memory_order_relaxed); return nullptr;
  }
  static void CLAP_ABI reqRestart(const clap_host_t* h) { HostCtx* c = ctx(h); checkCreate(c); c->pendingRestart.fetch_add(1, std::memory_order_relaxed); }
  static void CLAP_ABI reqProcess(const clap_host_t* h) { HostCtx* c = ctx(h); checkCreate(c); c->pendingProcess.fetch_add(1, std::memory_order_relaxed); }
  static void CLAP_ABI reqCallback(const clap_host_t* h) {
    HostCtx* c = ctx(h); if (checkCreate(c)) return;
    c->callbackReqCount.fetch_add(1, std::memory_order_relaxed); c->callbackReq.store(true, std::memory_order_release);
  }
};
struct ScheduledEvent {
  uint32_t absFrame = 0;
  union { clap_event_header_t hdr; clap_event_note_t note; clap_event_midi_t midi; clap_event_param_value_t param; } u{};
};
struct BlockEvents {
  std::array<ScheduledEvent, 4> items{}; uint32_t count = 0;
  static uint32_t CLAP_ABI sizeFn(const clap_input_events_t* l) { return static_cast<const BlockEvents*>(l->ctx)->count; }
  static const clap_event_header_t* CLAP_ABI getFn(const clap_input_events_t* l, uint32_t i) {
    const auto* s = static_cast<const BlockEvents*>(l->ctx); return (i < s->count) ? &s->items[i].u.hdr : nullptr;
  }
  clap_input_events_t view() { return {this, &sizeFn, &getFn}; }
};
bool CLAP_ABI rejectOutEv(const clap_output_events_t* l, const clap_event_header_t*) {
  static_cast<HostCtx*>(l->ctx)->outEventsRejected.fetch_add(1, std::memory_order_relaxed); return false;
}
struct MemStream {
  std::vector<uint8_t> bytes; size_t pos = 0; bool overflow = false;
  static int64_t CLAP_ABI writeFn(const clap_ostream_t* s, const void* buf, uint64_t sz) {
    auto* self = static_cast<MemStream*>(s->ctx);
    if (sz == 0) return 0;
    if (!buf || sz > kMaxStateBytes - self->bytes.size()) { self->overflow = true; return -1; }
    const auto* p = static_cast<const uint8_t*>(buf); self->bytes.insert(self->bytes.end(), p, p + sz);
    return static_cast<int64_t>(sz);
  }
  static int64_t CLAP_ABI readFn(const clap_istream_t* s, void* buf, uint64_t sz) {
    auto* self = static_cast<MemStream*>(s->ctx);
    if (sz == 0) return 0;
    if (!buf) return -1;
    const size_t avail = self->bytes.size() - self->pos;
    if (avail == 0) return 0;
    const size_t n = static_cast<size_t>(std::min<uint64_t>(sz, avail));
    std::memcpy(buf, self->bytes.data() + self->pos, n); self->pos += n; return static_cast<int64_t>(n);
  }
  clap_ostream_t outView() { return {this, &writeFn}; }
  clap_istream_t inView() { pos = 0; return {this, &readFn}; }
};
struct StatusHist { uint32_t error = 0, cont = 0, contQuiet = 0, tail = 0, sleep = 0, unknown = 0; };
struct Report {
  std::string pluginPath, pluginId, pluginName, pluginVersion, clapVersion, noteDialect = "none", guiApi;
  uint32_t audioInputs = 0, audioOutputs = 0, paramCount = 0, latencySamples = 0, mainCallbacks = 0;
  size_t stateBytes = 0;
  bool isInstrument = false, processed = false, paramAutoOk = false, stateRestoreOk = false;
  bool latencyReported = false, paramsExt = false, stateExt = false, guiExt = false, guiFloating = false;
  double peak = 0.0, rms = 0.0; StatusHist status{};
};
bool isStereoMain(const clap_audio_port_info_t& p) {
  const bool t = !p.port_type || !p.port_type[0] || std::strcmp(p.port_type, CLAP_PORT_STEREO) == 0;
  return (p.flags & CLAP_AUDIO_PORT_IS_MAIN) != 0 && p.channel_count == 2 && t;
}
double pickDistinct(double lo, double hi, double avoid, double pref) {
  const double span = hi - lo;
  if (std::abs(pref - avoid) > 0.05 * span) return std::clamp(pref, lo, hi);
  const double a = lo + 0.25 * span;
  return std::clamp((std::abs(a - avoid) > 0.05 * span) ? a : (lo + 0.75 * span), lo, hi);
}

std::string buildJson(const Report& r, const HostCtx& h) {
  std::ostringstream o; o.imbue(std::locale::classic());
  o << std::setprecision(9) << std::boolalpha
    << "{\"ok\":true,\"pluginPath\":\"" << jsonEsc(r.pluginPath) << "\",\"pluginId\":\"" << jsonEsc(r.pluginId)
    << "\",\"pluginName\":\"" << jsonEsc(r.pluginName) << "\",\"pluginVersion\":\"" << jsonEsc(r.pluginVersion)
    << "\",\"clapVersion\":\"" << jsonEsc(r.clapVersion) << "\",\"sampleRate\":48000,\"blockFrames\":" << kBlockFrames
    << ",\"framesProcessed\":" << kTotalFrames << ",\"audioInputs\":" << r.audioInputs << ",\"audioOutputs\":" << r.audioOutputs
    << ",\"isInstrument\":" << r.isInstrument << ",\"noteDialect\":\"" << r.noteDialect << "\",\"processed\":" << r.processed
    << ",\"paramAutomationExercised\":" << r.paramAutoOk << ",\"stateRestoreExercised\":" << r.stateRestoreOk
    << ",\"latencyReported\":" << r.latencyReported << ",\"latencySamples\":" << r.latencySamples
    << ",\"guiExtensionPresent\":" << r.guiExt << ",\"guiPreferredApi\":\"" << jsonEsc(r.guiApi)
    << "\",\"guiPreferredFloating\":" << r.guiFloating << ",\"guiExercised\":false,\"paramsExtensionPresent\":" << r.paramsExt
    << ",\"paramCount\":" << r.paramCount << ",\"stateExtensionPresent\":" << r.stateExt << ",\"stateBytes\":" << r.stateBytes
    << ",\"pendingRestartCount\":" << h.pendingRestart.load(std::memory_order_relaxed)
    << ",\"pendingProcessCount\":" << h.pendingProcess.load(std::memory_order_relaxed)
    << ",\"callbackRequestCount\":" << h.callbackReqCount.load(std::memory_order_relaxed) << ",\"mainThreadCallbackCount\":" << r.mainCallbacks
    << ",\"unsupportedHostExtQueries\":" << h.unsupportedExtQueries.load(std::memory_order_relaxed)
    << ",\"createCallbackViolations\":" << h.createViolations.load(std::memory_order_relaxed)
    << ",\"outputEventsRejected\":" << h.outEventsRejected.load(std::memory_order_relaxed)
    << ",\"processStatus\":{\"error\":" << r.status.error << ",\"continue\":" << r.status.cont << ",\"continueIfNotQuiet\":" << r.status.contQuiet
    << ",\"tail\":" << r.status.tail << ",\"sleep\":" << r.status.sleep << ",\"unknown\":" << r.status.unknown << "},\"peak\":" << r.peak << ",\"rms\":" << r.rms
    << ",\"limitations\":[\"host_advertises_only_thread_check\",\"output_events_rejected_false\",\"restarts_and_process_requests_pending_only\",\"gui_not_created\",\"latency_not_compensated\"],\"productionQualified\":false}\n";
  return o.str();
}

int emitError(const std::string& code, const std::string& msg, const Report& r, const HostCtx& h) {
  std::ostringstream o; o.imbue(std::locale::classic());
  o << std::boolalpha << "{\"ok\":false,\"errorCode\":\"" << jsonEsc(code) << "\",\"error\":\"" << jsonEsc(msg)
    << "\",\"processed\":" << r.processed << ",\"paramAutomationExercised\":" << r.paramAutoOk
    << ",\"stateRestoreExercised\":" << r.stateRestoreOk << ",\"latencyReported\":" << r.latencyReported
    << ",\"guiExercised\":false,\"pendingRestartCount\":" << h.pendingRestart.load(std::memory_order_relaxed)
    << ",\"outputEventsRejected\":" << h.outEventsRejected.load(std::memory_order_relaxed) << ",\"productionQualified\":false}\n";
  std::cout << o.str(); return 2;
}
} // namespace

int probeMain(int argc, char** argv) {
  HostCtx hostCtx; Report rep;
  try {
    if constexpr (std::endian::native != std::endian::little) throw ProbeError("ERR_ENDIAN", "f32le requires little-endian host");
    if (argc != 3 && argc != 4) throw ProbeError("ERR_ARGS", "Usage: clap_probe PLUGIN_PATH NEW_OUTPUT_DIR [PLUGIN_ID]");
    std::error_code ec;
    const fs::path outDir = toFsPath(argv[2]);
    const std::string reqId = (argc == 4) ? std::string(argv[3]) : std::string();
    if (fs::exists(outDir, ec) || fs::is_symlink(outDir, ec)) throw ProbeError("ERR_OUTPUT_EXISTS", "Output directory must be new");
    const fs::path absPlugin = fs::canonical(toFsPath(argv[1]), ec);
    if (ec || !fs::is_regular_file(absPlugin, ec)) throw ProbeError("ERR_PLUGIN_PATH", "Plugin path must be an existing file");
    rep.pluginPath = pathToUtf8(absPlugin);

    std::vector<float> rendered(static_cast<size_t>(kTotalFrames) * 2, 0.0f);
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
      const uint32_t nPlugins = factory->get_plugin_count(factory);
      if (nPlugins == 0) throw ProbeError("ERR_PLUGIN_SELECT", "Factory exposes zero plugins");
      if (nPlugins > 1 && reqId.empty()) throw ProbeError("ERR_PLUGIN_SELECT", "Multiple plugins; explicit PLUGIN_ID required");
      const clap_plugin_descriptor_t* desc = nullptr;
      for (uint32_t i = 0; i < nPlugins; ++i) {
        const auto* d = factory->get_plugin_descriptor(factory, i);
        if (!d || !clap_version_is_compatible(d->clap_version) || !d->id || !d->id[0] || !d->name || !d->name[0])
          throw ProbeError("ERR_PLUGIN_SELECT", "Invalid plugin descriptor");
        if (reqId.empty() || reqId == d->id) { desc = d; break; }
      }
      if (!desc) throw ProbeError("ERR_PLUGIN_SELECT", "Requested PLUGIN_ID not found");
      rep.pluginId = desc->id; rep.pluginName = desc->name; rep.pluginVersion = desc->version ? desc->version : "";
      if (desc->features)
        for (size_t i = 0; i < 256 && desc->features[i]; ++i)
          if (std::strcmp(desc->features[i], CLAP_PLUGIN_FEATURE_INSTRUMENT) == 0) rep.isInstrument = true;

      PluginGuard pluginGuard;
      hostCtx.inCreate.store(true, std::memory_order_release);
      pluginGuard.plugin = factory->create_plugin(factory, &hostCtx.host, desc->id);
      hostCtx.inCreate.store(false, std::memory_order_release);
      if (hostCtx.createViolations.load(std::memory_order_relaxed) > 0) throw ProbeError("ERR_CONTRACT_VIOLATION", "Plugin called host during create_plugin");
      const clap_plugin_t* plug = pluginGuard.plugin;
      if (!plug || !plug->init || !plug->destroy || !plug->activate || !plug->deactivate || !plug->start_processing ||
          !plug->stop_processing || !plug->reset || !plug->process || !plug->get_extension || !plug->on_main_thread)
        throw ProbeError("ERR_CREATE_PLUGIN", "create_plugin returned null or incomplete clap_plugin_t");

      hostCtx.allowExt.store(true, std::memory_order_release);
      if (!plug->init(plug)) throw ProbeError("ERR_PLUGIN_INIT", "plugin->init returned false");

      const auto* ap = static_cast<const clap_plugin_audio_ports_t*>(plug->get_extension(plug, CLAP_EXT_AUDIO_PORTS));
      if (!ap || !ap->count || !ap->get) throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT", "Missing clap.audio-ports");
      rep.audioInputs = ap->count(plug, true); rep.audioOutputs = ap->count(plug, false);
      clap_audio_port_info_t outP{}, inP{};
      if (rep.audioOutputs != 1 || rep.audioInputs > 1 || !ap->get(plug, 0, false, &outP) || !isStereoMain(outP) ||
          (rep.audioInputs == 1 && (!ap->get(plug, 0, true, &inP) || !isStereoMain(inP))))
        throw ProbeError("ERR_UNSUPPORTED_AUDIO_LAYOUT", "Require <=1 stereo main input and 1 stereo main output");

      int16_t notePort = -1; uint32_t dialect = 0;
      const auto* npExt = static_cast<const clap_plugin_note_ports_t*>(plug->get_extension(plug, CLAP_EXT_NOTE_PORTS));
      if (rep.isInstrument) {
        if (!npExt || !npExt->count || !npExt->get) throw ProbeError("ERR_UNSUPPORTED_NOTE_LAYOUT", "Missing clap.note-ports");
        for (uint32_t i = 0, n = npExt->count(plug, true); i < n && i <= 32767 && notePort < 0; ++i) {
          clap_note_port_info_t np{};
          if (!npExt->get(plug, i, true, &np)) continue;
          if (np.supported_dialects & CLAP_NOTE_DIALECT_CLAP) { notePort = static_cast<int16_t>(i); dialect = CLAP_NOTE_DIALECT_CLAP; rep.noteDialect = "clap"; }
          else if (np.supported_dialects & CLAP_NOTE_DIALECT_MIDI) { notePort = static_cast<int16_t>(i); dialect = CLAP_NOTE_DIALECT_MIDI; rep.noteDialect = "midi"; }
        }
        if (notePort < 0) throw ProbeError("ERR_UNSUPPORTED_NOTE_LAYOUT", "Instrument lacks CLAP or MIDI note input");
      }

      const auto* paramsExt = static_cast<const clap_plugin_params_t*>(plug->get_extension(plug, CLAP_EXT_PARAMS));
      const auto* stateExt = static_cast<const clap_plugin_state_t*>(plug->get_extension(plug, CLAP_EXT_STATE));
      const auto* latencyExt = static_cast<const clap_plugin_latency_t*>(plug->get_extension(plug, CLAP_EXT_LATENCY));
      const auto* guiExt = static_cast<const clap_plugin_gui_t*>(plug->get_extension(plug, CLAP_EXT_GUI));
      rep.paramsExt = (paramsExt != nullptr); rep.stateExt = (stateExt != nullptr); rep.guiExt = (guiExt != nullptr);
      if (guiExt && guiExt->get_preferred_api) {
        const char* api = nullptr; bool flt = false;
        if (guiExt->get_preferred_api(plug, &api, &flt) && api) { rep.guiApi = api; rep.guiFloating = flt; }
      }

      bool hasAutoParam = false; clap_param_info_t autoInfo{}; double initVal = 0.0, targetVal = 0.0;
      if (paramsExt && paramsExt->count && paramsExt->get_info && paramsExt->get_value) {
        rep.paramCount = paramsExt->count(plug);
        constexpr uint32_t kExcl = CLAP_PARAM_IS_READONLY | CLAP_PARAM_IS_STEPPED | CLAP_PARAM_IS_BYPASS | CLAP_PARAM_IS_ENUM;
        for (uint32_t i = 0; i < rep.paramCount; ++i) {
          clap_param_info_t info{}; double cur = 0.0;
          if (!paramsExt->get_info(plug, i, &info)) continue;
          if (!std::isfinite(info.min_value) || !std::isfinite(info.max_value) || !std::isfinite(info.default_value) || !std::isfinite(info.max_value - info.min_value)) continue;
          if ((info.flags & CLAP_PARAM_IS_AUTOMATABLE) == 0 || (info.flags & kExcl) != 0 || info.max_value <= info.min_value) continue;
          if (!paramsExt->get_value(plug, info.id, &cur) || !std::isfinite(cur)) continue;
          autoInfo = info; initVal = cur;
          targetVal = pickDistinct(info.min_value, info.max_value, cur, info.min_value + 0.5 * (info.max_value - info.min_value));
          hasAutoParam = true; break;
        }
      }

      if (!plug->activate(plug, kSampleRate, kBlockFrames, kBlockFrames)) throw ProbeError("ERR_PLUGIN_ACTIVATE", "plugin->activate returned false");
      pluginGuard.active = true;
      if (latencyExt && latencyExt->get) { rep.latencySamples = latencyExt->get(plug); rep.latencyReported = true; }

      std::array<ScheduledEvent, 4> sched{}; uint32_t schedCount = 0;
      auto addNote = [&](uint32_t frame, bool on) {
        ScheduledEvent& ev = sched[schedCount++]; ev.absFrame = frame;
        if (dialect == CLAP_NOTE_DIALECT_CLAP)
          ev.u.note = {{static_cast<uint32_t>(sizeof(clap_event_note_t)), 0, CLAP_CORE_EVENT_SPACE_ID, static_cast<uint16_t>(on ? CLAP_EVENT_NOTE_ON : CLAP_EVENT_NOTE_OFF), 0}, 1, notePort, 0, 36, on ? 0.5 : 0.0};
        else
          ev.u.midi = {{static_cast<uint32_t>(sizeof(clap_event_midi_t)), 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_MIDI, 0}, static_cast<uint16_t>(notePort), {static_cast<uint8_t>(on ? 0x90 : 0x80), 36, static_cast<uint8_t>(on ? 64 : 0)}};
      };
      if (rep.isInstrument) { addNote(kNoteOnFrame, true); addNote(kNoteOffFrame, false); }
      if (hasAutoParam) {
        ScheduledEvent& ev = sched[schedCount++]; ev.absFrame = kParamFrame;
        ev.u.param = {{static_cast<uint32_t>(sizeof(clap_event_param_value_t)), 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE, 0}, autoInfo.id, autoInfo.cookie, -1, -1, -1, -1, targetVal};
      }
      std::sort(sched.begin(), sched.begin() + schedCount, [](const ScheduledEvent& a, const ScheduledEvent& b) { return a.absFrame < b.absFrame; });

      std::array<float, kBlockFrames> inL{}, inR{}, outL{}, outR{};
      float* inPtrs[2] = {inL.data(), inR.data()}; float* outPtrs[2] = {outL.data(), outR.data()};
      std::atomic<bool> workerDone{false}; enum class AudioErr { None, StartFailed, ProcessError, NonFinite };
      AudioErr audioErr = AudioErr::None; StatusHist hist{};
      {
        std::thread worker([&]() {
          struct DoneGuard { std::atomic<bool>& d; explicit DoneGuard(std::atomic<bool>& f) : d(f) { g_isAudioThread = true; } ~DoneGuard() { g_isAudioThread = false; d.store(true, std::memory_order_release); } } doneGuard(workerDone);
          if (!plug->start_processing(plug)) { audioErr = AudioErr::StartFailed; return; }
          struct StopGuard { const clap_plugin_t* p; ~StopGuard() { p->stop_processing(p); } } stopGuard{plug};
          clap_output_events_t outEv{&hostCtx, &rejectOutEv}; BlockEvents blkEv{}; clap_input_events_t inEv = blkEv.view();
          for (uint32_t frame = 0; frame < kTotalFrames; frame += kBlockFrames) {
            outL.fill(0.0f); outR.fill(0.0f); blkEv.count = 0;
            for (uint32_t i = 0; i < schedCount; ++i)
              if (sched[i].absFrame >= frame && sched[i].absFrame < frame + kBlockFrames) { auto& dst = blkEv.items[blkEv.count++]; dst = sched[i]; dst.u.hdr.time = sched[i].absFrame - frame; }
            clap_audio_buffer_t inBuf{inPtrs, nullptr, 2, 0, 0}, outBuf{outPtrs, nullptr, 2, 0, 0};
            clap_process_t proc{static_cast<int64_t>(frame), kBlockFrames, nullptr, (rep.audioInputs == 1) ? &inBuf : nullptr, &outBuf, rep.audioInputs, 1, &inEv, &outEv};
            const clap_process_status st = plug->process(plug, &proc);
            if (st == CLAP_PROCESS_ERROR) { ++hist.error; audioErr = AudioErr::ProcessError; return; }
            else if (st == CLAP_PROCESS_CONTINUE) ++hist.cont; else if (st == CLAP_PROCESS_CONTINUE_IF_NOT_QUIET) ++hist.contQuiet;
            else if (st == CLAP_PROCESS_TAIL) ++hist.tail; else if (st == CLAP_PROCESS_SLEEP) ++hist.sleep; else {++hist.unknown;audioErr=AudioErr::ProcessError;return;}
            for (uint32_t i = 0; i < kBlockFrames; ++i) {
              const float l = outL[i], r = outR[i];
              if (!std::isfinite(l) || !std::isfinite(r)) { audioErr = AudioErr::NonFinite; return; }
              rendered[static_cast<size_t>(frame + i) * 2] = l; rendered[static_cast<size_t>(frame + i) * 2 + 1] = r;
            }
          }
        });
        struct JoinGuard { std::thread& t; ~JoinGuard() { if (t.joinable()) t.join(); } } joinGuard{worker};
        while (!workerDone.load(std::memory_order_acquire)) {
          if (hostCtx.callbackReq.exchange(false, std::memory_order_acq_rel)) { plug->on_main_thread(plug); ++rep.mainCallbacks; }
          else std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
      }
      if (hostCtx.callbackReq.exchange(false, std::memory_order_acq_rel)) { plug->on_main_thread(plug); ++rep.mainCallbacks; }

      rep.status = hist;
      if (audioErr == AudioErr::StartFailed) throw ProbeError("ERR_START_PROCESSING", "start_processing returned false");
      if (audioErr == AudioErr::ProcessError) throw ProbeError("ERR_PROCESS_ERROR", "process returned CLAP_PROCESS_ERROR");
      if (audioErr == AudioErr::NonFinite) throw ProbeError("ERR_NON_FINITE_AUDIO", "process emitted non-finite audio");
      rep.processed = true;

      double afterVal = 0.0;
      const double tol = hasAutoParam ? std::max(1e-5, 1e-4 * (autoInfo.max_value - autoInfo.min_value)) : 0.0;
      if (hasAutoParam) {
        if (!paramsExt->get_value(plug, autoInfo.id, &afterVal) || !std::isfinite(afterVal) || std::abs(afterVal - targetVal) > tol)
          throw ProbeError("ERR_PARAM_VERIFY", "Automated param get_value outside tolerance");
        rep.paramAutoOk = true;
      }

      pluginGuard.deactivate();
      if (stateExt && stateExt->save && stateExt->load) {
        MemStream stm; clap_ostream_t os = stm.outView();
        if (!stateExt->save(plug, &os) || stm.overflow) throw ProbeError("ERR_STATE_ROUNDTRIP", "state->save failed or exceeded 1 MiB cap");
        rep.stateBytes = stm.bytes.size();
        if (hasAutoParam && paramsExt && paramsExt->flush) {
          const double mutVal = pickDistinct(autoInfo.min_value, autoInfo.max_value, afterVal, initVal);
          BlockEvents fBlk{}; fBlk.count = 1;
          fBlk.items[0].u.param = {{static_cast<uint32_t>(sizeof(clap_event_param_value_t)), 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE, 0}, autoInfo.id, autoInfo.cookie, -1, -1, -1, -1, mutVal};
          clap_input_events_t fIn = fBlk.view(); clap_output_events_t fOut{&hostCtx, &rejectOutEv};
          paramsExt->flush(plug, &fIn, &fOut);
          double mutated=0;
          if(!paramsExt->get_value(plug,autoInfo.id,&mutated)||!std::isfinite(mutated)||std::abs(mutated-mutVal)>tol||std::abs(mutated-afterVal)<=tol)
            throw ProbeError("ERR_STATE_ROUNDTRIP","Parameter did not mutate before restore; cannot qualify state load");
          clap_istream_t is = stm.inView();
          if (!stateExt->load(plug, &is)) throw ProbeError("ERR_STATE_ROUNDTRIP", "state->load returned false");
          double restored = 0.0;
          if (!paramsExt->get_value(plug, autoInfo.id, &restored) || !std::isfinite(restored) || std::abs(restored - afterVal) > tol)
            throw ProbeError("ERR_STATE_ROUNDTRIP", "state->load did not restore param within tolerance");
          rep.stateRestoreOk = true;
        }
      }
    }

    double energy = 0.0;
    for (float v : rendered) { const double dv = static_cast<double>(v); rep.peak = std::max(rep.peak, std::abs(dv)); energy += dv * dv; }
    rep.rms = std::sqrt(energy / static_cast<double>(rendered.size()));
    if(rep.isInstrument && rep.peak==0)throw ProbeError("ERR_SILENT_INSTRUMENT","Selected instrument produced no audio");
    if (!fs::create_directory(outDir, ec) || ec) throw ProbeError("ERR_OUTPUT_DIR", "Failed to create new output directory");
    const std::string json = buildJson(rep, hostCtx);
    auto writeFile = [&](const fs::path& p, const char* data, size_t len, bool bin) {
      std::ofstream f(p, bin ? (std::ios::binary | std::ios::trunc) : std::ios::trunc);
      f.write(data, static_cast<std::streamsize>(len)); f.close();
      if (!f) throw ProbeError("ERR_IO", "Failed writing " + p.filename().string());
    };
    writeFile(outDir / "audio.f32", reinterpret_cast<const char*>(rendered.data()), rendered.size() * sizeof(float), true);
    const std::string man = "{\"format\":\"f32le\",\"sampleRate\":48000,\"channels\":2,\"frames\":" + std::to_string(kTotalFrames) + ",\"data\":\"audio.f32\"}\n";
    writeFile(outDir / "render.json", man.data(), man.size(), false);
    writeFile(outDir / "probe.json", json.data(), json.size(), false);
    std::cout << json; return 0;
  } catch (const ProbeError& e) { return emitError(e.code, e.what(), rep, hostCtx); }
  catch (const std::exception& e) { return emitError("ERR_UNEXPECTED", e.what(), rep, hostCtx); }
}

#if defined(_WIN32)
int wmain(int argc,wchar_t** argv){
  try {
    std::vector<std::string> utf8;utf8.reserve(argc);
    for(int i=0;i<argc;i++)utf8.push_back(pathToUtf8(fs::path(argv[i])));
    std::vector<char*> pointers;for(auto& value:utf8)pointers.push_back(value.data());
    return probeMain(argc,pointers.data());
  }catch(const std::exception& e){HostCtx host;Report report;return emitError("ERR_PATH_UTF8",e.what(),report,host);}
}
#else
int main(int argc,char** argv){return probeMain(argc,argv);}
#endif
