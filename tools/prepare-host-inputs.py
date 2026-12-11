#!/usr/bin/env python3
"""Add unmodified pinned CLAP headers to a new OS-local input checkpoint."""
import argparse,hashlib,json,pathlib,shutil,subprocess
p=argparse.ArgumentParser();p.add_argument('--psybass',required=True);p.add_argument('--inputs',required=True);p.add_argument('--out',required=True);a=p.parse_args()
source=pathlib.Path(a.inputs).resolve();out=pathlib.Path(a.out).resolve();repo=pathlib.Path(a.psybass).resolve()
if out.exists() or out.is_relative_to(source) or out.is_relative_to(repo):raise SystemExit('New output outside source/repo required')
revision='2317d78088be5882c6779d34199e6f5bcaa62507'
files=subprocess.check_output(['git','-C',str(repo),'ls-tree','-r','--name-only',revision,'third_party/clap/include'],text=True).splitlines()
if not files:raise SystemExit('Pinned CLAP headers not found')
shutil.copytree(source,out);m=json.loads((out/'manifest.json').read_text())
for f in files:
    data=subprocess.check_output(['git','-C',str(repo),'show',f'{revision}:{f}']);dest=out/'clap'/pathlib.Path(f).relative_to('third_party/clap');dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(data)
license_data=subprocess.check_output(['git','-C',str(repo),'show',f'{revision}:third_party/clap/LICENSE']);(out/'clap/LICENSE').write_bytes(license_data)
m['clap']={'version':'1.2.6','licence':'MIT','vendorRepository':'Psy Bass','vendorRevision':revision,'upstreamRevision':'not inferred from parent Git revision'}
for f in sorted((out/'clap').rglob('*')):
    if f.is_file():m['files'][f.relative_to(out).as_posix()]=hashlib.sha256(f.read_bytes()).hexdigest()
(out/'manifest.json').write_text(json.dumps(m,indent=2)+'\n');print(out/'manifest.json')
