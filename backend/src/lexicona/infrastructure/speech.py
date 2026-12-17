"""Local speech runtime, isolated from the application's Python version."""

import argparse
import hashlib
import io
import json
import os
import stat
import struct
import subprocess
import tempfile
import threading
import urllib.request
import wave
from collections import OrderedDict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from lexicona.config import Settings


class SpeechError(Exception):
    pass


class SpeechBusy(SpeechError):
    pass


class SpeechTimeout(SpeechError):
    pass


KOKORO_VOICES = {
    "kokoro-af_heart": ("Heart", "en-US", "female"),
    "kokoro-am_michael": ("Michael", "en-US", "male"),
    "kokoro-af_alloy": ("Alloy", "en-US", "female"),
    "kokoro-af_aoede": ("Aoede", "en-US", "female"),
    "kokoro-af_bella": ("Bella", "en-US", "female"),
    "kokoro-af_jessica": ("Jessica", "en-US", "female"),
    "kokoro-af_kore": ("Kore", "en-US", "female"),
    "kokoro-af_nicole": ("Nicole", "en-US", "female"),
    "kokoro-af_nova": ("Nova", "en-US", "female"),
    "kokoro-af_river": ("River", "en-US", "female"),
    "kokoro-af_sarah": ("Sarah", "en-US", "female"),
    "kokoro-af_sky": ("Sky", "en-US", "female"),
    "kokoro-am_adam": ("Adam", "en-US", "male"),
    "kokoro-am_echo": ("Echo", "en-US", "male"),
    "kokoro-am_eric": ("Eric", "en-US", "male"),
    "kokoro-am_fenrir": ("Fenrir", "en-US", "male"),
    "kokoro-am_liam": ("Liam", "en-US", "male"),
    "kokoro-am_onyx": ("Onyx", "en-US", "male"),
    "kokoro-am_puck": ("Puck", "en-US", "male"),
    "kokoro-am_santa": ("Santa", "en-US", "male"),
    "kokoro-bf_emma": ("Emma", "en-GB", "female"),
    "kokoro-bf_isabella": ("Isabella", "en-GB", "female"),
    "kokoro-bf_alice": ("Alice", "en-GB", "female"),
    "kokoro-bf_lily": ("Lily", "en-GB", "female"),
    "kokoro-bm_daniel": ("Daniel", "en-GB", "male"),
    "kokoro-bm_fable": ("Fable", "en-GB", "male"),
    "kokoro-bm_george": ("George", "en-GB", "male"),
    "kokoro-bm_lewis": ("Lewis", "en-GB", "male"),
}
KOKORO_FILES = {
    "kokoro-v1.0.onnx": (
        325505369,
        "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
    ),
    "voices-v1.0.bin": (
        28214398,
        "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
    ),
}
PIPER_VOICES = {"ru_RU-denis-medium": ("Denis", "ru-RU", "male")}
PIPER_FILES = {
    "ru_RU-denis-medium.onnx": (
        63201294,
        "15fab56e11a097858ee115545d0f697fc2a316c41a291a5362349fb870411b0a",
    ),
    "ru_RU-denis-medium.onnx.json": (
        4823,
        "831c860dac0b5073eaa81610a0a638ec23d90a6cf8e5f871b4485c2cec3767c8",
    ),
    "MODEL_CARD": (
        276,
        "8b5d685dd80f8ad3f8dbbe1c56b16bb0809f00c144af3642dbcf3b707eb89c12",
    ),
}


@dataclass(frozen=True)
class Provider:
    voices: dict[str, tuple[str, str, str]]
    files: dict[str, tuple[int, str]]
    url: str
    imports: tuple[str, ...]


