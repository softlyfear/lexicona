import asyncio
import hashlib
import io
import os
import subprocess
import sys
import threading
import urllib.request
import wave
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from sqlalchemy.pool import AsyncAdaptedQueuePool

from lexicona.infrastructure import speech
from lexicona.infrastructure.db import Database
from tests.conftest import Client

VOICE = "kokoro-af_heart"
RUSSIAN = "ru_RU-denis-medium"


def install_fake_models(
    directory: Path, monkeypatch: pytest.MonkeyPatch, provider: str = "kokoro"
) -> None:
    bundle = speech.PROVIDERS[provider]
    root = directory / provider
    root.mkdir(parents=True)
    data = b"model"
    files = {name: (len(data), hashlib.sha256(data).hexdigest()) for name in bundle.files}
    for name in files:
        (root / name).write_bytes(data)
    monkeypatch.setitem(speech.PROVIDERS, provider, replace(bundle, files=files))


@pytest.fixture
def fake_worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    script = tmp_path / "fake_worker.py"
    script.write_text(
        """
import io, json, struct, sys, time, wave
out = sys.stdout.buffer
for line in sys.stdin.buffer:
    request = json.loads(line)
    text = request['text']
    if text == 'hang':
        time.sleep(20)
    if text == 'crash':
        sys.exit(1)
    if text == 'empty':
        out.write(struct.pack('!I', 0)); out.flush(); continue
    if text == 'oversize':
        out.write(struct.pack('!I', 16 * 1024 * 1024 + 1)); out.flush(); continue
    if text == 'truncated':
        out.write(struct.pack('!I', 100) + b'short'); out.flush(); sys.exit(1)
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(24000)
        if text != 'zero frames':
            payload = ':'.join((request['provider'], request['voice'], str(request['rate']), text))
            wav.writeframes(payload.encode() * 2)
    data = buffer.getvalue()
    out.write(struct.pack('!I', len(data)) + data); out.flush()
"""
    )
    install_fake_models(tmp_path, monkeypatch)
    install_fake_models(tmp_path, monkeypatch, "piper")

    def start(directory: Path, python: Path) -> subprocess.Popen[bytes]:
        if speech._worker is None or speech._worker.poll() is not None:
            speech._worker = subprocess.Popen(  # noqa: S603 -- local test script
                [sys.executable, str(script)], stdin=subprocess.PIPE, stdout=subprocess.PIPE
            )
        return speech._worker

    monkeypatch.setattr(speech, "_start_worker", start)
    monkeypatch.setattr(speech, "runtime_available", lambda python, provider: True)
    yield tmp_path
    speech.close_worker()


def test_closing_the_worker_resets_the_clip_byte_counter() -> None:
    speech._clips.clear()
    speech._clips_bytes = 0
    speech._store_clip((Path("d"), Path("p"), "v", 1.0, "a"), b"xxxx")
    speech._store_clip((Path("d"), Path("p"), "v", 1.0, "a"), b"yyyyyy")
    assert speech._clips_bytes == 6
    speech.close_worker()
    assert speech._clips == {}
    assert speech._clips_bytes == 0
    speech._store_clip((Path("d"), Path("p"), "v", 1.0, "b"), b"zz")
    assert speech._clips_bytes == 2
    speech._clips.clear()
    speech._clips_bytes = 0


def test_clip_cache_is_bounded_by_bytes(monkeypatch: pytest.MonkeyPatch) -> None:
    speech._clips.clear()
    monkeypatch.setattr(speech, "_clips_bytes", 0)
    monkeypatch.setattr(speech, "MAX_CACHE_BYTES", 10)
    for index in range(4):
        speech._store_clip((Path("d"), Path("p"), "v", 1.0, str(index)), b"x" * 4)
    assert speech._clips_bytes <= 10
    assert len(speech._clips) <= 2


