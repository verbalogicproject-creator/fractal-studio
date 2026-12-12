"""Remove/recreate only an owned silent PipeWire sink; never change default routing."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid


def run(args):
    return subprocess.run(args, text=True, capture_output=True, timeout=5, check=True).stdout


def objects():
    return json.loads(run(["pw-dump"]))


def defaults():
    return [item for obj in objects() if obj.get("info", {}).get("props", {}).get("metadata.name") == "default"
            for item in obj.get("metadata", []) if item.get("key") in ("default.audio.sink", "default.audio.source")]


def selected(name):
    return [obj for obj in objects() if obj.get("info", {}).get("props", {}).get("node.name") == name]


def wait(condition, seconds=4):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = condition()
        if result:
            return result
        time.sleep(0.02)
    raise RuntimeError("Fixture handshake timed out")


def main():
    if len(sys.argv) != 3:
        raise RuntimeError("Usage: qualify-device-recovery.py RECOVERY_BINARY NEW_RESULTS_DIRECTORY")
    exe, output = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    output.mkdir()
    name = "fractal-recovery-" + uuid.uuid4().hex
    before = defaults()
    report = {"kind": "linux-owned-endpoint-recovery", "endpoint": name, "passed": False,
              "executableSha256": hashlib.sha256(exe.read_bytes()).hexdigest(), "objects": [],
              "limits": "Actual virtual sink disappearance/recreation; silent software test. No physical unplug, driver or Windows qualification."}
    child = None
    owned = {}

    def create():
        run(["pw-cli", "create-node", "adapter", "{ factory.name = support.null-audio-sink node.name = " + name +
             " node.description = " + name + " media.class = Audio/Sink object.linger = true audio.position = [ FL FR ] priority.session = 0 priority.driver = 0 }"])
        node = wait(lambda: selected(name))[0]
        serial = node["info"]["props"]["object.serial"]
        owned[node["id"]] = serial
        report["objects"].append({"id": node["id"], "serial": serial})
        if defaults() != before:
            raise RuntimeError("Creating fixture unexpectedly changed default routing")
        # PipeWire publishes first; the PulseAudio compatibility view can lag.
        time.sleep(0.15)

    def destroy():
        for node in selected(name):
            if owned.get(node["id"]) != node["info"]["props"]["object.serial"]:
                raise RuntimeError("Refusing to destroy an object not owned by this fixture")
            run(["pw-cli", "destroy", str(node["id"])])

    try:
        create()
        child = subprocess.Popen([str(exe), name, str(output / "probe")], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        wait(lambda: (output / "probe/ready.json").exists())
        destroy()
        wait(lambda: (output / "probe/lost.json").exists())
        create()
        stdout, stderr = child.communicate(timeout=10)
        report.update(exitCode=child.returncode, stdout=stdout, stderr=stderr)
        if child.returncode:
            raise RuntimeError("Native recovery probe failed")
        report["probe"] = json.loads((output / "probe/recovery.json").read_text())
        report["passed"] = report["probe"]["ok"] and report["probe"]["callbacksTotal"] > report["probe"]["callbacksBeforeLoss"]
    except Exception as error:
        report["failure"] = str(error)
    finally:
        if child is not None and child.poll() is None:
            child.terminate()
            stdout, stderr = child.communicate(timeout=5)
            report.update(exitCode=child.returncode, stdout=stdout, stderr=stderr)
        try:
            destroy()
            wait(lambda: not selected(name))
            report["defaultRoutingUnchanged"] = defaults() == before
            if not report["defaultRoutingUnchanged"]:
                report["passed"] = False
        except Exception as error:
            report["passed"] = False
            report["cleanupFailure"] = str(error)
        (output / "qualification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({"passed": report["passed"], "report": str(output / "qualification.json"), "failure": report.get("failure")}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
