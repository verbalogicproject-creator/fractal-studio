"""Fractal's ACE-Step arrangement profile, adapted from Creation Studio's ace_server.py.

Private reuse of the original worker; its GPU protocol and isolation are supplied
by Creation Studio. See docs/music-generation-preview.md for source and terms.
"""
import os
import shutil
import sys
from pathlib import Path
from unittest.mock import patch

root = Path(os.environ["STUDIO_AI_MUSIC"]) / "ace-step"
sys.path.insert(0, os.environ["FRACTAL_GPU_HELPER_ROOT"])
from studio_gpu import out_file, serve  # noqa: E402

SHIFT = 1.0
STEPS = 8


def load():
    os.chdir(root)
    sys.path.insert(0, str(root))
    from acestep.handler import AceStepHandler
    from transformers import AutoModel

    handler = AceStepHandler()
    ordinary_load = AutoModel.from_pretrained

    def load_checkpoint(path, *args, **kwargs):
        if Path(path).name == "acestep-v15-turbo":
            kwargs.update(device_map={"": 0}, low_cpu_mem_usage=True)
        return ordinary_load(path, *args, **kwargs)

    # Only the Turbo DiT goes directly to CUDA. The encoder and VAE keep
    # ACE's existing CPU-offload behavior. This helper serves a single job.
    with patch.object(AutoModel, "from_pretrained", side_effect=load_checkpoint):
        message, ok = handler.initialize_service(project_root=str(root),
            config_path="acestep-v15-turbo", device="cuda", offload_to_cpu=True)
    if not ok:
        raise RuntimeError(message)
    return handler


def generate(handler, task, out_dir, progress, cancelled):
    from acestep.inference import GenerationConfig, GenerationParams, generate_music

    params = GenerationParams(task_type="text2music", caption=task["caption"], lyrics="[Instrumental]",
        instrumental=True, bpm=task["bpm"], keyscale=task.get("key") or "", duration=task["seconds"],
        seed=task["seed"], thinking=False, use_cot_caption=False, use_cot_metas=False,
        use_cot_language=False, inference_steps=STEPS, guidance_scale=1.0, shift=SHIFT)
    config = GenerationConfig(batch_size=1, audio_format="wav", use_random_seed=False, seeds=[task["seed"]])
    progress("generating", 0.1)
    work = os.path.join(out_dir, "work")
    result = generate_music(handler, None, params=params, config=config, save_dir=work)
    if not result.success or not result.audios:
        raise RuntimeError(result.status_message or "ACE-Step returned no audio.")
    if cancelled():
        return [], {}
    path = os.path.join(out_dir, "main.wav")
    shutil.move(result.audios[0]["path"], path)
    shutil.rmtree(work)
    return [out_file(path)], {"seed": task["seed"], "engineVersion": "ACE-Step 1.5 Turbo, direct CUDA DiT"}


if __name__ == "__main__":
    serve("ace-turbo", load, {"text2music": generate})