PROVIDERS = {
    "kokoro": Provider(
        KOKORO_VOICES,
        KOKORO_FILES,
        "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1",
        ("kokoro_onnx", "onnxruntime", "numpy"),
    ),
    "piper": Provider(
        PIPER_VOICES,
        PIPER_FILES,
        "https://huggingface.co/rhasspy/piper-voices/resolve/"
        "e7229f7d33a10e145e109b886d661984201ac3c4/ru/ru_RU/denis/medium",
        ("piper", "piper.espeakbridge", "onnxruntime"),
    ),
}
VOICE_PROVIDERS = {
    voice_id: provider for provider, bundle in PROVIDERS.items() for voice_id in bundle.voices
}
MAX_WAV_BYTES = 16 * 1024 * 1024
# Keep the replay cache small in memory: clips can be several megabytes each.
MAX_CACHE_BYTES = 64 * 1024 * 1024
TIMEOUT_SECONDS = 30
_slot = threading.BoundedSemaphore(1)
_worker: subprocess.Popen[bytes] | None = None
_worker_key: tuple[Path, Path] | None = None
_clips: OrderedDict[tuple[Path, Path, str, float, str], bytes] = OrderedDict()
_clips_bytes = 0


def _store_clip(key: tuple[Path, Path, str, float, str], data: bytes) -> None:
    global _clips_bytes
    previous = _clips.pop(key, None)
    if previous is not None:
        _clips_bytes -= len(previous)
    _clips[key] = data
    _clips_bytes += len(data)
    while len(_clips) > 1 and (len(_clips) > 32 or _clips_bytes > MAX_CACHE_BYTES):
        _, dropped = _clips.popitem(last=False)
        _clips_bytes -= len(dropped)


def _validate_wav(data: bytes) -> None:
    if len(data) > MAX_WAV_BYTES:
        raise SpeechError
    with wave.open(io.BytesIO(data), "rb") as wav:
        channels, width, frames = wav.getnchannels(), wav.getsampwidth(), wav.getnframes()
        if (
            channels not in (1, 2)
            or width not in (1, 2, 3, 4)
            or wav.getframerate() <= 0
            or frames <= 0
            or len(wav.readframes(frames)) != frames * channels * width
        ):
            raise SpeechError


def installed(directory: Path, provider: str) -> bool:
    root = directory / provider
    try:
        return all(
            _matches_asset(root / filename, size, expected)
            for filename, (size, expected) in PROVIDERS[provider].files.items()
            if filename != "MODEL_CARD"
        )
    except OSError:
        return False


def voices(directory: Path, python: Path) -> list[dict[str, str]]:
    return [
        {"id": voice_id, "name": name, "language": language, "gender": gender}
        for provider, bundle in PROVIDERS.items()
        if installed(directory, provider) and runtime_available(python, provider)
        for voice_id, (name, language, gender) in bundle.voices.items()
    ]


