"""Local Demucs worker using Creation Studio's isolated GPU helper protocol."""
import hashlib
import os
import sys
from pathlib import Path

sys.path.insert(0, os.environ["FRACTAL_GPU_HELPER_ROOT"])
from studio_gpu import out_file, serve  # noqa: E402

MODEL = "htdemucs_ft"
CHECKPOINTS = {
    "04573f0d-f3cf25b2.th": "f3cf25b222c4eed7cd49dd8b2c9597d50c18bd154090f7b919cfa5f93cf22c49",
    "92cfc3b6-ef3bcb9c.th": "ef3bcb9c8b40d14ae5d51b6db2587339cc12c6b77c0be151ce6d69002e087bf2",
    "d12395a8-e57c48e6.th": "e57c48e6b0e38af4f7118d7bd08c49f0a0c0edf7d09143bdd902ea0d237303e6",
    "f7e0c4bc-ba3fe64a.th": "ba3fe64ae8ef66ac9a4857222ce48efbdc5eb3ad375cb79dd13debee5aaa4066",
}
ROLES = ("vocals", "drums", "bass", "other")


def load():
    import demucs.api
    import torch

    torch.set_num_threads(2)
    root = Path(os.environ["STUDIO_AI_MUSIC"]) / "demucs" / "weights"
    pinned = {**CHECKPOINTS, "htdemucs_ft.yaml": "69470b8c1bbd674437b51bc9fb491327a10ab0396b702c93389b9cf750016346"}
    for name, expected in pinned.items():
        with (root / name).open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != expected:
                raise ValueError(f"Demucs checkpoint digest mismatch: {name}")
    return demucs.api.Separator(model=MODEL, repo=root, device="cuda",
        segment=6, split=True, shifts=0, overlap=0.25, jobs=1, progress=False)


def separate(separator, task, out_dir, progress, cancelled):
    import demucs
    import soundfile as sf
    import torch
    from demucs.audio import convert_audio

    source = task["src"]
    info = sf.info(source)
    if not 0 < info.frames <= 120 * info.samplerate or info.channels not in (1, 2):
        raise ValueError("Stem separation supports mono or stereo audio up to 120 seconds.")
    audio, rate = sf.read(source, dtype="float32", always_2d=True)

    def on_segment(report):
        if cancelled():
            raise RuntimeError("Stem separation cancelled.")
        if report["state"] == "end":
            model = report["model_idx_in_bag"]
            position = report["segment_offset"] / max(1, report["audio_length"])
            progress("separating", min(.88, .05 + .8 * (model + position) / report["models"]))

    separator.update_parameter(callback=on_segment)
    progress("separating", .05)
    _, parts = separator.separate_tensor(torch.from_numpy(audio.T), rate)
    if cancelled():
        return [], {}

    if task.get("two") == "vocals":
        parts = {"vocals": parts["vocals"], "no_vocals": parts["drums"] + parts["bass"] + parts["other"]}
        roles = ("vocals", "no_vocals")
    else:
        roles = ROLES
    progress("writing aligned stems", .9)
    files = []
    for role in roles:
        path = os.path.join(out_dir, f"{role}.wav")
        stem = convert_audio(parts[role], separator.samplerate, rate, info.channels)
        if stem.shape[-1] < info.frames:
            stem = torch.nn.functional.pad(stem, (0, info.frames - stem.shape[-1]))
        sf.write(path, stem[:, :info.frames].T.contiguous().cpu().numpy(), rate, subtype="FLOAT")
        files.append(out_file(path, role))
    return files, {"engineVersion": f"Demucs {demucs.__version__} {MODEL}"}


if __name__ == "__main__":
    serve("demucs", load, {"stems": separate})
