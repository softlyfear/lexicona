import asyncio
import json
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI
from pydantic import SecretStr
from sqlalchemy import update

from lexicona.infrastructure import dictionary, provider_limits, translation
from lexicona.infrastructure.models import User
from lexicona.infrastructure.provider_limits import ProviderLimits
from tests.conftest import Client

LOOKUP = "/api/dictionary/lookup"
EXAMPLE = "/api/dictionary/example"
IPA = "/api/dictionary/transcription"
DRAFTS = "/api/dictionary/translations"
BODY = {"headword": "apple"}


async def set_grant(app: FastAPI, *logins: str, enabled: bool = True) -> None:
    async with app.state.db.sessions() as db:
        await db.execute(
            update(User).where(User.login.in_(logins)).values(ai_translation_override=enabled)
        )
        await db.commit()


def local_result(*_: object, with_ipa: bool = True) -> dict[str, Any]:
    return {
        "source": dictionary.SOURCE,
        "matches": [{"headword": "apple", "transcriptions": ["/æ/"] if with_ipa else []}],
        "spelling_suggestions": [],
    }


def response(content: dict[str, Any]) -> dict[str, Any]:
    return {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(content)}}]}


async def test_lookup_rechecks_grant_after_deepl_failure(
    app: FastAPI, alice: Client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app.state.settings.dictionary_path = tmp_path / "missing.sqlite3"
    app.state.settings.deepl_api_key = SecretStr("fake")
    app.state.settings.openrouter_api_key = SecretStr("fake")
    await set_grant(app, "alice")
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    provider_calls = []

    def post(url: str, *_: object) -> Any:
        provider_calls.append(url)
        assert "deepl.com" in url
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5)
        raise translation.TranslationError

    monkeypatch.setattr(translation, "_post", post)
    task = asyncio.create_task(alice.post(LOOKUP, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 3)
        await set_grant(app, "alice", enabled=False)
    finally:
        release.set()
        result = await task
    assert result.status_code == 503
    assert result.json() == {"detail": "dictionary_unavailable"}
    assert len(provider_calls) == 1


@pytest.mark.parametrize("global_limit", [False, True])
async def test_provider_limits_are_shared_and_keep_local_lookup_available(
    app: FastAPI, alice: Client, bob: Client, monkeypatch: pytest.MonkeyPatch, global_limit: bool
) -> None:
    app.state.dictionary_provider_limits = ProviderLimits(concurrent=1 if global_limit else 4)
    app.state.settings.openrouter_api_key = SecretStr("fake")
    await set_grant(app, "alice", "bob")
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    seen = []

    def post(*args: Any) -> Any:
        seen.append(args[2])
        required = args[2]["response_format"]["json_schema"]["schema"]["required"]
        if "example_en" in required:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return response({"example_en": "An apple", "example_ru": "Яблоко"})
        return response({"translations": ["яблоко"]})

    monkeypatch.setattr(translation, "_post", post)
    monkeypatch.setattr(dictionary, "lookup", lambda *args: local_result(with_ipa=False))
    task = asyncio.create_task(alice.post(EXAMPLE, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 3)
        for client, expected in ((alice, 429), (bob, 429 if global_limit else 200)):
            result = await client.post(DRAFTS, json=BODY)
            assert result.status_code == expected
            if expected == 429:
                assert result.json() == {"detail": "provider_rate_limited"}
                assert int(result.headers["retry-after"]) > 0
                assert result.headers["cache-control"] == "no-store"
        result = await alice.post(LOOKUP, json=BODY)
        assert result.status_code == 200 and result.json()["matches"]
        assert result.json()["machine_transcription"] is None
        assert len(seen) == (1 if global_limit else 2)
    finally:
        release.set()
        assert (await task).status_code == 200


@pytest.mark.parametrize("global_limit", [False, True])
async def test_provider_rolling_rate_charges_only_external_calls(
    app: FastAPI, alice: Client, bob: Client, monkeypatch: pytest.MonkeyPatch, global_limit: bool
) -> None:
    app.state.dictionary_provider_limits = ProviderLimits(
        calls_per_minute=1 if global_limit else 60, calls_per_account_per_minute=1
    )
    monkeypatch.setattr(dictionary, "lookup", local_result)
    assert (await alice.post(IPA, json=BODY)).status_code == 503
    app.state.settings.openrouter_api_key = SecretStr("fake")
    monkeypatch.setattr(translation, "_post", lambda *_: response({"transcription_us": "/æ/"}))
    for _ in range(2):
        assert (await alice.post(LOOKUP, json=BODY)).status_code == 200
    assert (await alice.post(IPA, json=BODY)).status_code == 200
    limited = await alice.post(EXAMPLE, json=BODY)
    assert limited.status_code == 429
    assert limited.json() == {"detail": "provider_rate_limited"}
    assert 0 < int(limited.headers["retry-after"]) <= 60
    assert (await bob.post(IPA, json=BODY)).status_code == (429 if global_limit else 200)


async def test_daily_provider_limit_survives_minute_reset_and_expires_at_rolling_boundary(
    app: FastAPI, alice: Client, bob: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 100.0
    monkeypatch.setattr(provider_limits, "monotonic", lambda: now)
    app.state.dictionary_provider_limits = ProviderLimits(calls_per_minute=1, calls_per_day=2)
    app.state.settings.openrouter_api_key = SecretStr("fake")
    seen = []

    def post(*_: object) -> Any:
        seen.append(True)
        return response({"transcription_us": "/æ/"})

    monkeypatch.setattr(translation, "_post", post)
    assert (await alice.post(IPA, json=BODY)).status_code == 200
    minute = await bob.post(IPA, json=BODY)
    assert minute.status_code == 429 and minute.headers["retry-after"] == "60"
    now += 60
    assert (await bob.post(IPA, json=BODY)).status_code == 200
    now += 60
    daily = await bob.post(IPA, json=BODY)
    assert daily.status_code == 429
    assert int(daily.headers["retry-after"]) == provider_limits.DAY - 120
    assert len(seen) == 2
    now = 100 + provider_limits.DAY
    assert (await alice.post(IPA, json=BODY)).status_code == 200
    assert len(seen) == 3


@pytest.mark.parametrize("local_hit", [True, False])
async def test_shared_lookup_deadline_keeps_available_results_and_retains_worker_slot(
    app: FastAPI,
    alice: Client,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    local_hit: bool,
) -> None:
    app.state.settings.dictionary_path = tmp_path / "missing.sqlite3"
    app.state.settings.deepl_api_key = SecretStr("fake")
    app.state.settings.openrouter_api_key = SecretStr("fake")
    if local_hit:
        monkeypatch.setattr(dictionary, "lookup", lambda *args: local_result(with_ipa=False))
    release = threading.Event()
    started = asyncio.Event()
    loop = asyncio.get_running_loop()
    calls = 0

    @asynccontextmanager
    async def timeout_after_ipa_starts(deadline: float) -> AsyncIterator[None]:
        nonlocal calls
        calls += 1
        async with asyncio.timeout_at(deadline) as timeout:
            if calls == (1 if local_hit else 2):
                # Expire the deadline at an observed point, not at a fixed
                # elapsed time that includes SQLite and executor scheduling.
                await started.wait()
                timeout.reschedule(loop.time())
            yield

    monkeypatch.setattr(
        provider_limits,
        "asyncio",
        SimpleNamespace(
            get_running_loop=asyncio.get_running_loop,
            shield=asyncio.shield,
            timeout_at=timeout_after_ipa_starts,
        ),
    )

    def post(url: str, *_: object) -> Any:
        if "deepl.com" in url:
            assert not local_hit
            return {"translations": [{"text": "яблоко"}]}
        loop.call_soon_threadsafe(started.set)
        assert release.wait(15)
        return response({"transcription_us": "/æ/"})

    monkeypatch.setattr(translation, "_post", post)
    try:
        result = await asyncio.wait_for(alice.post(LOOKUP, json=BODY), 10)
        assert started.is_set()
        assert result.status_code == 200
        body = result.json()
        if local_hit:
            assert body["matches"] and body["machine_transcription"] is None
        else:
            assert body["machine_translation"]["text"] == "яблоко"
            assert body["machine_translation"]["transcription"] is None
        assert (await alice.post(IPA, json=BODY)).status_code == 429
    finally:
        release.set()
