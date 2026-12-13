"""Fractal's ACE-Step arrangement profile, adapted from Creation Studio's ace_server.py.

Private reuse of the original worker; its GPU protocol and isolation are supplied
by Creation Studio. See docs/music-generation-preview.md for source and terms.
"""
import json
import os
import re
import shutil
import sys
from pathlib import Path
from unittest.mock import patch

root = Path(os.environ["STUDIO_AI_MUSIC"]) / "ace-step"
sys.path.insert(0, os.environ["FRACTAL_GPU_HELPER_ROOT"])
from studio_gpu import out_file, serve  # noqa: E402

SHIFT = 1.0
STEPS = 8
PROFILE = os.environ.get("FRACTAL_ACE_PROFILE", "loop")
RESIDENT_PROFILE = PROFILE in ("vocal", "repaint")


def load():
    os.chdir(root)
    sys.path.insert(0, str(root))
    from contextlib import ExitStack
    from acestep.handler import AceStepHandler
    from diffusers.models import AutoencoderOobleck
    from transformers import AutoModel
    import torch

    handler = AceStepHandler()
    ordinary_load = AutoModel.from_pretrained

    def load_checkpoint(path, *args, **kwargs):
        if Path(path).name == "acestep-v15-turbo" or (RESIDENT_PROFILE and Path(path).name == "Qwen3-Embedding-0.6B"):
            kwargs.update(device_map={"": 0}, low_cpu_mem_usage=True)
        if RESIDENT_PROFILE and Path(path).name == "Qwen3-Embedding-0.6B":
            kwargs["dtype"] = torch.bfloat16
        return ordinary_load(path, *args, **kwargs)

    with ExitStack() as patches:
        patches.enter_context(patch.object(AutoModel, "from_pretrained", side_effect=load_checkpoint))
        if RESIDENT_PROFILE:
            # Keep the VAE and encoder on CUDA during long renders, avoiding
            # the repeated full-precision host copies used by the loop profile.
            vae_load = AutoencoderOobleck.from_pretrained
            patches.enter_context(patch.object(AutoencoderOobleck, "from_pretrained",
                side_effect=lambda path: vae_load(path, torch_dtype=torch.bfloat16, device_map={"": 0})))
        message, ok = handler.initialize_service(project_root=str(root),
            config_path="acestep-v15-turbo", device="cuda", offload_to_cpu=not RESIDENT_PROFILE)
    if not ok:
        raise RuntimeError(message)
    return handler


def vocal_inputs(out_dir):
    # The reused broker's strict task schema predates lyrics. Resolve Fractal's
    # saved recipe through the job tag instead of packing lyrics into the caption.
    output = Path(out_dir)
    broker_job_dir = output.parents[1] / "jobs"
    with (broker_job_dir / f"{output.name}.json").open(encoding="utf-8") as handle:
        key = json.load(handle)["tag"]["musicJobId"]
    if not re.fullmatch(r"[a-f0-9-]{36}", key):
        raise ValueError("Invalid Fractal music job.")
    recipe_file = Path(os.environ["FRACTAL_MUSIC_JOB_ROOT"]) / f"{key}.json"
    with recipe_file.open(encoding="utf-8") as handle:
        recipe = json.load(handle)["recipe"]
    if recipe["template"] != "vocal":
        raise ValueError("The saved job does not have vocal lyrics.")
    return recipe["lyrics"], recipe["language"]


def generate(handler, task, out_dir, progress, cancelled):
    from acestep.inference import GenerationParams

    instrumental = task["instrumental"]
    if (PROFILE == "vocal") == instrumental:
        raise ValueError("The task does not match the loaded ACE profile.")
    lyrics, language = ("[Instrumental]", "unknown") if instrumental else vocal_inputs(out_dir)
    params = GenerationParams(task_type="text2music", caption=task["caption"], lyrics=lyrics,
        vocal_language=language, instrumental=instrumental, bpm=task["bpm"], keyscale=task.get("key") or "", duration=task["seconds"],
        seed=task["seed"], thinking=False, use_cot_caption=False, use_cot_metas=False,
        use_cot_language=False, inference_steps=STEPS, guidance_scale=1.0, shift=SHIFT)
    return render(handler, task, params, out_dir, progress, cancelled)


def repaint(handler, task, out_dir, progress, cancelled):
    from acestep.inference import GenerationParams

    if PROFILE != "repaint":
        raise ValueError("Repaint requires the ACE editing profile.")
    params = GenerationParams(task_type="repaint", caption=task["caption"], lyrics="",
        src_audio=task["src"], repainting_start=task["start"], repainting_end=task["end"],
        chunk_mask_mode="explicit", repaint_mode="balanced", repaint_strength=0.5,
        enable_normalization=False, bpm=task["bpm"], keyscale=task.get("key") or "",
        seed=task["seed"], thinking=False, use_cot_caption=False, use_cot_metas=False,
        use_cot_language=False, inference_steps=STEPS, guidance_scale=1.0, shift=SHIFT)
    return render(handler, task, params, out_dir, progress, cancelled)


def render(handler, task, params, out_dir, progress, cancelled):
    from acestep.inference import GenerationConfig, generate_music

    # Fractal stores the exact lyrics and disables the LM rewrite. Reject an
    # oversized lyric rather than silently letting ACE truncate its token tail.
    if params.lyrics and not params.instrumental:
        text = handler._format_lyrics(params.lyrics, params.vocal_language)
        if len(handler.text_tokenizer(text, truncation=False)["input_ids"]) > 2048:
            raise ValueError("These lyrics exceed ACE's 2048-token input limit.")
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
    return [out_file(path)], {"seed": task["seed"], "engineVersion": f"ACE-Step 1.5 Turbo, {PROFILE} CUDA" if RESIDENT_PROFILE else "ACE-Step 1.5 Turbo, direct CUDA DiT"}


if __name__ == "__main__":
    serve("ace-turbo", load, {"text2music": generate, "repaint": repaint})
