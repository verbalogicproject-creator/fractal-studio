#!/usr/bin/env python3
"""Prepare pinned private feasibility inputs outside source; never edits originals."""
import argparse, hashlib, json, pathlib, shutil, subprocess, urllib.request
p=argparse.ArgumentParser(); p.add_argument('--studio',required=True);p.add_argument('--faust-root',required=True);p.add_argument('--out',required=True)
a=p.parse_args();root=pathlib.Path(a.out).resolve();studio=pathlib.Path(a.studio).resolve();faust=pathlib.Path(a.faust_root).resolve()
if root.exists(): raise SystemExit('Refusing existing inputs destination')
if root.is_relative_to(studio): raise SystemExit('Inputs must be outside Studio')
root.mkdir(parents=True);(root/'generated').mkdir();(root/'dsp').mkdir()
revision='4c604167'
full=subprocess.check_output(['git','-C',str(studio),'rev-parse',revision],text=True).strip()
version=subprocess.check_output([str(faust/'bin/faust'),'--version'],text=True)
if not version.startswith('FAUST Version 2.89.2\n'): raise SystemExit('This checkpoint requires Faust 2.89.2 to match committed WASM; do not substitute another installed compiler')
manifest={'studioRevision':full,'purpose':'Private feasibility only; original Studio public licence unresolved. Not a module admission.','faustVersion':version,'files':{}}
for name,cls in [('kick','KickDSP'),('psybass','BassDSP'),('proeq','EqDSP')]:
    data=subprocess.check_output(['git','-C',str(studio),'show',f'{full}:packages/synth-dsp/dsp/{name}.dsp'])
    source=root/'dsp'/f'{name}.dsp';source.write_bytes(data)
    subprocess.run([str(faust/'bin/faust'),'-lang','cpp','-single','-ftz','2','-cn',cls,str(source),'-o',str(root/'generated'/f'{cls}.h')],check=True)
# Reference committed WASM must match each pinned source hash exactly.
for name in ['kick','psybass','proeq']:
    dest=root/'wasm'/name;dest.mkdir(parents=True)
    for filename in ['dsp-meta.json','descriptor.json','dsp-module-shared.wasm' if name=='proeq' else 'dsp-module.wasm']:
        data=subprocess.check_output(['git','-C',str(studio),'show',f'{full}:apps/web/public/wam/{name}/{filename}'])
        (dest/('dsp-module.wasm' if filename.endswith('.wasm') else filename)).write_bytes(data)
    descriptor=json.loads((dest/'descriptor.json').read_text())
    if descriptor['sourceHash']!=hashlib.sha256((root/'dsp'/f'{name}.dsp').read_bytes()).hexdigest()[:16]:
        raise SystemExit(f'{name}: committed WASM source hash mismatch')
manifest['faustExecutableSha256']=hashlib.sha256((faust/'bin/faust').read_bytes()).hexdigest()
manifest['faustLibraries']={f.relative_to(faust).as_posix():hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted((faust/'share/faust').rglob('*.lib'))}
# Unmodified Faust architecture headers preserve their licence/exception notices.
shutil.copytree(faust/'include/faust',root/'include/faust')
pin='f40cf03f80cdb7e741d43e53b7e706e8c1394bcf'
for name in ['miniaudio.h','LICENSE']:
    url=f'https://raw.githubusercontent.com/mackron/miniaudio/{pin}/{name}'
    data=urllib.request.urlopen(url,timeout=45).read();(root/('miniaudio-LICENSE' if name=='LICENSE' else name)).write_bytes(data)
manifest['miniaudio']={'revision':pin,'url':f'https://github.com/mackron/miniaudio/tree/{pin}','licence':'Public domain or MIT No Attribution (upstream dual choice)'}
for f in sorted(root.rglob('*')):
    if f.is_file():manifest['files'][f.relative_to(root).as_posix()]=hashlib.sha256(f.read_bytes()).hexdigest()
(root/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(root/'manifest.json')
