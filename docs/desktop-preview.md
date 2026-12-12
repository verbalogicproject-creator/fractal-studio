# Fractal desktop preview on Linux

Run `~/.local/bin/fractal-daw-milestone2` to open the current desktop demo.
The [browser preview on 5252](http://127.0.0.1:5252) has its own copy. Press
**Play song**, open **Mixer → Music group → Pro Multiband**, and check the
independent band meters. Right-click the insert to compare bypass. Native
comparison renders are in `~/Downloads/Fractal-Desktop-Preview`.

Use **Save As** to test streamed portable transfer. This release opens the
earlier JSON bundles. Its new bundles require a build with
[long-media support](a19-disk-streaming.md).

The desktop app starts its own Composer service, uses the native audio host
and keeps a separate project folder. Composer still serves the regular
browser preview independently. Electron uses an isolated, sandboxed renderer
and a typed file-dialog bridge. File actions run through the same Composer
project commands used in the browser.

Use **File → New Project**, **Open Project**, or **Open Recent**. **Save**
checkpoints the active project in its data folder. Changes made through the
shared command history already checkpoint there. **Save As** writes a portable
copy. **Export WAV** saves the native render, and **Locate missing WAV**
opens a native WAV picker. Save As and WAV export use a temporary file in the
destination directory and rename it after the complete write.

## Assemble locally

Use the verified Composer web output and all-modules `fractal_project` binary
from the [build guide](composer-preview.md). Install the pinned Electron
runtime in an OS-local directory. Invoke the packager from the DAW root.

```sh
mkdir -p /absolute/local/electron
cp apps/desktop/package.json apps/desktop/package-lock.json /absolute/local/electron/
npm ci --prefix /absolute/local/electron
/absolute/local/electron/node_modules/.bin/electron --version
node tools/package-desktop.mjs \
  --electron /absolute/local/electron/node_modules/electron/dist \
  --assets /absolute/local/build/composer \
  --binary /absolute/local/native/fractal_project \
  --out /absolute/local/fractal-desktop
```

Launch `fractal-daw` inside the output directory. Optional flags include
`--data=/path/to/isolated-project-folder`, `--library-root=/path/to/assets`,
`--stretch-worklet=/path/to/SignalsmithStretch.js`, and `--mcp` for an explicit
local MCP attachment. The Linux default output uses PulseAudio. The asset
preview, MP3 and AIFF paths use system FFmpeg. The optional stretch file comes
from the pinned [existing worklet](a19-playlist-stretch.md).

On this Ubuntu machine, the npm runtime needed a compatible installed
Chromium sandbox helper. The local staged build uses the system's root-owned
helper at `/opt/google/chrome/chrome-sandbox`. See
[Chromium's Linux sandbox setup](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
for platform-specific setup.

## Verified

The staged Linux build opened in Electron 45.7.0 with sandboxing enabled.
The isolated check exercised native null playback and WAV render, Save As,
New Project, reopening the collected copy, restarting the app, and restoring
its Open Recent list. The automated check supplied file paths at the native
dialog boundary. The renderer had no Node integration, and a separate HTTP
client without the desktop session header received 403. The written WAV was
5,468,732 bytes. Audible PulseAudio and hands-on dialog checks remain open.

The playback selector switches between **Song**, which plays the Playlist,
and **Pattern**, which auditions the selected pattern from its beginning at
the tempo of the selected placement. Press Space to play or stop when focus
is outside an editor control. Pattern audition preserves the project revision
and uses the existing native instrument and FX routing.

The **Workspace layout** selector provides Arrange, Compose and Mix. Move
and resize the windows after choosing a preset. The desktop stores the result
in its data folder and restores it on restart. Verified the Mix layout after
relaunch and verified that a native Pattern audition kept the song revision.