def test_english_catalog_and_defaults(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(speech, "runtime_available", lambda python, provider: True)
    python = Path(sys.executable)
    assert speech.voices(tmp_path, python) == []
    install_fake_models(tmp_path, monkeypatch)
    catalog = speech.voices(tmp_path, python)
    groups = {
        (
            "af",
            "en-US",
            "female",
        ): "alloy aoede bella heart jessica kore nicole nova river sarah sky",
        ("am", "en-US", "male"): "adam echo eric fenrir liam michael onyx puck santa",
        ("bf", "en-GB", "female"): "alice emma isabella lily",
        ("bm", "en-GB", "male"): "daniel fable george lewis",
    }
    expected = {
        f"kokoro-{prefix}_{name}": (name.title(), locale, gender)
        for (prefix, locale, gender), names in groups.items()
        for name in names.split()
    }
    assert len(catalog) == len(expected) == 28
    assert {v["id"]: (v["name"], v["language"], v["gender"]) for v in catalog} == expected
    assert next(v["id"] for v in catalog if v["language"] == "en-US") == "kokoro-af_heart"
    assert next(v["id"] for v in catalog if v["language"] == "en-GB") == "kokoro-bf_emma"
    # A same-size edit must not reuse the previous successful integrity check.
    (tmp_path / "kokoro" / "voices-v1.0.bin").write_bytes(b"wrong")
    assert speech.voices(tmp_path, python) == []


def test_runtime_probe_rejects_missing_and_unusable_interpreters(tmp_path: Path) -> None:
    assert not speech.runtime_available(tmp_path / "missing", "kokoro")
    script = tmp_path / "python"
    script.write_text("#!/bin/sh\nexit 1\n")
    script.chmod(0o755)
    assert not speech.runtime_available(script, "piper")


async def test_api_auth_csrf_voice_selection_and_synthesis(
    app: FastAPI, anon: Client, alice: Client, bob: Client, fake_worker: Path
) -> None:
    app.state.settings.kokoro_python = Path(sys.executable)
    app.state.settings.tts_dir = fake_worker
    assert (await anon.get("/api/speech/voices")).status_code == 401
    listing = await bob.get("/api/speech/voices")
    assert listing.status_code == 200 and listing.headers["cache-control"] == "no-store"
    assert listing.json()["available"] and len(listing.json()["voices"]) == 29
    payload = {"text": "hello", "voice_id": VOICE, "rate": 0.75}
    alice.headers.pop("X-CSRF-Token")
    assert (await alice.post("/api/speech/synthesize", json=payload)).status_code == 403
    alice.headers["X-CSRF-Token"] = alice.csrf
    response = await alice.post("/api/speech/synthesize", json=payload)
    assert response.status_code == 200 and response.headers["content-type"] == "audio/wav"
    assert response.headers["cache-control"] == "no-store"
    with wave.open(io.BytesIO(response.content)) as audio:
        assert b"kokoro:kokoro-af_heart:0.75:hello" in audio.readframes(audio.getnframes())
    for voice_id in ("kokoro-af_sky", "kokoro-bm_george", RUSSIAN):
        if voice_id == RUSSIAN:
            payload["text"] = "Привет"
        response = await alice.post("/api/speech/synthesize", json=payload | {"voice_id": voice_id})
        assert response.status_code == 200
        with wave.open(io.BytesIO(response.content)) as audio:
            provider = "piper" if voice_id == RUSSIAN else "kokoro"
            assert f"{provider}:{voice_id}:0.75:{payload['text']}".encode() in audio.readframes(
                audio.getnframes()
            )
    assert (
        await alice.post("/api/speech/synthesize", json=payload | {"voice_id": "en_US-lessac-high"})
    ).status_code == 422


@pytest.mark.parametrize(
    ("installed", "runtimes", "languages"),
    [
        (("piper",), ("kokoro", "piper"), {"ru-RU"}),
        (("kokoro",), ("kokoro", "piper"), {"en-US", "en-GB"}),
        (("kokoro", "piper"), ("piper",), {"ru-RU"}),
        (("kokoro", "piper"), ("kokoro",), {"en-US", "en-GB"}),
        (("kokoro", "piper"), (), set()),
    ],
)
async def test_catalog_requires_each_providers_models_and_runtime(
    app: FastAPI,
    bob: Client,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    installed: tuple[str, ...],
    runtimes: tuple[str, ...],
    languages: set[str],
) -> None:
    app.state.settings.tts_dir = tmp_path
    for provider in installed:
        install_fake_models(tmp_path, monkeypatch, provider)
    monkeypatch.setattr(speech, "runtime_available", lambda python, provider: provider in runtimes)
    response = await bob.get("/api/speech/voices")
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    listing = response.json()
    assert listing["available"] is bool(languages)
    assert {voice["language"] for voice in listing["voices"]} == languages
    if "ru-RU" in languages:
        assert listing["voices"] == [
            {"id": RUSSIAN, "name": "Denis", "language": "ru-RU", "gender": "male"}
        ]


async def test_installed_english_does_not_replace_missing_russian(
    app: FastAPI, alice: Client, fake_worker: Path
) -> None:
    (fake_worker / "piper" / f"{RUSSIAN}.onnx.json").unlink()
    app.state.settings.tts_dir = fake_worker
    response = await alice.post(
        "/api/speech/synthesize", json={"text": "Привет", "voice_id": RUSSIAN, "rate": 1}
    )
    assert response.status_code == 503 and response.json() == {"detail": "speech_unavailable"}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("endpoint", ["voices", "synthesize"])
async def test_slow_speech_work_releases_auth_connection_and_does_not_block_health(
    app: FastAPI, alice: Client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, endpoint: str
) -> None:
    database: Database = app.state.db
    pool = database.engine.pool
    assert isinstance(pool, AsyncAdaptedQueuePool)
    assert pool.checkedout() == 0
    entered = threading.Event()
    release = threading.Event()

    def slow_probe(python: Path, provider: str) -> bool:
        entered.set()
        return release.wait(5)

    def slow_synthesize(*args: object) -> bytes:
        entered.set()
        assert release.wait(5)
        return b"audio"

    if endpoint == "voices":
        install_fake_models(tmp_path, monkeypatch)
        app.state.settings.tts_dir = tmp_path
        monkeypatch.setattr(speech, "runtime_available", slow_probe)
        request = asyncio.create_task(alice.get("/api/speech/voices"))
    else:
        monkeypatch.setattr(speech, "synthesize", slow_synthesize)
        request = asyncio.create_task(
            alice.post(
                "/api/speech/synthesize", json={"text": "test", "voice_id": VOICE, "rate": 1}
            )
        )
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        assert not request.done()
        assert pool.checkedout() == 0
        response = await asyncio.wait_for(alice.get("/api/health"), timeout=1)
        assert response.status_code == 200
        assert not request.done()
    finally:
        release.set()
        speech_response = await request
    assert speech_response.status_code == 200


def test_worker_reuse_long_input_cache_crash_and_restart(fake_worker: Path) -> None:
    python = Path(sys.executable)
    first = speech.synthesize(fake_worker, python, VOICE, "a" * 2000, 1)
    initial = speech._worker
    assert initial is not None and initial.poll() is None
    assert speech.synthesize(fake_worker, python, VOICE, "a" * 2000, 1) == first
    assert speech._worker is initial
    with wave.open(io.BytesIO(first)) as audio:
        assert b"a" * 2000 in audio.readframes(audio.getnframes())
    with pytest.raises(speech.SpeechError):
        speech.synthesize(fake_worker, python, VOICE, "crash", 1)
    assert initial.poll() is not None and speech._worker is None
    assert speech.synthesize(fake_worker, python, VOICE, "new", 1)
    assert speech._worker is not initial
    for invalid in ("empty", "oversize", "truncated", "zero frames"):
        with pytest.raises(speech.SpeechError):
            speech.synthesize(fake_worker, python, VOICE, invalid, 1)
        assert speech._worker is None
        assert speech.synthesize(fake_worker, python, VOICE, "after " + invalid, 1)


def test_timeout_kills_worker_and_allows_next_request(
    fake_worker: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(speech, "TIMEOUT_SECONDS", 0.1)
    with pytest.raises(speech.SpeechTimeout):
        speech.synthesize(fake_worker, Path(sys.executable), RUSSIAN, "hang", 1)
    assert speech._worker is None
    assert speech.synthesize(fake_worker, Path(sys.executable), VOICE, "after", 1)


async def test_cancellation_does_not_release_slot_while_worker_busy(
    fake_worker: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(speech, "TIMEOUT_SECONDS", 0.3)
    entered = threading.Event()
    original = speech._exchange

    def exchange(*args: Any) -> bytes:
        entered.set()
        return original(*args)

    monkeypatch.setattr(speech, "_exchange", exchange)
    task = asyncio.create_task(
        asyncio.to_thread(speech.synthesize, fake_worker, Path(sys.executable), VOICE, "hang", 1)
    )
    assert await asyncio.to_thread(entered.wait, 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    with pytest.raises(speech.SpeechBusy):
        speech.synthesize(fake_worker, Path(sys.executable), RUSSIAN, "other", 1)
    for _ in range(100):
        if speech._slot.acquire(blocking=False):
            speech._slot.release()
            break
        await asyncio.sleep(0.01)
    else:
        pytest.fail("slot not released after timeout")
    assert speech.synthesize(fake_worker, Path(sys.executable), VOICE, "ok", 1)


@pytest.mark.parametrize("provider", ["kokoro", "piper"])
def test_download_checks_size_hash_and_preserves_existing_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provider: str
) -> None:
    data = b"model"
    expected = hashlib.sha256(data).hexdigest()
    bundle = speech.PROVIDERS[provider]
    monkeypatch.setitem(speech.PROVIDERS, provider, replace(bundle, files={"model": (5, expected)}))

    def fetch(url: str, *, timeout: float) -> io.BytesIO:
        assert url == f"{bundle.url}/model"
        return io.BytesIO(data)

    monkeypatch.setattr(urllib.request, "urlopen", fetch)
    speech.download(tmp_path, provider)
    target = tmp_path / provider / "model"
    assert target.read_bytes() == data
    monkeypatch.setattr(urllib.request, "urlopen", lambda *a, **kw: io.BytesIO(b"wrong"))
    speech.download(tmp_path, provider)
    monkeypatch.setitem(speech.PROVIDERS, provider, replace(bundle, files={"model": (5, "0" * 64)}))
    with pytest.raises(speech.SpeechError):
        speech.download(tmp_path, provider)
    assert target.read_bytes() == data
    assert os.listdir(target.parent) == ["model"]


@pytest.mark.parametrize("rate", [0.5, 1, 1.25, 1.5])
async def test_speech_accepts_playback_rates(
    app: FastAPI, alice: Client, fake_worker: Path, rate: float
) -> None:
    app.state.settings.kokoro_python = Path(sys.executable)
    app.state.settings.tts_dir = fake_worker
    response = await alice.post(
        "/api/speech/synthesize", json={"text": "test", "voice_id": VOICE, "rate": rate}
    )
    assert response.status_code == 200 and response.headers["content-type"] == "audio/wav"
    assert response.content.startswith(b"RIFF")


@pytest.mark.parametrize(
    "change",
    [
        {"voice_id": "../../secret"},
        {"voice_id": "missing"},
        {"voice_id": "ru_RU-irina-medium"},  # Dataset license is not specified upstream.
        {"voice_id": "en_US-amy-medium"},
        {"text": " "},
        {"text": "a" * 2001},
        {"text": 1},
        {"rate": True},
        {"rate": "1"},
        {"rate": 2},
        {"extra": "x"},
        {"text": " " * 2001},
    ],
)
async def test_speech_rejects_invalid_inputs(alice: Client, change: dict[str, Any]) -> None:
    payload = {"text": "test", "voice_id": VOICE, "rate": 1} | change
    response = await alice.post("/api/speech/synthesize", json=payload)
    assert response.status_code == 422 and response.headers["cache-control"] == "no-store"


async def test_speech_rejects_unpaired_surrogate(alice: Client) -> None:
    body = b'{"text":"\\ud800","voice_id":"kokoro-af_heart","rate":1}'
    response = await alice.post(
        "/api/speech/synthesize", content=body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422


@pytest.mark.parametrize(
    ("error", "code", "detail"),
    [
        (speech.SpeechError, 503, "speech_unavailable"),
        (speech.SpeechBusy, 503, "speech_busy"),
        (speech.SpeechTimeout, 504, "speech_timeout"),
    ],
)
async def test_speech_errors_are_safe(
    alice: Client, monkeypatch: pytest.MonkeyPatch, error: type[Exception], code: int, detail: str
) -> None:
    def fail(*args: Any, **kwargs: Any) -> bytes:
        raise error("private")

    monkeypatch.setattr(speech, "synthesize", fail)
    response = await alice.post(
        "/api/speech/synthesize", json={"text": "private", "voice_id": VOICE, "rate": 1}
    )
    assert response.status_code == code and response.json() == {"detail": detail}