def runtime_available(python: Path, provider: str) -> bool:
    if not python.is_file() or not os.access(python, os.X_OK):
        return False
    try:
        result = subprocess.run(  # noqa: S603 -- executable is locally configured
            [
                str(python.absolute()),
                "-I",
                "-c",
                "import importlib,sys; [importlib.import_module(x) for x in sys.argv[1:]]",
                *PROVIDERS[provider].imports,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
        return result.returncode == 0
    except OSError, subprocess.TimeoutExpired:
        return False


def close_worker() -> None:
    global _worker, _worker_key, _clips_bytes
    worker, _worker = _worker, None
    _worker_key = None
    _clips.clear()
    # The byte counter is independent of the dict. Leaving it set makes the next
    # clip look oversized and collapses the replay cache to a single entry.
    _clips_bytes = 0
    if worker is None:
        return
    if worker.poll() is None:
        worker.kill()
    worker.wait()
    if worker.stdin:
        worker.stdin.close()
    if worker.stdout:
        worker.stdout.close()


def _start_worker(directory: Path, python: Path) -> subprocess.Popen[bytes]:
    global _worker, _worker_key
    key = (directory.resolve(), python.absolute())
    if _worker is not None and (_worker.poll() is not None or _worker_key != key):
        close_worker()
    if _worker is None:
        _worker = subprocess.Popen(  # noqa: S603 -- executable is locally configured
            [
                str(python.absolute()),
                "-I",
                str(Path(__file__).with_name("speech_worker.py")),
                str(key[0]),
                str(MAX_WAV_BYTES),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        _worker_key = key
    return _worker


def _read_exact(stream: Any, length: int) -> bytes:
    data = bytearray()
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise SpeechError
        data.extend(chunk)
    return bytes(data)


def _exchange(worker: subprocess.Popen[bytes], voice_id: str, text: str, rate: float) -> bytes:
    if worker.stdin is None or worker.stdout is None:
        raise SpeechError
    request = json.dumps(
        {"provider": VOICE_PROVIDERS[voice_id], "voice": voice_id, "text": text, "rate": rate}
    )
    worker.stdin.write(request.encode("utf-8") + b"\n")
    worker.stdin.flush()
    size = struct.unpack("!I", _read_exact(worker.stdout, 4))[0]
    if not 0 < size <= MAX_WAV_BYTES:
        raise SpeechError
    return _read_exact(worker.stdout, size)


def synthesize(directory: Path, python: Path, voice_id: str, text: str, rate: float) -> bytes:
    if not _slot.acquire(blocking=False):
        raise SpeechBusy
    try:
        provider = VOICE_PROVIDERS.get(voice_id)
        if provider is None or not installed(directory, provider):
            raise SpeechError
        key = (directory.resolve(), python.absolute(), voice_id, rate, text)
        if key in _clips:
            _clips.move_to_end(key)
            return _clips[key]
        worker = _start_worker(directory, python)
        done = threading.Event()
        box: dict[str, Any] = {}

        def work() -> None:
            try:
                box["data"] = _exchange(worker, voice_id, text, rate)
            except Exception as exc:
                box["error"] = exc
            finally:
                done.set()

        thread = threading.Thread(target=work, name="lexicona-speech", daemon=True)
        thread.start()
        if not done.wait(TIMEOUT_SECONDS):
            close_worker()
            thread.join()
            raise SpeechTimeout
        if "error" in box:
            close_worker()
            raise SpeechError from box["error"]
        data = box.get("data")
        try:
            if not isinstance(data, bytes):
                raise SpeechError
            _validate_wav(data)
        except SpeechError:
            close_worker()
            raise
        _store_clip(key, data)
        return data
    except SpeechError:
        raise
    except OSError, ValueError, EOFError, wave.Error:
        close_worker()
        raise SpeechError from None
    finally:
        _slot.release()


@lru_cache(maxsize=32)
def _sha256(path: Path, fingerprint: tuple[int, ...]) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _matches_asset(path: Path, size: int, expected: str) -> bool:
    try:
        info = path.stat()
    except FileNotFoundError:
        return False
    fingerprint = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    return (
        stat.S_ISREG(info.st_mode)
        and info.st_size == size
        and _sha256(path, fingerprint) == expected
    )


def download(directory: Path, provider: str) -> None:
    bundle = PROVIDERS[provider]
    root = directory / provider
    root.mkdir(parents=True, exist_ok=True)
    for name, (size, expected) in bundle.files.items():
        target = root / name
        if _matches_asset(target, size, expected):
            continue
        temporary: str | None = None
        try:
            with tempfile.NamedTemporaryFile(dir=root, prefix=".speech-", delete=False) as output:
                temporary = output.name
                digest = hashlib.sha256()
                total = 0
                with urllib.request.urlopen(f"{bundle.url}/{name}", timeout=30) as response:  # noqa: S310 -- fixed URL
                    while chunk := response.read(1024 * 1024):
                        total += len(chunk)
                        if total > size:
                            raise SpeechError
                        digest.update(chunk)
                        output.write(chunk)
                if total != size or digest.hexdigest() != expected:
                    raise SpeechError
            os.replace(temporary, target)
        finally:
            if temporary is not None:
                Path(temporary).unlink(missing_ok=True)


def main(default_provider: str | None = None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["download"])
    parser.add_argument("--provider", choices=PROVIDERS, default=default_provider)
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()
    for provider in [args.provider] if args.provider else PROVIDERS:
        try:
            download(args.output or Settings().tts_dir, provider)
        except OSError, ValueError, SpeechError:
            raise SystemExit(
                f"{provider.title()} download failed; verify network and model checksums."
            ) from None


if __name__ == "__main__":
    main()
