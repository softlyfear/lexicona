from collections.abc import Awaitable, Callable
from datetime import timedelta

import pytest
from fastapi import FastAPI
from sqlalchemy import select

from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import AuthSession, User
from tests.conftest import PASSWORD, Client, add_word


async def test_login_sets_http_only_cookie(
    anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    await create_user("alice")
    response = await anon.post(
        "/api/auth/login", json={"login": "alice", "password": "correct horse battery"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["user"]["login"] == "alice"
    assert body["user"]["difficulty"] == "medium"
    assert body["csrf_token"]
    cookie = response.headers["set-cookie"]
    assert "lexicona_session=" in cookie
    assert "HttpOnly" in cookie
    assert "SameSite=lax" in cookie
    assert response.headers["cache-control"] == "no-store"


async def test_wrong_password_and_unknown_login_look_the_same(
    anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    await create_user("alice")
    wrong = await anon.post("/api/auth/login", json={"login": "alice", "password": "nope"})
    unknown = await anon.post("/api/auth/login", json={"login": "ghost", "password": "nope"})
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json() == unknown.json()


async def test_login_is_throttled_after_repeated_failures(
    anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    await create_user("alice")
    for _ in range(10):
        await anon.post("/api/auth/login", json={"login": "alice", "password": "nope"})
    response = await anon.post(
        "/api/auth/login", json={"login": "alice", "password": "correct horse battery"}
    )
    assert response.status_code == 429


async def test_throttle_key_matches_the_case_sensitive_login_lookup(
    anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    await create_user("Alice")
    for _ in range(10):
        await anon.post("/api/auth/login", json={"login": "ALICE", "password": "nope"})
    response = await anon.post("/api/auth/login", json={"login": "Alice", "password": PASSWORD})
    assert response.status_code == 200


async def test_login_removes_expired_sessions(
    app: object, anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    from fastapi import FastAPI

    assert isinstance(app, FastAPI)
    user = await create_user("alice")
    async with app.state.db.sessions() as db:
        db.add(
            AuthSession(
                user_id=user.id,
                token_hash="a" * 64,
                csrf_token="b" * 32,
                expires_at=utcnow() - timedelta(days=1),
            )
        )
        await db.commit()
    assert (
        await anon.post("/api/auth/login", json={"login": "alice", "password": PASSWORD})
    ).status_code == 200
    async with app.state.db.sessions() as db:
        remaining = (
            await db.scalars(select(AuthSession).where(AuthSession.user_id == user.id))
        ).all()
    assert len(remaining) == 1


async def test_validation_errors_do_not_echo_passwords(alice: Client) -> None:
    current = "c" * 40
    new = "n" * 200
    response = await alice.post(
        "/api/auth/change-password", json={"current_password": current, "new_password": new}
    )
    assert response.status_code == 422
    assert current not in response.text
    assert new not in response.text
    login = await alice.post("/api/auth/login", json={"login": "alice", "password": "p" * 300})
    assert login.status_code == 422
    assert "p" * 300 not in login.text


async def test_invalid_saved_section_is_dropped_on_write(app: object, alice: Client) -> None:
    from fastapi import FastAPI

    assert isinstance(app, FastAPI)
    database = app.state.db
    async with database.sessions() as db:
        user = await db.scalar(select(User).where(User.login == "alice"))
        assert user is not None
        user.preferences = {"training": {"mode": "cards"}, "training_auto_advance": False}
        await db.commit()
    response = await alice.put("/api/auth/settings", json={"training_auto_check": True})
    assert response.status_code == 200
    assert response.json()["preferences"]["training"] is None
    async with database.sessions() as db:
        stored = (await db.scalar(select(User).where(User.login == "alice"))).preferences
    assert stored is not None
    assert "training" not in stored
    assert stored["training_auto_check"] is True


async def test_me_requires_session(anon: Client) -> None:
    assert (await anon.get("/api/auth/me")).status_code == 401
    anon.cookies.set("lexicona_session", "forged")
    assert (await anon.get("/api/auth/me")).status_code == 401


async def test_me_returns_same_csrf_token(alice: Client) -> None:
    response = await alice.get("/api/auth/me")
    assert response.json()["csrf_token"] == alice.csrf


async def test_mutation_without_csrf_header_is_rejected(alice: Client) -> None:
    del alice.headers["X-CSRF-Token"]
    response = await alice.post("/api/words", json={"headword": "cat", "translations": ["кот"]})
    assert response.status_code == 403
    alice.headers["X-CSRF-Token"] = "wrong"
    response = await alice.post("/api/words", json={"headword": "cat", "translations": ["кот"]})
    assert response.status_code == 403


async def test_non_ascii_csrf_header_is_rejected(alice: Client) -> None:
    del alice.headers["X-CSRF-Token"]
    response = await alice.post(
        "/api/words",
        json={"headword": "cat", "translations": ["кот"]},
        headers=[(b"X-CSRF-Token", b"\xff")],
    )
    assert response.status_code == 403
    assert response.json()["detail"] == "csrf_failed"
    assert (await alice.get("/api/words")).json() == []


async def test_logout_ends_session(alice: Client) -> None:
    response = await alice.post("/api/auth/logout")
    assert response.status_code == 204
    cookie = response.headers["set-cookie"]
    assert "lexicona_session=" in cookie
    assert "HttpOnly" in cookie
    assert "SameSite=lax" in cookie
    assert "Secure" not in cookie
    assert (await alice.get("/api/auth/me")).status_code == 401


async def test_logout_clears_a_secure_cookie_with_matching_attributes(
    app: FastAPI, anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    await create_user("secure")
    app.state.settings.cookie_secure = True
    logged = await anon.post("/api/auth/login", json={"login": "secure", "password": PASSWORD})
    assert logged.status_code == 200
    assert "Secure" in logged.headers["set-cookie"]
    # httpx does not store a Secure cookie for an http test origin, so send it explicitly.
    session_cookie = logged.headers["set-cookie"].split(";", 1)[0]
    logged_out = await anon.post(
        "/api/auth/logout",
        headers={"X-CSRF-Token": logged.json()["csrf_token"], "Cookie": session_cookie},
    )
    assert logged_out.status_code == 204
    cleared = logged_out.headers["set-cookie"].lower()
    assert "secure" in cleared
    assert "httponly" in cleared
    assert "samesite=lax" in cleared
    assert "max-age=0" in cleared
    assert (await anon.get("/api/auth/me", headers={"Cookie": session_cookie})).status_code == 401


async def test_update_difficulty(alice: Client) -> None:
    response = await alice.put("/api/auth/settings", json={"difficulty": "very_hard"})
    assert response.json()["difficulty"] == "very_hard"
    assert (await alice.get("/api/auth/me")).json()["user"]["difficulty"] == "very_hard"
    bad = await alice.put("/api/auth/settings", json={"difficulty": "cefr_b2"})
    assert bad.status_code == 422


SPEECH = {
    "en_locale": "en-AU",
    "en_voice_uri": None,
    "ru_voice_uri": "голос",
    "rate": 1,
    "auto_prompt": False,
    "speak_en": True,
    "speak_ru": False,
    "engine_en": "server",
    "engine_ru": "browser",
    # A Piper id saved before Kokoro stays valid, so the speech section is not dropped.
    "server_en_us": "en_US-lessac-high",
    "server_en_gb": None,
    "server_ru": None,
}
TRAINING = {
    "mode": "input",
    "direction": "ru_en",
    "purpose": "scheduled",
    "include_new": False,
    "size": 25,
    "tag_ids": [],
    "progress_min": 0,
    "progress_max": 100,
    "order": "created_asc",
    "shuffle": True,
}


async def test_overflowing_speech_rate_is_invalid_and_damaged_section_is_omitted(
    app: object, alice: Client
) -> None:
    from fastapi import FastAPI

    assert isinstance(app, FastAPI)
    bad_speech = {**SPEECH, "rate": 10**400}
    response = await alice.put("/api/auth/settings", json={"speech": bad_speech})
    assert response.status_code == 422
    assert response.headers["cache-control"] == "no-store"

    async with app.state.db.sessions() as db:
        user = await db.scalar(select(User).where(User.login == "alice"))
        assert user is not None
        user.preferences = {"speech": bad_speech, "training_auto_check": True}
        await db.commit()
    response = await alice.get("/api/auth/me")
    assert response.status_code == 200
    preferences = response.json()["user"]["preferences"]
    assert preferences["speech"] is None and preferences["training_auto_check"] is True


@pytest.mark.parametrize(
    ("locale", "us", "gb"),
    [("en-US", "old voice", None), ("en-GB", None, "old voice"), ("en-AU", None, None)],
)
async def test_speech_saves_regional_voices_and_seeds_legacy_voice(
    alice: Client, bob: Client, locale: str, us: str | None, gb: str | None
) -> None:
    legacy = {**SPEECH, "en_locale": locale, "en_voice_uri": "old voice"}
    path = "/api/auth/settings"
    response = await alice.put(path, json={"speech": legacy})
    assert response.status_code == 200
    assert response.json()["preferences"]["speech"] == {
        **legacy,
        "en_us_voice_uri": us,
        "en_gb_voice_uri": gb,
        "engine_en_us": "server",
        "engine_en_gb": "server",
    }

    selected = {
        **legacy,
        "en_us_voice_uri": "American",
        "en_gb_voice_uri": "British",
        "engine_en_us": "browser",
        "engine_en_gb": "server",
        "engine_ru": "server",
    }
    response = await alice.put(path, json={"speech": selected})
    assert response.status_code == 200
    assert response.json()["preferences"]["speech"] == selected

    cleared = {**selected, "en_us_voice_uri": None, "en_gb_voice_uri": None}
    response = await alice.put(path, json={"speech": cleared})
    assert response.status_code == 200
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"]["speech"] == cleared
    assert (await bob.get("/api/auth/me")).json()["user"]["preferences"]["speech"] is None

    invalid = await alice.put(path, json={"speech": {**cleared, "engine_en_gb": None}})
    assert invalid.status_code == 422
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"]["speech"] == cleared


async def test_preferences_merge_per_account(alice: Client, bob: Client, app: object) -> None:
    from fastapi import FastAPI
    from sqlalchemy import update

    from lexicona.infrastructure.models import User

    assert isinstance(app, FastAPI)
    saved = await alice.put("/api/auth/settings", json={"speech": SPEECH})
    assert saved.status_code == 200
    body = saved.json()
    assert body["difficulty"] == "medium"
    assert body["preferences"]["speech"]["en_locale"] == "en-AU"
    assert body["preferences"]["speech"]["rate"] == 1
    assert body["preferences"]["training"] is None
    assert (await bob.get("/api/auth/me")).json()["user"]["preferences"] == {
        "training": None,
        "speech": None,
        "training_auto_advance": False,
        "training_auto_check": False,
        "training_auto_check_seconds": 2,
        "training_auto_mark_learned": False,
        "word_review_mode": False,
    }

    tagged = await add_word(alice, "bird", "птица", tags=["a", "b"])
    first, second = sorted(tag["id"] for tag in tagged["tags"])
    training = {**TRAINING, "tag_ids": [second, first, first]}
    trained = await alice.put("/api/auth/settings", json={"training": training})
    assert trained.status_code == 200
    prefs = trained.json()["preferences"]
    assert prefs["training"]["tag_ids"] == [first, second]
    assert prefs["training"]["mode"] == "input"
    assert prefs["speech"]["speak_ru"] is False
    assert trained.json()["difficulty"] == "medium"

    leveled = await alice.put("/api/auth/settings", json={"difficulty": "hard"})
    assert leveled.json()["difficulty"] == "hard"
    assert leveled.json()["preferences"]["training"]["size"] == 25
    assert leveled.json()["preferences"]["speech"]["en_locale"] == "en-AU"

    assert (await alice.put("/api/auth/settings", json={})).status_code == 422
    assert (await alice.put("/api/auth/settings", json={"difficulty": None})).status_code == 422
    assert (
        await alice.put("/api/auth/settings", json={"difficulty": "easy", "theme": "dark"})
    ).status_code == 422
    matching = {**TRAINING, "mode": "matching", "direction": "ru_en"}
    assert (await alice.put("/api/auth/settings", json={"training": matching})).status_code == 422
    assert (
        await alice.put("/api/auth/settings", json={"speech": {**SPEECH, "rate": 2}})
    ).status_code == 422
    assert (
        await alice.put("/api/auth/settings", json={"speech": {**SPEECH, "en_voice_uri": ""}})
    ).status_code == 422
    kept = (await alice.get("/api/auth/me")).json()["user"]
    assert kept["difficulty"] == "hard"
    assert kept["preferences"]["training"]["direction"] == "ru_en"
    assert kept["preferences"]["training"]["include_learned"] is False
    assert kept["preferences"]["speech"]["rate"] == 1
    learned = await alice.put(
        "/api/auth/settings", json={"training": {**training, "include_learned": True}}
    )
    assert learned.status_code == 200
    assert learned.json()["preferences"]["training"]["include_learned"] is True
    assert (
        await alice.put(
            "/api/auth/settings", json={"training": {**TRAINING, "include_learned": "yes"}}
        )
    ).status_code == 422
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"]["training"][
        "include_learned"
    ] is True

    cleared = await alice.put("/api/auth/settings", json={"training": None})
    assert cleared.status_code == 200
    assert cleared.json()["preferences"]["training"] is None
    assert cleared.json()["preferences"]["speech"]["engine_en"] == "server"

    database = app.state.db
    async with database.sessions() as db:
        await db.execute(
            update(User)
            .where(User.login == "alice")
            .values(preferences={"training": TRAINING, "speech": SPEECH})
        )
        await db.commit()
    legacy = (await alice.get("/api/auth/me")).json()["user"]["preferences"]["training"]
    assert legacy["mode"] == "input" and legacy["include_learned"] is False

    async with database.sessions() as db:
        await db.execute(
            update(User)
            .where(User.login == "alice")
            .values(preferences={"training": {"mode": "nope"}, "speech": SPEECH, "extra": 1})
        )
        await db.commit()
    damaged = await alice.get("/api/auth/me")
    assert damaged.status_code == 200
    assert damaged.json()["user"]["preferences"]["training"] is None
    assert damaged.json()["user"]["preferences"]["speech"]["en_locale"] == "en-AU"
    restored = await alice.put(
        "/api/auth/settings", json={"speech": {**SPEECH, "en_locale": "en-GB"}}
    )
    assert restored.status_code == 200
    assert restored.json()["preferences"]["training"] is None
    assert restored.json()["preferences"]["speech"]["en_locale"] == "en-GB"


async def test_word_review_mode_is_strict_and_persists_per_account(
    alice: Client, bob: Client
) -> None:
    path = "/api/auth/settings"
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"][
        "word_review_mode"
    ] is False
    saved = await alice.put(path, json={"word_review_mode": True})
    assert saved.status_code == 200
    assert saved.json()["preferences"]["word_review_mode"] is True
    assert (await alice.put(path, json={"word_review_mode": None})).status_code == 422
    assert (await alice.put(path, json={"word_review_mode": "true"})).status_code == 422
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"][
        "word_review_mode"
    ] is True
    assert (await bob.get("/api/auth/me")).json()["user"]["preferences"][
        "word_review_mode"
    ] is False
    disabled = await alice.put(path, json={"word_review_mode": False})
    assert disabled.status_code == 200
    assert disabled.json()["preferences"]["word_review_mode"] is False


async def test_overlapping_preference_writes_keep_both_sections(alice: Client) -> None:
    import asyncio

    from lexicona.interfaces.http.routers import auth as auth_router

    started = asyncio.Event()
    release = asyncio.Event()
    entered = 0
    word = await add_word(alice, "bird", "птица", tags=["study"])
    tag_id = word["tags"][0]["id"]

    async def hold() -> None:
        nonlocal entered
        entered += 1
        if entered == 1:
            started.set()
            await release.wait()

    auth_router.preference_write_gate = hold
    try:
        speech_task = asyncio.create_task(alice.put("/api/auth/settings", json={"speech": SPEECH}))
        await asyncio.wait_for(started.wait(), timeout=2)
        trained = await alice.put(
            "/api/auth/settings", json={"training": {**TRAINING, "tag_ids": [tag_id]}}
        )
        assert trained.status_code == 200
        assert trained.json()["preferences"]["training"]["mode"] == "input"
        assert trained.json()["preferences"]["speech"] is None
        release.set()
        speech = await asyncio.wait_for(speech_task, timeout=2)
    finally:
        release.set()
        auth_router.preference_write_gate = None

    assert speech.status_code == 200
    assert speech.json()["preferences"]["speech"]["en_locale"] == "en-AU"
    assert speech.json()["preferences"]["training"]["tag_ids"] == [tag_id]
    assert speech.json()["difficulty"] == "medium"
    saved = (await alice.get("/api/auth/me")).json()["user"]
    assert saved["preferences"]["speech"]["en_locale"] == "en-AU"
    assert saved["preferences"]["training"]["mode"] == "input"
    assert saved["difficulty"] == "medium"


async def test_section_write_keeps_a_concurrent_difficulty(alice: Client) -> None:
    import asyncio

    from lexicona.interfaces.http.routers import auth as auth_router

    started = asyncio.Event()
    release = asyncio.Event()
    entered = 0

    async def hold() -> None:
        nonlocal entered
        entered += 1
        if entered == 1:
            started.set()
            await release.wait()

    auth_router.preference_write_gate = hold
    try:
        speech_task = asyncio.create_task(alice.put("/api/auth/settings", json={"speech": SPEECH}))
        await asyncio.wait_for(started.wait(), timeout=2)
        leveled = await alice.put("/api/auth/settings", json={"difficulty": "hard"})
        assert leveled.status_code == 200
        assert leveled.json()["difficulty"] == "hard"
        release.set()
        speech = await asyncio.wait_for(speech_task, timeout=2)
    finally:
        release.set()
        auth_router.preference_write_gate = None

    assert speech.status_code == 200
    assert speech.json()["difficulty"] == "hard"
    assert speech.json()["preferences"]["speech"]["en_locale"] == "en-AU"
    saved = (await alice.get("/api/auth/me")).json()["user"]
    assert saved["difficulty"] == "hard"
    assert saved["preferences"]["speech"]["en_locale"] == "en-AU"
