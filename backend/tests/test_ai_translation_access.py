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
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from lexicona.infrastructure import dictionary, provider_limits, translation
from lexicona.infrastructure.models import User
from lexicona.infrastructure.provider_limits import ProviderLimits
from lexicona.interfaces.http.deps import Auth, current_auth
from lexicona.interfaces.http.routers import dictionary as dictionary_router
from tests.conftest import Client
from tests.test_admin_words import operator as operator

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


@pytest.mark.parametrize("endpoint", [EXAMPLE, IPA, DRAFTS])
async def test_openrouter_configuration_diagnostic_requires_admin_and_ai_grant(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    endpoint: str,
) -> None:
    app.state.settings.openrouter_api_key = SecretStr(" ")

    def unexpected(*_: object) -> None:
        pytest.fail("Missing key must not call the provider")

    for name in ("generate_example", "transcribe", "generate_translations"):
        monkeypatch.setattr(translation, name, unexpected)

    for client in (alice, operator):
        response = await client.post(endpoint, json=BODY)
        assert response.status_code == 403
        assert response.json() == {"detail": "ai_translation_disabled"}

    await set_grant(app, "alice", "operator")
    for client, detail in ((alice, "ai_service_unavailable"), (operator, "openrouter_key_missing")):
        response = await client.post(endpoint, json=BODY)
        assert response.status_code == 503
        assert response.json() == {"detail": detail}
        assert response.headers["cache-control"] == "no-store"


