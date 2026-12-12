// Exercise the vendor's host/view ordering contract without a DSP or public plugin.
// This disposable feasibility probe has no exported host library yet.
#define FRACTAL_VST3_EDITOR_CONTRACT_TEST 1
#include "vst3_editor_probe.cpp"
#include <limits>

namespace {
void check(bool value, const char* message) {
  if (!value) throw std::runtime_error(message);
}
class View final : public Steinberg::IPlugView {
  uint32 refs = 1;
public:
  ViewRect size{0, 0, 100, 80};
  IPtr<Steinberg::IPlugFrame> frame;
  int sizeCalls = 0;
  bool requesting = false, synchronous = false, repeatSameRequest = false;
  tresult PLUGIN_API queryInterface(const TUID iid, void** obj) override {
    if (!obj) return kInvalidArgument;
    *obj = nullptr;
    if (!Steinberg::FUnknownPrivate::iidEqual(iid, FUnknown::iid) &&
        !Steinberg::FUnknownPrivate::iidEqual(iid, Steinberg::IPlugView::iid)) return kNoInterface;
    *obj = static_cast<Steinberg::IPlugView*>(this); addRef(); return kResultOk;
  }
  uint32 PLUGIN_API addRef() override { return ++refs; }
  uint32 PLUGIN_API release() override { const auto remaining = --refs; if (!remaining) delete this; return remaining; }
  tresult PLUGIN_API isPlatformTypeSupported(Steinberg::FIDString) override { return kResultOk; }
  tresult PLUGIN_API attached(void*, Steinberg::FIDString) override { return kResultOk; }
  tresult PLUGIN_API removed() override { return kResultOk; }
  tresult PLUGIN_API onWheel(float) override { return kResultFalse; }
  tresult PLUGIN_API onKeyDown(Steinberg::char16, Steinberg::int16, Steinberg::int16) override { return kResultFalse; }
  tresult PLUGIN_API onKeyUp(Steinberg::char16, Steinberg::int16, Steinberg::int16) override { return kResultFalse; }
  tresult PLUGIN_API getSize(ViewRect* rect) override { if (!rect) return kInvalidArgument; *rect = size; return kResultOk; }
  tresult PLUGIN_API onSize(ViewRect* rect) override {
    ++sizeCalls; synchronous = requesting;
    if (repeatSameRequest) check(succeeded(frame->resizeView(this, rect)), "Same-size nested request failed");
    size = *rect; return kResultOk;
  }
  tresult PLUGIN_API onFocus(Steinberg::TBool) override { return kResultOk; }
  tresult PLUGIN_API setFrame(Steinberg::IPlugFrame* value) override { frame = value; return kResultOk; }
  tresult PLUGIN_API canResize() override { return kResultTrue; }
  tresult PLUGIN_API checkSizeConstraint(ViewRect*) override { return kResultTrue; }
  tresult request(ViewRect rect) {
    requesting = true; const auto result = frame->resizeView(this, &rect); requesting = false; return result;
  }
};
}
int main() try {
  Report report; Session session;
  struct Cleanup { Session& session; ~Cleanup() { session.shutdown(); } } cleanup{session};
  session.open(report);
  session.topWindow = XCreateSimpleWindow(session.display, RootWindow(session.display, session.screen), 0, 0, 100, 80, 0, 0, 0);
  session.plugParent = XCreateSimpleWindow(session.display, session.topWindow, 0, 0, 100, 80, 0, 0, 0);
  session.windowsReady = true;
  auto view = owned(new View()); view->setFrame(session.frame.get()); session.activeView = view.get();
  tresult result = kResultFalse;
  // attachedNow is deliberately false: a plugin may request a size while attaching.
  session.callPlugin([&] { result = view->request({0, 0, 160, 120}); });
  check(succeeded(result) && view->synchronous && view->sizeCalls == 1, "Changed resize must call onSize before resizeView returns");
  session.callPlugin([&] { result = view->request({0, 0, 160, 120}); });
  check(succeeded(result) && view->sizeCalls == 1, "Same-size resize must not create another onSize cascade");
  view->repeatSameRequest = true;
  session.callPlugin([&] { result = view->request({0, 0, 180, 130}); });
  check(succeeded(result) && view->sizeCalls == 2, "Nested same-size request must remain bounded");
  check(!succeeded(view->request({std::numeric_limits<int32>::min(), 0, std::numeric_limits<int32>::max(), 100})), "Overflowing rectangle accepted");
  check(!succeeded(view->request({0, 0, 0, 1})), "Zero-size rectangle accepted");
  auto other = owned(new View()); other->setFrame(session.frame.get());
  check(!succeeded(other->request({0, 0, 160, 120})), "Foreign view accepted");
  std::thread wrong([&] { result = view->request({0, 0, 200, 150}); }); wrong.join();
  check(!succeeded(result) && session.rejectedOffThread.load() == 1, "Wrong-thread resize was not rejected safely");
  other->setFrame(nullptr); view->setFrame(nullptr); session.activeView = nullptr;
  std::cout << "PASS: synchronous VST3 resize, same-size cascade, signed bounds, view ownership and thread rejection\n";
  return 0;
} catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
