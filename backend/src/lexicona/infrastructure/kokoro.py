"""Local Kokoro runtime, isolated from the application's Python version."""

import argparse
import hashlib
import io
import json
import os
import struct
import subprocess
import tempfile
import threading
import urllib.request
import wave
from collections import OrderedDict
from pathlib import Path
from typing import Any

from lexicona.config import Settings


class SpeechError(Exception):
    pass


class SpeechBusy(SpeechError):
    pass


class SpeechTimeout(SpeechError):
    pass


VOICES = {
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
FILES = {
    "kokoro-v1.0.onnx": (
        325505369,
        "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
    ),
    "voices-v1.0.bin": (
        28214398,
        "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
    ),
}
MODEL_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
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


def installed(directory: Path) -> bool:
    root = directory / "kokoro"
    try:
        return all((root / name).is_file() and (root / name).stat().st_size > 0 for name in FILES)
    except OSError:
        return False


def voices(directory: Path) -> list[dict[str, str]]:
    if not installed(directory):
        return []
    return [
        {"id": voice_id, "name": name, "language": language, "gender": gender}
        for voice_id, (name, language, gender) in VOICES.items()
    ]


def runtime_available(python: Path) -> bool:
    if not python.is_file() or not os.access(python, os.X_OK):
        return False
    try:
        result = subprocess.run(  # noqa: S603 -- executable is locally configured
            [
                str(python.absolute()),
                "-I",
                "-c",
                "import importlib.util,sys; sys.exit(not all(importlib.util.find_spec(x) "
                "for x in ('kokoro_onnx','onnxruntime','numpy'))) ",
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
                str(Path(__file__).with_name("kokoro_worker.py")),
                str(key[0] / "kokoro"),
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
    request = json.dumps({"voice": voice_id.removeprefix("kokoro-"), "text": text, "rate": rate})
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
        if voice_id not in VOICES or not runtime_available(python) or not installed(directory):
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

        thread = threading.Thread(target=work, name="lexicona-kokoro", daemon=True)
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


def _sha256(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def download(directory: Path) -> None:
    root = directory / "kokoro"
    root.mkdir(parents=True, exist_ok=True)
    for name, (size, expected) in FILES.items():
        target = root / name
        if target.is_file() and target.stat().st_size == size and _sha256(target) == expected:
            continue
        temporary: str | None = None
        try:
            with tempfile.NamedTemporaryFile(dir=root, prefix=".kokoro-", delete=False) as output:
                temporary = output.name
                digest = hashlib.sha256()
                total = 0
                with urllib.request.urlopen(f"{MODEL_URL}/{name}", timeout=30) as response:  # noqa: S310 -- fixed URL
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


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["download"])
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()
    try:
        download(args.output or Settings().tts_dir)
    except OSError, ValueError, SpeechError:
        raise SystemExit("Kokoro download failed; verify network and model checksums.") from None


if __name__ == "__main__":
    main()