async def test_openrouter_diagnostic_uses_role_from_same_read_as_ai_grant(
    app: FastAPI, operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def transfer_role_before_grant_read(request: Request, db: AsyncSession) -> Auth:
        auth = await current_auth(request, db)
        assert auth.user.is_admin
        async with app.state.db.sessions() as writer:
            await writer.execute(update(User).where(User.login == "alice").values(is_admin=True))
            await writer.execute(
                update(User)
                .where(User.id == auth.user.id)
                .values(is_admin=False, ai_translation_override=True)
            )
            await writer.commit()
        return auth

    monkeypatch.setattr(dictionary_router, "current_auth", transfer_role_before_grant_read)
    response = await operator.post(DRAFTS, json=BODY)
    assert response.status_code == 503
    assert response.json() == {"detail": "ai_service_unavailable"}


@pytest.mark.parametrize("global_setting", [False, True])
async def test_regrant_does_not_restore_pending_example(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    global_setting: bool,
) -> None:
    app.state.settings.openrouter_api_key = SecretStr("fake")
    owner = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = "/api/admin/users"
    if global_setting:
        path += "/defaults/ai-translation"
        field = "ai_translation_enabled"
    else:
        path += f"/{owner}/ai-translation"
        field = "ai_translation_override"

    async def toggle(value: bool) -> None:
        result = await operator.patch(path, json={field: value})
        assert result.status_code == 200

    await toggle(True)
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()

    def generate(*_args: object) -> tuple[str, str]:
        loop.call_soon_threadsafe(started.set)
        assert release.wait(10)
        return "An apple", "Яблоко"

    monkeypatch.setattr(translation, "generate_example", generate)
    task = asyncio.create_task(alice.post(EXAMPLE, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 5)
        await toggle(False)
        await toggle(True)
    finally:
        release.set()
        stale = await task
    assert stale.status_code == 409
    assert stale.json() == {"detail": "ai_access_changed"}
    fresh = await alice.post(EXAMPLE, json=BODY)
    assert fresh.status_code == 200
    assert fresh.json() == {"example_en": "An apple", "example_ru": "Яблоко"}


@pytest.mark.parametrize(
    ("endpoint", "method", "draft", "expected"),
    [
        (
            EXAMPLE,
            "generate_example",
            ("An apple", "Яблоко"),
            {"example_en": "An apple", "example_ru": "Яблоко"},
        ),
        (IPA, "transcribe", "/æ/", {"transcription": "/æ/"}),
        (
            DRAFTS,
            "generate_translations",
            ["яблоко"],
            {"provider": "openrouter", "translations": ["яблоко"]},
        ),
    ],
)
async def test_explicit_drafts_require_live_grant_before_admission_and_response(
    app: FastAPI,
    alice: Client,
    bob: Client,
    monkeypatch: pytest.MonkeyPatch,
    endpoint: str,
    method: str,
    draft: object,
    expected: dict[str, Any],
) -> None:
    app.state.settings.openrouter_api_key = SecretStr("fake")
    app.state.dictionary_provider_limits = ProviderLimits(calls_per_day=2)
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    seen = []

    def generate(*args: object) -> object:
        seen.append(args[1])
        if len(seen) == 2:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
        return draft

    def assert_disabled(result: Any) -> None:
        assert result.status_code == 403
        assert result.json() == {"detail": "ai_translation_disabled"}
        assert result.headers["cache-control"] == "no-store"

    monkeypatch.setattr(translation, method, generate)
    assert_disabled(await alice.post(endpoint, json=BODY))
    await set_grant(app, "alice")
    assert_disabled(await bob.post(endpoint, json=BODY))
    allowed = await alice.post(endpoint, json=BODY)
    assert allowed.status_code == 200 and allowed.json() == expected

    task = asyncio.create_task(alice.post(endpoint, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 3)
        await set_grant(app, "alice", enabled=False)
    finally:
        release.set()
        result = await task
    assert_disabled(result)
    # Denial still takes precedence once the provider's limit is reached.
    assert_disabled(await alice.post(endpoint, json=BODY))
    assert seen == ["apple", "apple"]


@pytest.mark.parametrize("deepl_hit", [True, False])
async def test_lookup_rechecks_grant_after_waiting_for_deepl(
    app: FastAPI, alice: Client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, deepl_hit: bool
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
        if deepl_hit:
            return {"translations": [{"text": "яблоко"}]}
        raise translation.TranslationError

    monkeypatch.setattr(translation, "_post", post)
    task = asyncio.create_task(alice.post(LOOKUP, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 3)
        await set_grant(app, "alice", enabled=False)
    finally:
        release.set()
        result = await task
    if deepl_hit:
        assert result.status_code == 200
        assert result.json()["machine_translation"] == {
            "provider": "deepl",
            "text": "яблоко",
            "alternatives": [],
            "transcription": None,
        }
    else:
        assert result.status_code == 503
        assert result.json() == {"detail": "dictionary_unavailable"}
    assert len(provider_calls) == 1


@pytest.mark.parametrize("source", ["local", "deepl", "openrouter"])
async def test_lookup_omits_disabled_or_revoked_ipa(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    empty_local = {"source": dictionary.SOURCE, "matches": [], "spelling_suggestions": ["apples"]}
    monkeypatch.setattr(
        dictionary,
        "lookup",
        lambda *_: local_result(with_ipa=False) if source == "local" else empty_local,
    )
    app.state.settings.openrouter_api_key = SecretStr("fake")
    if source == "deepl":
        app.state.settings.deepl_api_key = SecretStr("fake")
        monkeypatch.setattr(
            translation,
            "translate_deepl",
            lambda *_: translation.MachineTranslation("deepl", "яблоко"),
        )
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    seen = []

    def combined(*_: object) -> translation.MachineTranslation:
        seen.append("combined")
        return translation.MachineTranslation("openrouter", "яблоко")

    def transcribe(*_: object) -> str:
        seen.append("ipa")
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5)
        return "/æ/"

    def assert_without_ai(result: Any) -> None:
        assert result.status_code == 200
        payload = result.json()
        assert payload["machine_transcription"] is None
        if source == "local":
            assert payload["matches"] == local_result(with_ipa=False)["matches"]
            assert payload["machine_translation"] is None
        else:
            assert payload["spelling_suggestions"] == ["apples"]
            if source == "deepl":
                assert payload["machine_translation"] == {
                    "provider": "deepl",
                    "text": "яблоко",
                    "alternatives": [],
                    "transcription": None,
                }
            else:
                assert payload["machine_translation"] is None

    monkeypatch.setattr(translation, "translate_openrouter", combined)
    monkeypatch.setattr(translation, "transcribe", transcribe)
    assert_without_ai(await alice.post(LOOKUP, json=BODY))
    assert seen == []

    await set_grant(app, "alice")
    task = asyncio.create_task(alice.post(LOOKUP, json=BODY))
    try:
        await asyncio.wait_for(started.wait(), 3)
        await set_grant(app, "alice", enabled=False)
    finally:
        release.set()
        result = await task
    assert_without_ai(result)
    assert seen == (["combined", "ipa"] if source == "openrouter" else ["ipa"])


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
    await set_grant(app, "alice", "bob")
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
    await set_grant(app, "alice", "bob")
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


@pytest.mark.parametrize("source", ["local", "deepl", "openrouter"])
async def test_shared_lookup_deadline_keeps_available_results_and_retains_worker_slot(
    app: FastAPI,
    alice: Client,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    source: str,
) -> None:
    await set_grant(app, "alice")
    app.state.settings.dictionary_path = tmp_path / "missing.sqlite3"
    app.state.settings.openrouter_api_key = SecretStr("fake")
    if source == "local":
        monkeypatch.setattr(dictionary, "lookup", lambda *args: local_result(with_ipa=False))
    elif source == "deepl":
        app.state.settings.deepl_api_key = SecretStr("fake")
    release = threading.Event()
    started = asyncio.Event()
    loop = asyncio.get_running_loop()
    deadlines = []

    @asynccontextmanager
    async def timeout_after_ipa_starts(deadline: float) -> AsyncIterator[None]:
        deadlines.append(deadline)
        async with asyncio.timeout_at(deadline) as timeout:
            if len(deadlines) == (1 if source == "local" else 2):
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

    def post(url: str, _headers: object, payload: dict[str, Any], *_: object) -> Any:
        if "deepl.com" in url:
            assert source == "deepl"
            return {"translations": [{"text": "яблоко"}]}
        required = payload["response_format"]["json_schema"]["schema"]["required"]
        if "translations" in required:
            assert source == "openrouter"
            return response({"translations": ["яблоко"], "transcription_us": ""})
        loop.call_soon_threadsafe(started.set)
        assert release.wait(15)
        return response({"transcription_us": "/æ/"})

    monkeypatch.setattr(translation, "_post", post)
    try:
        result = await asyncio.wait_for(alice.post(LOOKUP, json=BODY), 10)
        assert started.is_set()
        assert result.status_code == 200
        body = result.json()
        if source == "local":
            assert body["matches"] and body["machine_transcription"] is None
        else:
            assert body["machine_translation"] == {
                "provider": source,
                "text": "яблоко",
                "alternatives": [],
                "transcription": None,
            }
        if source == "openrouter":
            # The simulated optional timeout must leave room for the final grant read.
            translation_deadline, ipa_deadline = deadlines
            assert ipa_deadline < translation_deadline
        assert (await alice.post(IPA, json=BODY)).status_code == 429
    finally:
        release.set()
