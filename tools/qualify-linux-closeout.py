"""Bounded Linux software checks and scoped performance receipts; no audible output."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from datetime import datetime, timezone

root = Path(__file__).resolve().parent.parent
if len(sys.argv) != 3 or sys.platform != 'linux':
    raise SystemExit('Usage (Linux): qualify-linux-closeout.py BUILD NEW_RESULTS_DIRECTORY')
build, output = map(lambda p: Path(p).resolve(), sys.argv[1:])
if "FRACTAL_SANITIZER:STRING=realtime" in (build / "CMakeCache.txt").read_text() or "FRACTAL_SANITIZER:STRING=thread" in (build / "CMakeCache.txt").read_text():
    raise SystemExit("Performance measurements require an unsanitized build")
output.mkdir()

def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def git(*args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()

report = dict(kind='phase1-linux-software-closeout', at=datetime.now(timezone.utc).isoformat(),
              platform=platform.platform(), sourceRevision=git('rev-parse', 'HEAD'),
              sourceDirty=git('status', '--porcelain'), passed=False, checks=[], measurements=[],
              binaries={name: sha(build / name) for name in ['fractal_probe', 'fractal_device', 'fractal_graph_test',
                        'fractal_audio_clock_test', 'fractal_live_midi_probe', 'fractal_recovery_probe']},
              cmakeCacheSha256=sha(build / 'CMakeCache.txt'),
              limits='Selected prepared graph and silent software devices only. No physical latency, unplug, dropout, sustained load, Windows or production qualification.')

def run(args, timeout=30):
    child = subprocess.run(list(map(str, args)), cwd=root, text=True, capture_output=True, timeout=timeout)
    report['checks'].append(dict(command=list(map(str, args)), exitCode=child.returncode,
                                 stdout=child.stdout, stderr=child.stderr))
    if child.returncode:
        raise RuntimeError('Check failed: ' + str(args[0]))
    return child.stdout

try:
    run(['ctest', '--test-dir', build, '--output-on-failure'])
    for rate in [48000, 44100]:
        midi = output / f'midi-{rate}'
        run([build / 'fractal_live_midi_probe', rate, midi])
        clock = json.loads((midi / 'clock.json').read_text())
        if not (clock['ok'] and clock['liveOfflineBitExact'] and clock['lateEvents'] == 0):
            raise RuntimeError('MIDI receipt failed')
        cpu = []
        for repeat in range(3):
            result = json.loads(run([build / 'fractal_probe', 'render', output / f'render-{rate}-{repeat}', rate, 128]))
            cpu.append(result['processCpuAudioRatioPercent'])
        device = output / f'null-{rate}'
        run([build / 'fractal_device', 'run', 'duplex', 'null', rate, 128, 1, -1, -1, device])
        d = json.loads((device / 'device.json').read_text())
        measurement = dict(sampleRate=rate, offlineProcessCpuAudioPercent=cpu,
                           offlineTargetPercent=25, requestedCallbackPeriodNs=128 * 1e9 / rate,
                           maxCallbackNs=d['maxCallbackNs'], overBudgetCount=d['callbackOverBudgetCount'],
                           callbackTarget='zero measured callbacks exceeding their frame duration in this short fixture',
                           callbacks=d['callbacks'], midi=clock)
        measurement['passed'] = max(cpu) <= 25 and d['callbackOverBudgetCount'] == 0 and d['callbacks'] > 0 and d['nonfiniteOutputSamples'] == 0 and d['captureOverflowSamples'] == 0
        report['measurements'].append(measurement)
        if not measurement['passed']:
            raise RuntimeError('Scoped feasibility performance target exceeded')
    recovery = output / 'recovery'
    run([sys.executable, root / 'tools/qualify-device-recovery.py', build / 'fractal_recovery_probe', recovery])
    report['recovery'] = json.loads((recovery / 'qualification.json').read_text())
    if not report['recovery']['passed'] or not report['recovery']['defaultRoutingUnchanged']:
        raise RuntimeError('Recovery qualification failed')
    report['passed'] = True
except Exception as error:
    report['failure'] = str(error)
finally:
    (output / 'qualification.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(dict(passed=report['passed'], report=str(output / 'qualification.json'), failure=report.get('failure'))))
raise SystemExit(0 if report['passed'] else 1)
