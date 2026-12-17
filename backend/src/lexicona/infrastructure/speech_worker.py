"""Standalone worker executed in the isolated local speech runtime."""

import contextlib
import importlib
import io
import json
import struct
import sys
import wave
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path
from typing import Any


def cpu_session(path: Path) -> Any:
    ort = importlib.import_module("onnxruntime")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


@lru_cache(maxsize=1)
def load_kokoro(root: Path) -> Any:
    kokoro = importlib.import_module("kokoro_onnx")
    return kokoro.Kokoro.from_session(
        cpu_session(root / "kokoro-v1.0.onnx"), str(root / "voices-v1.0.bin")
    )


@lru_cache(maxsize=1)
def load_piper(root: Path, voice_id: str) -> Any:
    piper = importlib.import_module("piper")
    config = json.loads((root / f"{voice_id}.onnx.json").read_text(encoding="utf-8"))
    # This voice uses bundled eSpeak data; reject phonemizers that could fetch resources.
    if config["phoneme_type"] != "espeak" or config["espeak"]["voice"] != "ru":
        raise ValueError("unexpected Piper voice configuration")
    return piper.PiperVoice(
        session=cpu_session(root / f"{voice_id}.onnx"),
        config=piper.PiperConfig.from_dict(config),
        use_tashkeel=False,
    )


def wav_bytes(sample_rate: int, frames: Iterable[bytes], limit: int) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        size = 44  # The PCM WAV header is also part of the output limit.
        for pcm in frames:
            size += len(pcm)
            if size > limit:
                raise ValueError("audio limit exceeded")
            audio.writeframesraw(pcm)
    return buffer.getvalue()


def render(root: Path, request: dict[str, Any], limit: int) -> bytes:
    provider, voice = request["provider"], request["voice"]
    text, rate = request["text"], request["rate"]
    if provider == "kokoro":
        np = importlib.import_module("numpy")
        voice = voice.removeprefix("kokoro-")
        lang = "en-gb" if voice.startswith("b") else "en-us"
        samples, sample_rate = load_kokoro(root / provider).create(
            text, voice=voice, speed=rate, lang=lang
        )
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        return wav_bytes(sample_rate, (pcm,), limit)
    if provider == "piper":
        piper = importlib.import_module("piper")
        model = load_piper(root / provider, voice)
        # Match the earlier Piper engine's lower generator noise.
        config = piper.SynthesisConfig(
            length_scale=1 / rate, noise_scale=0.333, noise_w_scale=0.333
        )
        chunks = model.synthesize(text, syn_config=config)
        return wav_bytes(
            model.config.sample_rate, (chunk.audio_int16_bytes for chunk in chunks), limit
        )
    raise ValueError("unknown speech provider")


def main() -> None:
    root = Path(sys.argv[1])
    limit = int(sys.argv[2])
    output = sys.stdout.buffer
    for line in sys.stdin.buffer:
        try:
            with contextlib.redirect_stdout(sys.stderr):
                data = render(root, json.loads(line), limit)
        except Exception:
            data = b""
        output.write(struct.pack("!I", len(data)))
        output.write(data)
        output.flush()


if __name__ == "__main__":
    main()
