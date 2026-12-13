# Music Generation Studio on Linux

The preview connects the existing Composer to the Creation Studio GPU broker
and an arrangement profile of its ACE-Step 1.5 Turbo worker. It resolves the donor at launch so the private
desktop package can share the installed Python environment and checkpoints
without bundling them. The donor broker declares Apache-2.0. The helper and
checkpoint terms are retained at their installed sources. The integration uses
local execution and disables Hugging Face and Transformers downloads in the
helper environment.

## Preview workflow

In the toolbar, open **Music Generation**. You can also select bars in the
Playlist and right-click **Generate for this range…**, or open that action
from an empty track. Choose the destination track, a part template, and the
musical brief. Four- and eight-bar controls extend from the current target
within the arrangement. Optional generation settings expose an exact seed
and two sequential takes.

Jobs wait while the native transport or a range export is active. Starting
playback or exporting waits for an active job to finish or be cancelled. The
worker holds the Fractal heavy-job lock, uses the donor's scoped process and
preflight, and observes the 8 GiB host RAM floor while running. The Studio
records failed and cancelled jobs and retains completed takes across restarts.

Takes provide waveform and measured BPM/key, temporary gain for audition,
and in-context preview mixed from a native range render. Fitting uses the
pinned Signalsmith worklet off the Composer event loop. A detected first beat
is a starting point for the downbeat marker. Click the waveform or set its time
numerically and refit. Tempo changes inside the range, weak evidence, large
tempo mismatch, drift, or insufficient source audio require manual handling.
Use **Place fitted**, **Place as is**, or drag the take to the Playlist.
Placement collects media into the project and creates one undo entry with an initial −6 dB clip gain for headroom.
The portable bundle keeps the WAV and take provenance and reopens offline.

Generated WAVs go under
`/run/media/eyaln/Drive D/fractal-DAW/assets/AI-Genrated-Clips`. A separately
configured library root uses its own `AI-Genrated-Clips` folder. Generation
never places audio automatically. The authenticated local MCP attachment
exposes `fractal.live.music.capabilities`, `music.plan`, `music.jobs`, `music.generate`,
`music.cancel`, `music.fit`, and `music.place` under the same tool prefix.

## Vocal song drafts

Open [the vocal preview](http://127.0.0.1:5265) or
`~/.local/bin/fractal-daw-vocal-studio`. In **Music Generation**, choose
**Vocal song**, set 60, 75, or 90 seconds, and enter Style, Lyrics and Vocal
language. Section tags such as `[Verse]` and `[Chorus]` travel with the
submitted words. **Reuse prompt** restores the text and language. **Audition**
streams the original take. **Place song (extend if needed)** collects the
original-timing song and extends the Playlist if needed as one undoable edit.
The portable project retains the original lyrics and language in media
provenance. The same inputs are available for planning and generation in MCP.

The first long render using the short-loop offload profile reached the 8 GiB
host RAM floor. The vocal profile loads the DiT, encoder and VAE directly on
CUDA and keeps the optional planner off. It produced two English **Signals
at Dawn** drafts on the RTX 3060. The 60-second and 90-second takes returned
2,880,000 and 4,320,000 frames respectively, with about 6.4 GiB peak PyTorch
allocation. The 60-second native export reopened byte-for-byte with generation
disabled, and one undo removed the take and its arrangement extension. Browser
audition, prompt reuse, and the packaged sandboxed desktop form were checked.

The requested lyric sheet, both drafts, the 60-second native render and its
portable project are under `~/Downloads/Fractal-Music-Generation-Studio/`.
The worker and project preserve the submitted words. Sung word accuracy and
musical quality are part of listening. The 75-second option and additional
languages have no separate real-model receipt.

## Split stems

Open [the stem preview](http://127.0.0.1:5267) or run
`~/.local/bin/fractal-daw-stem-studio`. Right-click a Playlist audio clip and
choose **Split stems…**, or open **Split stems…** on a generated take in
Music Generation. Choose **Vocals + Backing** or the four-part split.
Audition each result in the Studio, tick the parts to keep, and use
**Place selected stems**. Enable **Mute original clip** to replace its playback
without muting the FX strip or other clips. Undo restores the original
clip along with removing all newly placed lanes.

Demucs uses the source file, with an upper limit of 120 seconds per split.
When placing from a Playlist clip the new parts inherit its current start,
trim, fade, gain, stretch and FX route. Individual stems can be rerouted from
their Playlist menus. Demucs separation uses the original media before
channel effects. Outputs are float WAVs with the same sample rate and frame
count as the source, and provenance tracks the original media hash and the
chosen model. The Studio saves the source and results under the same local
project and media rules as generation. MCP exposes `fractal.live.music.split`
and `fractal.live.music.stems.place`.

The isolated worker uses Demucs 4.1.0 and the pinned `htdemucs_ft` checkpoint
bag in `ai-music/demucs/weights`. The worker validates all four weights and
the bag configuration before loading them. Model files stay outside Git
and inference uses the local copy. The separation uses six-second segments,
25% overlap, a single worker and no random shifts. [Demucs API](https://github.com/facebookresearch/demucs/blob/main/docs/api.md)

Both modes split the 60-second **Signals at Dawn** draft into parts of
2,880,000 frames at 48 kHz. Peak allocated CUDA memory was 558 MiB in these
runs. One edit placed four aligned stems and muted the original. Undo restored
its playback. Browser and sandboxed desktop checks covered the menu,
streaming audition, subset placement and undo. The collected eight-bar
vocal with Fractal Kick and Psy Bass reopened and exported byte-for-byte
without Demucs. Listen to the isolated voice and room left for new
instruments in `~/Downloads/Fractal-Music-Generation-Studio/Signals-at-Dawn-Stems/`.
Separation bleed and musical fit remain for the listening pass.

## Replace Selected Section

Open [the section replacement preview](http://127.0.0.1:5269) or
`~/.local/bin/fractal-daw-repaint-studio`. Select bars inside a Playlist
audio clip, right-click the clip, choose **Replace selected section…**,
and describe the change. The Music Generation dock queues two alternatives.
Audition the original and either replacement with surrounding audio.
**Apply take** swaps the clip's source media with one Undo entry. The preview
has take A applied. Undo restores the source and makes both takes available
to apply.

The first version accepts an unstretched 48 kHz Playlist WAV and a section
2–28 seconds long. The worker receives the selected raw audio with up to four
seconds of context on each side and an explicit ACE repaint mask. Fractal
splices only the selected source frames with a 35 ms fade inside each boundary.
The clip ID, placement, trim, gain, and routing stay intact. Other placements
of the original WAV keep their original media. Applying a take after the
source or section timing changes requires generating it again. MCP provides
`fractal.live.music.repaint` and `fractal.live.music.repaint.commit`.

On the RTX 3060, two takes regenerated bars 17–24 of **Signals at Dawn**.
The native 60-second WAV was byte-identical to the original before and after
the marked range, and the full render matched after Undo. Browser auditions,
sandboxed desktop switching to the second take, and portable reopening and
export without ACE passed. The comparison WAVs and collection are in
`~/Downloads/Fractal-Music-Generation-Studio/Signals-at-Dawn-Section-Edit/`.
Musical preference and transition quality remain for listening.

## Launch options

Run `~/.local/bin/fractal-daw-music-studio` for the local desktop copy or open
[the browser preview on port 5263](http://127.0.0.1:5263).

For a custom launch, add `--music-donor /home/eyaln/Desktop/codex/my_project/creation-studio` and the
pinned `--stretch-worklet` to a Linux desktop or Composer launch. The default
models root is `/run/media/eyaln/Drive D/RAG-pipeline/models/ai-music`;
`--music-models` can point an isolated preview at a different local installation.
Composer needs `--samples`. Desktop supplies it automatically.

## Qualification scope

The installed PyTorch profile and its GPU-resident variation both crossed the
8 GiB host-memory guard during loading. The arrangement profile passes the
Turbo DiT checkpoint directly to CUDA, keeps the encoder and VAE on ACE's
offload path, and skips the optional 1.7B planner. It runs eight steps at
shift 1.0 with an explicit seed. The existing MCP generation call can supply
the musical brief, key and selected range from an agent. The read-only
`fractal.live.music.plan` tool previews the effective caption, tempo, duration
and fitting before the explicit generation call, with the local planner off. The generator still consumes ACE's text embeddings.

Real generation ran through Composer on the RTX 3060 at 145 BPM. Four bars
fit to 317,793 frames after the detected 71.7 BPM pulse was interpreted as
143.4 BPM. Eight bars fit to 635,586 frames from 140.3 BPM. The source key
estimates differed from the requested key on at least one take and remained
visible. Measured peak PyTorch allocation was approximately 5.6 GiB per job.
Raw/fitted WAVs and the native four-bar arrangement mix are under
`~/Downloads/Fractal-Music-Generation-Studio/`.

The separate fixture walkthrough covered browser audition, generated media
placement, live MCP discovery and take list, undo, and byte-identical portable
reopen/export with the worker absent. The seeded shift comparison, GGUF evaluation, MiniMax, reference variations, and extension remain open. Owner listening and Windows are separate.


The recorded qualification used the following local ACE-Step checkpoint
digests on checkout `ca1e85f`. They identify the measured installation. The
preview records the checkpoint names and helper digest at runtime.

```text
3f6e0797fad420a39bd33979eb6e840e30989e34a3794e843d23b60ec6e422d7  acestep-v15-turbo/model.safetensors
0437e45c94563b09e13cb7a64478fc406947a93cb34a7e05870fc8dcd48e23fd  Qwen3-Embedding-0.6B/model.safetensors
da17edb604c40deaf09e9b24974e590d1ca83a374070e5d0884cfa4bed9a99b0  vae/diffusion_pytorch_model.safetensors
```
