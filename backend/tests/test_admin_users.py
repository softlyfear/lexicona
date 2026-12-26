import asyncio
from argparse import Namespace
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI, Request
from pydantic import SecretStr
from sqlalchemy import delete, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.cli import _run
from lexicona.infrastructure import translation
from lexicona.infrastructure.models import (
    AdminAccountAudit,
    ApplicationSettings,
    AuthSession,
    Tag,
    User,
)
from lexicona.infrastructure.password_vault import PasswordVault
from lexicona.infrastructure.security import hash_password_limited, verify_password_limited
from lexicona.interfaces.http.deps import Auth, CurrentAuth, Db
from lexicona.interfaces.http.routers import admin as admin_router
from lexicona.interfaces.http.routers import auth as auth_router
from lexicona.main import create_app
from tests.conftest import PASSWORD, Client, _client, add_word
from tests.test_auth import SPEECH, TRAINING
from tests.test_registration import _register

PATH = "/api/admin/users"
OPERATOR = "fixture_operator"
MEMBER = "fixture_member"
NEW_PASSWORD = "another fixture password"
PASSWORD_BODY = {"current_password": PASSWORD, "new_password": NEW_PASSWORD}
ADMIN_PASSWORD_BODY = {"new_password": NEW_PASSWORD}


@pytest.fixture
async def admin(app: FastAPI, create_user: Callable[..., Awaitable[User]]) -> AsyncIterator[Client]:
    await create_user(OPERATOR, admin=True)
    async with _client(app) as client:
        await client.login(OPERATOR)
        yield client


async def test_guest_and_member_cannot_list_or_change_accounts(anon: Client, alice: Client) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    for client, expected in ((anon, 401), (alice, 403)):
        listed = await client.get(PATH)
        changed = await client.patch(f"{PATH}/{user_id}", json={"is_blocked": True})
        for response in (listed, changed):
            assert response.status_code == expected
            assert response.headers["cache-control"] == "no-store"
    assert (await alice.get("/api/auth/me")).status_code == 200


async def test_account_list_exposes_only_account_metadata(
    app: FastAPI, admin: Client, alice: Client
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    admin_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    word = await add_word(alice, "dictionary entry", "слово")
    async with app.state.db.sessions() as db:
        await db.execute(
            update(User).where(User.id == user_id).values(display_name="Member", is_blocked=True)
        )
        await db.commit()
    listed = await admin.get(PATH)
    assert listed.status_code == 200
    assert listed.headers["cache-control"] == "no-store"
    assert listed.json() == [
        {
            "id": user_id,
            "login": "alice",
            "display_name": "Member",
            "is_admin": False,
            "is_blocked": True,
            "ai_translation_enabled": False,
            "ai_translation_override": None,
            "difficulty": "medium",
        },
        {
            "id": admin_id,
            "login": OPERATOR,
            "display_name": None,
            "is_admin": True,
            "is_blocked": False,
            "ai_translation_enabled": False,
            "ai_translation_override": None,
            "difficulty": "medium",
        },
    ]
    assert (await admin.get(f"/api/words/{word['id']}")).status_code == 404
    # Even a session row that still exists for a blocked account is rejected.
    assert (await alice.get("/api/auth/me")).status_code == 401


async def test_patch_requires_csrf_origin_and_only_a_boolean_block_flag(
    admin: Client, alice: Client
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{user_id}"
    csrf = admin.headers.pop("X-CSRF-Token")
    for headers in (
        {},
        {"X-CSRF-Token": "invalid"},
        {"X-CSRF-Token": csrf, "Origin": "https://example.com"},
        {"X-CSRF-Token": csrf, "Origin": "null"},
        {"X-CSRF-Token": csrf, "Sec-Fetch-Site": "same-site"},
    ):
        response = await admin.patch(path, json={"is_blocked": True}, headers=headers)
        assert response.status_code == 403
        assert response.json() == {"detail": "csrf_failed"}
    admin.headers["X-CSRF-Token"] = csrf
    for payload in ({}, {"is_blocked": "true"}, {"is_blocked": True, "is_admin": True}):
        assert (await admin.patch(path, json=payload)).status_code == 422
    assert (await alice.get("/api/auth/me")).status_code == 200


async def test_patch_rejects_missing_account_and_all_admin_targets(
    admin: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    self_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    other_admin = await create_user("fixture_other_operator", admin=True)
    assert (await admin.patch(f"{PATH}/missing", json={"is_blocked": True})).status_code == 404
    for target_id in (self_id, other_admin.id):
        for requested in (True, False):
            response = await admin.patch(f"{PATH}/{target_id}", json={"is_blocked": requested})
            assert response.status_code == 409
    assert (await admin.get(PATH)).status_code == 200


async def test_ai_translation_grant_is_explicit_isolated_and_revocable(
    app: FastAPI, admin: Client, alice: Client, bob: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    actor = (await admin.get("/api/auth/me")).json()["user"]
    target = (await alice.get("/api/auth/me")).json()["user"]
    path = f"{PATH}/{target['id']}/ai-translation"
    payload = {"ai_translation_override": True}
    endpoint = "/api/dictionary/translations"
    phrase = {"headword": "apple"}
    app.state.settings.openrouter_api_key = SecretStr("fake")
    seen = []

    def generate(_settings: object, text: str) -> list[str]:
        seen.append(text)
        return ["яблоко"]

    monkeypatch.setattr(translation, "generate_translations", generate)
    for client in (admin, alice, bob):
        forbidden = await client.post(endpoint, json=phrase)
        assert forbidden.status_code == 403
        assert forbidden.json() == {"detail": "ai_translation_disabled"}
        assert forbidden.headers["cache-control"] == "no-store"
    assert not actor["ai_translation_enabled"] and not target["ai_translation_enabled"]
    assert seen == []

    grant = await admin.patch(path, json=payload, headers={"Origin": "http://test"})
    assert grant.status_code == 200 and grant.json()["ai_translation_enabled"] is True
    assert grant.json()["ai_translation_override"] is True
    assert grant.headers["cache-control"] == "no-store"
    assert (await admin.patch(path, json=payload)).status_code == 200
    assert (await alice.get("/api/auth/me")).json()["user"]["ai_translation_enabled"] is True
    assert (await alice.login("alice"))["user"]["ai_translation_enabled"] is True
    settings = await alice.put("/api/auth/settings", json={"difficulty": "hard"})
    assert settings.status_code == 200 and settings.json()["ai_translation_enabled"] is True
    assert (await alice.post(endpoint, json=phrase)).status_code == 200
    assert (await bob.post(endpoint, json=phrase)).status_code == 403
    assert (await admin.post(endpoint, json=phrase)).status_code == 403
    assert seen == ["apple"]

    revoked = await admin.patch(path, json={"ai_translation_override": False})
    assert revoked.status_code == 200 and revoked.json()["ai_translation_enabled"] is False
    assert (await alice.post(endpoint, json=phrase)).status_code == 403
    assert seen == ["apple"]
    own = await admin.patch(f"{PATH}/{actor['id']}/ai-translation", json=payload)
    assert own.status_code == 200 and own.json()["ai_translation_enabled"] is True
    assert (await admin.post(endpoint, json=phrase)).status_code == 200
    async with app.state.db.sessions() as db:
        rows = (
            await db.scalars(select(AdminAccountAudit).order_by(AdminAccountAudit.created_at))
        ).all()
        assert [(row.actor_id, row.target_id, row.action) for row in rows] == [
            (actor["id"], target["id"], "ai_translation_grant"),
            (actor["id"], target["id"], "ai_translation_revoke"),
            (actor["id"], actor["id"], "ai_translation_grant"),
        ]


async def test_global_ai_translation_default_keeps_overrides_and_new_users_inherit(
    app: FastAPI,
    admin: Client,
    alice: Client,
    bob: Client,
    anon: Client,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    default_path = f"{PATH}/defaults/ai-translation"
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    alice_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    bob_id = (await bob.get("/api/auth/me")).json()["user"]["id"]
    alice_path = f"{PATH}/{alice_id}/ai-translation"
    bob_path = f"{PATH}/{bob_id}/ai-translation"
    app.state.settings.dictionary_path = tmp_path / "missing.sqlite3"
    app.state.settings.openrouter_api_key = SecretStr("fake")
    seen = []

    def translate(*args: str) -> translation.MachineTranslation:
        seen.append(args[2])
        return translation.MachineTranslation("openrouter", "яблоко", transcription="/æ/")

    monkeypatch.setattr(translation, "translate_openrouter", translate)
    assert (await admin.get(default_path)).json() == {"ai_translation_enabled": False}
    off = await admin.patch(alice_path, json={"ai_translation_override": False})
    assert off.status_code == 200 and off.json()["ai_translation_override"] is False
    on = await admin.patch(default_path, json={"ai_translation_enabled": True})
    assert on.status_code == 200 and on.json() == {"ai_translation_enabled": True}
    assert on.headers["cache-control"] == "no-store"
    for client, expected in ((alice, 503), (bob, 200)):
        lookup = await client.post("/api/dictionary/lookup", json={"headword": "apple"})
        assert lookup.status_code == expected
    assert seen == ["apple"]

    assert (await _register(anon)).status_code == 201
    newcomer = (await anon.login("new_user"))["user"]
    assert newcomer["ai_translation_enabled"] is True
    changed = await anon.post("/api/auth/change-password", json=PASSWORD_BODY)
    assert changed.status_code == 200 and changed.json()["user"]["ai_translation_enabled"] is True
    async with app.state.db.sessions() as db:
        created = await db.get(User, newcomer["id"])
        assert created is not None and created.ai_translation_override is None

    forced = await admin.patch(bob_path, json={"ai_translation_override": True})
    assert forced.status_code == 200 and forced.json()["ai_translation_override"] is True
    default_off = await admin.patch(default_path, json={"ai_translation_enabled": False})
    assert default_off.status_code == 200 and default_off.json()["ai_translation_enabled"] is False
    by_id = {row["id"]: row for row in (await admin.get(PATH)).json()}
    for user_id, override, enabled in (
        (alice_id, False, False),
        (bob_id, True, True),
        (newcomer["id"], None, False),
    ):
        assert by_id[user_id]["ai_translation_override"] is override
        assert by_id[user_id]["ai_translation_enabled"] is enabled
    reset = await admin.patch(bob_path, json={"ai_translation_override": None})
    assert reset.status_code == 200
    assert reset.json()["ai_translation_override"] is None
    assert reset.json()["ai_translation_enabled"] is False
    assert (await bob.get("/api/auth/me")).json()["user"]["ai_translation_enabled"] is False

    restarted = create_app(app.state.settings)
    try:
        async with _client(restarted) as client:
            client.cookies.update(admin.cookies)
            assert (await client.get(default_path)).json() == {"ai_translation_enabled": False}
        async with restarted.state.db.sessions() as db:
            defaults = await db.get(ApplicationSettings, 1)
            assert defaults is not None and defaults.ai_translation_enabled is False
            audit = await db.scalars(
                select(AdminAccountAudit).order_by(AdminAccountAudit.created_at)
            )
            assert [(row.actor_id, row.target_id, row.action) for row in audit] == [
                (actor_id, alice_id, "ai_translation_revoke"),
                (actor_id, None, "ai_translation_default_on"),
                (actor_id, bob_id, "ai_translation_grant"),
                (actor_id, None, "ai_translation_default_off"),
                (actor_id, bob_id, "ai_translation_inherit"),
            ]
    finally:
        await restarted.state.db.dispose()


async def test_global_ai_translation_default_requires_admin_csrf_origin_and_strict_bool(
    admin: Client, alice: Client, anon: Client
) -> None:
    path = f"{PATH}/defaults/ai-translation"
    payload = {"ai_translation_enabled": True}
    for client, status in ((anon, 401), (alice, 403)):
        assert (await client.get(path)).status_code == status
        assert (await client.patch(path, json=payload)).status_code == status
    admin.headers.pop("X-CSRF-Token")
    for headers in ({}, {"X-CSRF-Token": admin.csrf, "Origin": "https://example.com"}):
        assert (await admin.patch(path, json=payload, headers=headers)).status_code == 403
    admin.headers["X-CSRF-Token"] = admin.csrf
    for invalid in (
        {},
        {"ai_translation_enabled": "true"},
        {"ai_translation_enabled": 1},
        {"ai_translation_enabled": None},
        {**payload, "ai_translation_override": None},
    ):
        assert (await admin.patch(path, json=invalid)).status_code == 422
    assert (await admin.get(path)).json() == {"ai_translation_enabled": False}


async def test_ai_translation_patch_requires_live_admin_csrf_origin_and_strict_bool(
    app: FastAPI, admin: Client, alice: Client, anon: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/ai-translation"
    payload = {"ai_translation_override": True}
    assert (await anon.patch(path, json=payload)).status_code == 401
    assert (await alice.patch(path, json=payload)).status_code == 403
    assert (await admin.patch(f"{PATH}/missing/ai-translation", json=payload)).status_code == 404
    admin.headers.pop("X-CSRF-Token")
    for headers in ({}, {"X-CSRF-Token": admin.csrf, "Origin": "https://example.com"}):
        result = await admin.patch(path, json=payload, headers=headers)
        assert result.status_code == 403 and result.json() == {"detail": "csrf_failed"}
    admin.headers["X-CSRF-Token"] = admin.csrf
    for invalid in (
        {},
        {"ai_translation_override": "true"},
        {"ai_translation_override": 1},
        {"ai_translation_enabled": True},
        {**payload, "user_id": target_id},
    ):
        assert (await admin.patch(path, json=invalid)).status_code == 422
    assert (await alice.put("/api/auth/settings", json=payload)).status_code == 422

    # Demotion just before acquiring the writer lock; preflight alone still sees admin.
    original_begin = admin_router._account_write

    @asynccontextmanager
    async def demote_before_write(request: Request, db: Db) -> AsyncIterator[Auth]:
        async with app.state.db.sessions() as other:
            await other.execute(update(User).where(User.id == actor_id).values(is_admin=False))
            await other.commit()
        async with original_begin(request, db) as auth:
            yield auth

    monkeypatch.setattr(admin_router, "_account_write", demote_before_write)
    result = await admin.patch(path, json=payload)
    assert result.status_code == 403 and result.json() == {"detail": "admin_required"}
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AdminAccountAudit.id)) is None
        assert (
            await db.scalar(select(User.ai_translation_override).where(User.id == target_id))
            is None
        )


async def test_block_revokes_all_sessions_without_removing_data(
    app: FastAPI, admin: Client, alice: Client
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{user_id}"
    word = await add_word(alice, "dictionary entry", "слово")
    async with _client(app) as other_session, _client(app) as fresh:
        await other_session.login("alice")
        blocked = await admin.patch(
            path, json={"is_blocked": True}, headers={"Origin": "http://test"}
        )
        assert blocked.status_code == 200
        assert blocked.headers["cache-control"] == "no-store"
        assert blocked.json() == {
            "id": user_id,
            "login": "alice",
            "display_name": None,
            "is_admin": False,
            "is_blocked": True,
            "ai_translation_enabled": False,
            "ai_translation_override": None,
            "difficulty": "medium",
        }
        for client in (alice, other_session):
            assert (await client.get("/api/words")).status_code == 401
        refused = await fresh.post("/api/auth/login", json={"login": "alice", "password": PASSWORD})
        unknown = await fresh.post(
            "/api/auth/login", json={"login": "missing", "password": PASSWORD}
        )
        assert refused.status_code == unknown.status_code == 401
        assert refused.json() == unknown.json()
        assert "set-cookie" not in refused.headers

        unblocked = await admin.patch(path, json={"is_blocked": False})
        assert unblocked.status_code == 200
        assert unblocked.json() == {**blocked.json(), "is_blocked": False}
        for client in (alice, other_session):
            assert (await client.get("/api/auth/me")).status_code == 401
        await fresh.login("alice")
        assert (await fresh.get(f"/api/words/{word['id']}")).status_code == 200


async def test_login_rechecks_block_after_password_verification(
    app: FastAPI, admin: Client, anon: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]

    async def verify_and_block(encoded: str | None, password: str) -> bool:
        verified = await verify_password_limited(encoded, password)
        assert verified
        blocked = await admin.patch(f"{PATH}/{user_id}", json={"is_blocked": True})
        assert blocked.status_code == 200
        return verified

    monkeypatch.setattr(auth_router, "verify_password_limited", verify_and_block)
    login = await anon.post("/api/auth/login", json={"login": "alice", "password": PASSWORD})
    assert login.status_code == 401
    assert "set-cookie" not in login.headers
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AuthSession.id).where(AuthSession.user_id == user_id)) is None


async def test_block_reports_writer_contention_without_revoking_session(
    app: FastAPI, admin: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    execute = AsyncSession.execute

    async def short_timeout(db: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            await execute(db, text("PRAGMA busy_timeout=1"))
        return await execute(db, statement, *args, **kwargs)

    async with app.state.db.sessions() as writer:
        await writer.execute(text("BEGIN IMMEDIATE"))
        monkeypatch.setattr(AsyncSession, "execute", short_timeout)
        response = await admin.patch(f"{PATH}/{user_id}", json={"is_blocked": True})
    assert response.status_code == 503
    assert response.json() == {"detail": "database_busy"}
    assert response.headers["cache-control"] == "no-store"
    assert (await alice.get("/api/auth/me")).status_code == 200


async def test_settings_write_rechecks_session_after_block(
    admin: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    member = (await alice.get("/api/auth/me")).json()["user"]
    path = f"{PATH}/{member['id']}"
    before = (await admin.get(f"{path}/preferences")).json()

    async def block_before_write() -> None:
        assert (await admin.patch(path, json={"is_blocked": True})).status_code == 200

    monkeypatch.setattr(auth_router, "preference_write_gate", block_before_write)
    response = await alice.put(
        "/api/auth/settings", json={"word_review_mode": True, "difficulty": "hard"}
    )
    assert response.status_code == 401
    assert response.json() == {"detail": "not_authenticated"}
    assert response.headers["cache-control"] == "no-store"
    assert (await admin.get(f"{path}/preferences")).json() == before
    accounts = (await admin.get(PATH)).json()
    account = next(row for row in accounts if row["id"] == member["id"])
    assert account["difficulty"] == member["difficulty"]


async def test_block_rolls_back_if_session_revocation_fails(
    app: FastAPI, admin: Client, alice: Client
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    async with app.state.db.sessions() as db:
        await db.execute(
            text(
                "CREATE TRIGGER reject_revocation BEFORE DELETE ON auth_sessions "
                "BEGIN SELECT RAISE(ABORT, 'revocation failure'); END"
            )
        )
        await db.commit()

    response = await admin.patch(f"{PATH}/{user_id}", json={"is_blocked": True})
    assert response.status_code == 500
    assert response.json() == {"detail": "admin_account_database_error"}
    assert response.headers["cache-control"] == "no-store"
    assert (await alice.get("/api/auth/me")).status_code == 200
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(User.is_blocked).where(User.id == user_id)) is False


@pytest.mark.parametrize(("change", "expected"), [("role", 403), ("session", 401), ("csrf", 403)])
@pytest.mark.parametrize(
    ("suffix", "payload"),
    [
        ("", {"is_blocked": True}),
        ("/profile", {"display_name": "Stale edit"}),
        ("/preferences", {"revision": 0, "training_auto_check": True}),
    ],
)
async def test_patch_rechecks_admin_session_after_initial_authorization(
    app: FastAPI,
    admin: Client,
    create_user: Callable[..., Awaitable[User]],
    change: str,
    expected: int,
    suffix: str,
    payload: dict[str, object],
) -> None:
    member = await create_user(MEMBER)
    await create_user("fixture_successor")
    admin_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    checked, proceed = asyncio.Event(), asyncio.Event()

    async def pause_after_admin_check(auth: CurrentAuth) -> None:
        await admin_router.require_admin(auth)
        checked.set()
        await proceed.wait()

    app.dependency_overrides[admin_router.require_admin] = pause_after_admin_check
    changing = asyncio.create_task(admin.patch(f"{PATH}/{member.id}{suffix}", json=payload))
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        if change == "role":
            await _run(Namespace(command="set-admin", login="fixture_successor"), app.state.db)
        else:
            async with app.state.db.sessions() as db:
                if change == "session":
                    await db.execute(delete(AuthSession).where(AuthSession.user_id == admin_id))
                else:
                    await db.execute(
                        update(AuthSession)
                        .where(AuthSession.user_id == admin_id)
                        .values(csrf_token="rotated fixture")
                    )
                await db.commit()
    finally:
        proceed.set()
        await asyncio.wait_for(changing, timeout=5)
        app.dependency_overrides.clear()
    assert changing.result().status_code == expected
    if change == "csrf":
        assert changing.result().json() == {"detail": "csrf_failed"}
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(User.is_blocked).where(User.id == member.id)) is False
        assert await db.scalar(select(User.display_name).where(User.id == member.id)) is None
        assert await db.scalar(select(User.preferences_revision).where(User.id == member.id)) == 0
        assert await db.scalar(select(AdminAccountAudit.id)) is None


async def test_list_accounts_uses_the_same_snapshot_as_admin_authorization(
    app: FastAPI,
    admin: Client,
    create_user: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    successor = await create_user("fixture_successor")
    expected = (await admin.get(PATH)).json()
    checked, proceed = asyncio.Event(), asyncio.Event()
    require_admin = admin_router.require_admin

    async def pause_after_admin_check(auth: CurrentAuth) -> None:
        await require_admin(auth)
        checked.set()
        await proceed.wait()

    monkeypatch.setitem(app.dependency_overrides, require_admin, pause_after_admin_check)
    monkeypatch.setattr(admin_router, "require_admin", pause_after_admin_check)
    listing = asyncio.create_task(admin.get(PATH))
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        await _run(Namespace(command="set-admin", login=successor.login), app.state.db)
        await create_user("fixture_later_member")
    finally:
        proceed.set()
        response = await asyncio.wait_for(listing, timeout=5)

    assert response.status_code == 200
    assert response.json() == expected
    assert (await admin.get(PATH)).status_code == 403


async def test_set_admin_requires_an_existing_exact_unblocked_login(
    app: FastAPI, admin: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    candidate = await create_user("fixture_candidate")
    blocked = await create_user("fixture_blocked")
    legacy_admin = await create_user("fixture_second_operator", admin=True)
    database = app.state.db
    async with database.sessions() as db:
        await db.execute(
            update(User).where(User.id == candidate.id).values(login_case_insensitive=True)
        )
        await db.execute(update(User).where(User.id == blocked.id).values(is_blocked=True))
        await db.commit()

    for login, message in (
        ("fixture_missing", "not found"),
        ("Fixture_Candidate", "not found"),
        (blocked.login, "is blocked"),
    ):
        with pytest.raises(SystemExit, match=message):
            await _run(Namespace(command="set-admin", login=login), database)
        listed = await admin.get(PATH)
        assert {account["login"] for account in listed.json() if account["is_admin"]} == {
            OPERATOR,
            legacy_admin.login,
        }

    async with _client(app) as promoted:
        await promoted.login("Fixture_Candidate")
        assert (await promoted.get(PATH)).status_code == 403
        await _run(Namespace(command="set-admin", login=candidate.login), database)
        assert (await admin.get(PATH)).status_code == 403
        listed = await promoted.get(PATH)
        assert listed.status_code == 200
        assert {account["login"] for account in listed.json() if account["is_admin"]} == {
            candidate.login,
        }
        assert {account["login"] for account in listed.json()} == {
            OPERATOR,
            legacy_admin.login,
            candidate.login,
            blocked.login,
        }


async def test_profile_only_updates_explicit_fields(
    app: FastAPI, admin: Client, alice: Client, bob: Client
) -> None:
    user_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    admin_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{user_id}/profile"
    prefs = {"training_auto_advance": True}
    assert (await alice.put("/api/auth/settings", json=prefs)).status_code == 200
    before = (await admin.get(PATH)).json()
    before_user = next(row for row in before if row["id"] == user_id)
    async with app.state.db.sessions() as db:
        preferences = (
            await db.execute(
                select(User.preferences, User.preferences_revision).where(User.id == user_id)
            )
        ).one()

    named = await admin.patch(
        path, json={"display_name": "  Имя  "}, headers={"Origin": "http://test"}
    )
    assert named.status_code == 200
    assert named.headers["cache-control"] == "no-store"
    assert named.json() == {**before_user, "display_name": "Имя"}
    for level in ("very_easy", "easy", "medium", "hard", "very_hard"):
        changed = await admin.patch(path, json={"difficulty": level})
        assert changed.status_code == 200
        assert changed.json() == {**named.json(), "difficulty": level}
    cleared = await admin.patch(path, json={"display_name": None, "difficulty": "hard"})
    assert cleared.status_code == 200
    assert cleared.json() == {**before_user, "difficulty": "hard"}
    assert (await admin.get(PATH)).json() == [
        cleared.json() if row["id"] == user_id else row for row in before
    ]
    assert (await alice.get("/api/auth/me")).json()["user"]["difficulty"] == "hard"
    assert (await bob.get("/api/auth/me")).json()["user"]["difficulty"] == "medium"
    async with app.state.db.sessions() as db:
        assert (
            await db.execute(
                select(User.preferences, User.preferences_revision).where(User.id == user_id)
            )
        ).one() == preferences
        events = (
            await db.execute(
                select(
                    AdminAccountAudit.actor_id,
                    AdminAccountAudit.target_id,
                    AdminAccountAudit.action,
                )
            )
        ).all()
        assert events == [(admin_id, user_id, "profile_update")] * 7


@pytest.mark.parametrize("password", [False, True])
async def test_account_edit_requires_admin_csrf_and_same_origin(
    admin: Client, alice: Client, anon: Client, password: bool
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    method, action = ("POST", "password") if password else ("PATCH", "profile")
    path = f"{PATH}/{target_id}/{action}"
    payload = ADMIN_PASSWORD_BODY if password else {"display_name": "Should not change"}
    for client, status in ((anon, 401), (alice, 403)):
        response = await client.request(method, path, json=payload)
        assert response.status_code == status
        assert response.headers["cache-control"] == "no-store"

    csrf = admin.headers.pop("X-CSRF-Token")
    for headers in (
        {},
        {"X-CSRF-Token": "invalid"},
        {"X-CSRF-Token": csrf, "Origin": "https://example.com"},
        {"X-CSRF-Token": csrf, "Origin": "null"},
        {"X-CSRF-Token": csrf, "Sec-Fetch-Site": "same-site"},
    ):
        response = await admin.request(method, path, json=payload, headers=headers)
        assert response.status_code == 403
        assert response.json() == {"detail": "csrf_failed"}
    admin.headers["X-CSRF-Token"] = csrf
    response = await admin.request(method, f"{PATH}/missing/{action}", json=payload)
    assert response.status_code == 404
    assert response.json() == {"detail": "user_not_found"}


async def test_preferences_require_admin_csrf_and_same_origin(
    admin: Client, alice: Client, bob: Client, anon: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    payload = {"revision": 0, "training_auto_advance": True}
    for client, expected in ((anon, 401), (alice, 403), (bob, 403)):
        for response in (await client.get(path), await client.patch(path, json=payload)):
            assert response.status_code == expected
            assert response.headers["cache-control"] == "no-store"
    response = await alice.put("/api/auth/settings", json={**payload, "user_id": target_id})
    assert response.status_code == 422

    csrf = admin.headers.pop("X-CSRF-Token")
    for headers in (
        {},
        {"X-CSRF-Token": "invalid"},
        {"X-CSRF-Token": csrf, "Origin": "https://example.com"},
        {"X-CSRF-Token": csrf, "Origin": "null"},
        {"X-CSRF-Token": csrf, "Sec-Fetch-Site": "same-site"},
    ):
        response = await admin.patch(path, json=payload, headers=headers)
        assert response.status_code == 403
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == {"detail": "csrf_failed"}
    admin.headers["X-CSRF-Token"] = csrf
    missing = f"{PATH}/missing/preferences"
    for response in (await admin.get(missing), await admin.patch(missing, json=payload)):
        assert response.status_code == 404
        assert response.json() == {"detail": "user_not_found"}
    assert (await admin.get(path)).json()["revision"] == 0


async def test_preferences_project_only_validated_data_and_reset_sections_independently(
    app: FastAPI, admin: Client, alice: Client, bob: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    speech = {
        **SPEECH,
        "en_us_voice_uri": "target US device voice",
        "en_gb_voice_uri": "target UK device voice",
        "engine_en_us": "browser",
        "engine_en_gb": "auto",
        "engine_ru": "server",
    }
    initial = await alice.put(
        "/api/auth/settings",
        json={
            "training": TRAINING,
            "speech": speech,
            "training_auto_check": True,
            "training_auto_check_seconds": 7,
            "training_auto_mark_learned": True,
        },
    )
    expected = initial.json()["preferences"]
    async with app.state.db.sessions() as db:
        await db.execute(
            update(User)
            .where(User.id == target_id)
            .values(preferences={**expected, "private_unrelated": "not for the API"})
        )
        await db.commit()
    before = await admin.get(path)
    assert before.status_code == 200
    assert before.headers["cache-control"] == "no-store"
    assert before.json() == {"revision": 1, "preferences": expected}

    changes: list[dict[str, object]] = [
        {"training": None, "training_auto_advance": True},
        {"speech": {**speech, "rate": 0.75}},
        {"speech": None},
        {"training_auto_check": False},
    ]
    for revision, change in enumerate(changes, start=1):
        changed = await admin.patch(
            path, json={"revision": revision, **change}, headers={"Origin": "http://test"}
        )
        assert changed.status_code == 200, changed.text
        assert changed.headers["cache-control"] == "no-store"
        expected.update(change)
        assert changed.json() == {"revision": revision + 1, "preferences": expected}
    assert (await admin.get(path)).json() == changed.json()
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"] == expected
    assert (await bob.get("/api/auth/me")).json()["user"]["preferences"][
        "training_auto_advance"
    ] is (False)
    assert (await admin.get("/api/auth/me")).json()["user"]["preferences"][
        "training_auto_check"
    ] is (False)
    async with app.state.db.sessions() as db:
        stored = await db.scalar(select(User.preferences).where(User.id == target_id))
        assert stored == {
            "private_unrelated": "not for the API",
            "training_auto_check": False,
            "training_auto_check_seconds": 7,
            "training_auto_advance": True,
            "training_auto_mark_learned": True,
            "word_review_mode": False,
        }
        events = (await db.scalars(select(AdminAccountAudit))).all()
        assert [(event.actor_id, event.target_id, event.action) for event in events] == [
            (actor_id, target_id, "preferences_update")
        ] * 4
        assert all(event.created_at.tzinfo is None for event in events)


async def test_preferences_reject_bad_payloads_without_echo_or_revision_change(
    admin: Client, alice: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    before = (await admin.get(path)).json()
    private = "private fixture data"
    bad_payloads: tuple[object, ...] = (
        None,
        [],
        {},
        {"training": None},
        {"revision": 0},
        *({"revision": invalid, "training": None} for invalid in ("0", 0.0, False, None, -1)),
        {"revision": 0, "training_auto_advance": None},
        {"revision": 0, "training_auto_check": "false"},
        {"revision": 0, "speech": {"en_voice_uri": private}},
        {"revision": 0, "speech": {**SPEECH, "private": private}},
        {"revision": 0, "training": {**TRAINING, "progress_min": 2, "progress_max": 1}},
        {"revision": 0, "training": {**TRAINING, "tag_ids": [private]}},
        {"revision": 0, "training": None, "preferences": private},
        {"revision": 0, "training": None, "difficulty": "hard"},
    )
    for body in bad_payloads:
        response = await admin.patch(path, json=body)
        assert response.status_code == 422, response.text
        assert response.headers["cache-control"] == "no-store"
        assert private not in response.text
    response = await admin.patch(
        path, content='{"revision":', headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422
    assert (await admin.get(path)).json() == before


async def test_preferences_validate_training_tags_of_selected_target(
    app: FastAPI, admin: Client, alice: Client, bob: Client
) -> None:
    alice_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    bob_id = (await bob.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{alice_id}/preferences"
    async with app.state.db.sessions() as db:
        db.add_all(
            [
                Tag(id=tag_id, owner_id=owner, name=tag_id, normalized_name=tag_id)
                for tag_id, owner in (("alice_a", alice_id), ("alice_b", alice_id), ("bob", bob_id))
            ]
        )
        await db.commit()
    for foreign_or_missing in ("bob", "missing"):
        invalid = await admin.patch(
            path,
            json={
                "revision": 0,
                "training": {**TRAINING, "tag_ids": ["alice_a", foreign_or_missing]},
                "training_auto_advance": True,
            },
        )
        assert invalid.status_code == 404
        assert invalid.json() == {"detail": "tag_not_found"}
    saved = await admin.patch(
        path,
        json={
            "revision": 0,
            "training": {**TRAINING, "tag_ids": ["alice_b", "alice_a", "alice_b"]},
        },
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["preferences"]["training"]["tag_ids"] == ["alice_a", "alice_b"]
    assert saved.json()["preferences"]["training_auto_advance"] is False
    assert (await admin.get(f"{PATH}/{bob_id}/preferences")).json()["revision"] == 0
    async with app.state.db.sessions() as db:
        assert (await db.scalars(select(AdminAccountAudit.action))).all() == ["preferences_update"]


async def test_preferences_patch_compares_live_revision_after_ordinary_write(
    app: FastAPI, admin: Client, alice: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    before = (await admin.get(path)).json()
    checked, proceed = asyncio.Event(), asyncio.Event()

    async def pause_after_admin_check(auth: CurrentAuth) -> None:
        await admin_router.require_admin(auth)
        checked.set()
        await proceed.wait()

    app.dependency_overrides[admin_router.require_admin] = pause_after_admin_check
    changing = asyncio.create_task(
        admin.patch(path, json={"revision": before["revision"], "training_auto_advance": True})
    )
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        ordinary = await alice.put("/api/auth/settings", json={"training_auto_check": True})
        assert ordinary.status_code == 200
    finally:
        proceed.set()
        response = await asyncio.wait_for(changing, timeout=5)
        app.dependency_overrides.clear()
    assert response.status_code == 412
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"detail": "preferences_changed"}
    assert (await admin.get(path)).json() == {
        "revision": before["revision"] + 1,
        "preferences": ordinary.json()["preferences"],
    }
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AdminAccountAudit.id)) is None


async def test_preferences_get_authorizes_and_projects_from_one_snapshot(
    app: FastAPI, admin: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    before = (await admin.get(path)).json()
    checked, proceed = asyncio.Event(), asyncio.Event()
    require_admin = admin_router.require_admin

    async def pause_after_admin_check(auth: CurrentAuth) -> None:
        await require_admin(auth)
        checked.set()
        await proceed.wait()

    monkeypatch.setattr(admin_router, "require_admin", pause_after_admin_check)
    reading = asyncio.create_task(admin.get(path))
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        ordinary = await alice.put("/api/auth/settings", json={"training_auto_check": True})
        assert ordinary.status_code == 200
    finally:
        proceed.set()
        response = await asyncio.wait_for(reading, timeout=5)
    assert response.status_code == 200
    assert response.json() == before
    assert (await admin.get(path)).json() == {
        "revision": before["revision"] + 1,
        "preferences": ordinary.json()["preferences"],
    }


async def test_stale_ordinary_write_merges_against_admin_preferences_edit(
    admin: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/preferences"
    read, proceed = asyncio.Event(), asyncio.Event()
    reads = 0

    async def hold_first_ordinary_write() -> None:
        nonlocal reads
        reads += 1
        if reads == 1:
            read.set()
            await proceed.wait()

    monkeypatch.setattr(auth_router, "preference_write_gate", hold_first_ordinary_write)
    writing = asyncio.create_task(
        alice.put("/api/auth/settings", json={"training_auto_check": True})
    )
    try:
        await asyncio.wait_for(read.wait(), timeout=5)
        changed = await admin.patch(path, json={"revision": 0, "training_auto_advance": True})
        assert changed.status_code == 200
        assert changed.json()["revision"] == 1
    finally:
        proceed.set()
        ordinary = await asyncio.wait_for(writing, timeout=5)
    assert ordinary.status_code == 200
    assert reads == 2
    assert (await admin.get(path)).json() == {
        "revision": 2,
        "preferences": {
            "training": None,
            "speech": None,
            "training_auto_advance": True,
            "training_auto_check": True,
            "training_auto_check_seconds": 2,
            "training_auto_mark_learned": False,
            "word_review_mode": False,
        },
    }


async def test_account_edit_validates_all_inputs_without_echoing_content(
    app: FastAPI, admin: Client, alice: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}"
    for body in (
        {},
        {"display_name": 10},
        {"display_name": " "},
        {"display_name": "x" * 81},
        {"difficulty": None},
        {"difficulty": "NORMAL"},
        {"difficulty": 3},
        {"difficulty": "medium", "preferences": {}},
        {"display_name": "Member", "is_admin": True},
    ):
        assert (await admin.patch(f"{path}/profile", json=body)).status_code == 422
    for payload in (
        {},
        {"current_password": PASSWORD},
        {"new_password": None},
        {"new_password": 123456789012},
        {"new_password": True},
        {"new_password": "private-11!"},
        {"new_password": NEW_PASSWORD * 10},
        {"new_password": NEW_PASSWORD, "current_password": PASSWORD},
        {"new_password": NEW_PASSWORD, "password_hash": "private fixture hash"},
    ):
        response = await admin.post(f"{path}/password", json=payload)
        assert response.status_code == 422
        assert response.headers["cache-control"] == "no-store"
        assert all(
            not value or value not in response.text
            for value in payload.values()
            if isinstance(value, str)
        )
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AdminAccountAudit.id)) is None


async def test_password_reset_protects_admins_before_argon2(
    admin: Client, create_user: Callable[..., Awaitable[User]], monkeypatch: pytest.MonkeyPatch
) -> None:
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    other_admin = await create_user("fixture_other_operator", admin=True)

    async def unexpected_hash(_password: str) -> str:
        raise AssertionError("ineligible target reached password hashing")

    monkeypatch.setattr(admin_router, "hash_password_limited", unexpected_hash)
    for target_id in (actor_id, other_admin.id):
        response = await admin.post(f"{PATH}/{target_id}/password", json=ADMIN_PASSWORD_BODY)
        assert response.status_code == 409
        assert response.json() == {"detail": "admin_protected"}
    missing = await admin.post(f"{PATH}/missing/password", json=ADMIN_PASSWORD_BODY)
    assert missing.status_code == 404
    assert missing.json() == {"detail": "user_not_found"}


async def test_admin_sets_an_argon2_password_and_revokes_only_target_sessions(
    app: FastAPI, admin: Client, alice: Client, bob: Client
) -> None:
    operator_password = "distinct operator fixture password"
    changed = await admin.post(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": operator_password},
    )
    assert changed.status_code == 200
    admin.headers["X-CSRF-Token"] = changed.json()["csrf_token"]
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/password"
    word = await add_word(alice, "dictionary entry", "слово")
    async with _client(app) as second, _client(app) as fresh:
        await second.login("alice")
        response = await admin.post(
            path,
            json=ADMIN_PASSWORD_BODY,
            headers={"Origin": "http://test"},
        )
        assert response.status_code == 204
        assert response.content == b""
        assert response.headers["cache-control"] == "no-store"
        assert "set-cookie" not in response.headers
        for client in (alice, second):
            assert (await client.get("/api/auth/me")).status_code == 401
        for client in (admin, bob):
            assert (await client.get("/api/auth/me")).status_code == 200
        assert (await bob.get(f"/api/words/{word['id']}")).status_code == 404
        assert (
            await fresh.post("/api/auth/login", json={"login": "alice", "password": PASSWORD})
        ).status_code == 401
        await fresh.login("alice", NEW_PASSWORD)
        assert (await fresh.get(f"/api/words/{word['id']}")).json() == word

    async with app.state.db.sessions() as db:
        event = (await db.scalars(select(AdminAccountAudit))).one()
        assert event.actor_id == actor_id
        assert event.target_id == target_id
        assert event.action == "password_reset"
        assert event.created_at.tzinfo is None
        password_hash, password_cipher = (
            await db.execute(
                select(User.password_hash, User.password_cipher).where(User.id == target_id)
            )
        ).one()
        assert password_hash.startswith("$argon2id$")
        assert password_cipher is not None and password_cipher != NEW_PASSWORD
        assert app.state.password_vault.decrypt(password_cipher) == NEW_PASSWORD


async def test_reset_for_blocked_member_does_not_unblock(
    app: FastAPI, admin: Client, alice: Client, anon: Client
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}"
    assert (await admin.patch(path, json={"is_blocked": True})).status_code == 200
    assert (await admin.post(f"{path}/password", json=ADMIN_PASSWORD_BODY)).status_code == 204
    assert (
        await anon.post("/api/auth/login", json={"login": "alice", "password": NEW_PASSWORD})
    ).status_code == 401
    assert (await admin.patch(path, json={"is_blocked": False})).status_code == 200
    await anon.login("alice", NEW_PASSWORD)
    async with app.state.db.sessions() as db:
        assert (await db.scalars(select(AdminAccountAudit.action))).all() == ["password_reset"]


async def test_simultaneous_admin_resets_keep_hash_and_cipher_together(
    app: FastAPI, admin: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    original = hash_password_limited
    barrier = asyncio.Barrier(2)
    first_password = "first simultaneous password"
    second_password = "second simultaneous password"

    async def synchronized_hash(password: str) -> str:
        result = await original(password)
        await asyncio.wait_for(barrier.wait(), timeout=5)
        return result

    monkeypatch.setattr(admin_router, "hash_password_limited", synchronized_hash)
    async with _client(app) as first, _client(app) as second:
        for client in (first, second):
            client.cookies.update(admin.cookies)
            client.headers["X-CSRF-Token"] = admin.csrf
        results = await asyncio.gather(
            first.post(f"{PATH}/{target_id}/password", json={"new_password": first_password}),
            second.post(f"{PATH}/{target_id}/password", json={"new_password": second_password}),
        )
    assert [response.status_code for response in results] == [204, 204]
    async with app.state.db.sessions() as db:
        stored = (
            await db.execute(
                select(User.password_hash, User.password_cipher).where(User.id == target_id)
            )
        ).one()
        password_hash, password_cipher = stored
        assert password_cipher is not None
        final_password = app.state.password_vault.decrypt(password_cipher)
        assert final_password in {first_password, second_password}
        assert await verify_password_limited(password_hash, final_password)
        assert (await db.scalars(select(AdminAccountAudit.action))).all() == [
            "password_reset",
            "password_reset",
        ]


@pytest.mark.parametrize(
    ("change", "expected"),
    [("role", 403), ("session", 401), ("hash", 401), ("target_role", 409), ("target_deleted", 404)],
)
async def test_reset_rechecks_live_operator_and_target_after_argon2(
    app: FastAPI,
    admin: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    change: str,
    expected: int,
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    async with app.state.db.sessions() as db:
        original = (
            await db.execute(
                select(User.password_hash, User.password_cipher).where(User.id == target_id)
            )
        ).one()

    async def hash_and_race(password: str) -> str:
        replacement = await hash_password_limited(password)
        async with app.state.db.sessions() as db:
            # The lock must be free during hashing.
            await db.execute(text("BEGIN IMMEDIATE"))
            if change == "role":
                await db.execute(update(User).where(User.id == actor_id).values(is_admin=False))
            elif change == "session":
                await db.execute(delete(AuthSession).where(AuthSession.user_id == actor_id))
            elif change == "hash":
                await db.execute(
                    update(User).where(User.id == actor_id).values(password_hash=replacement)
                )
            elif change == "target_role":
                await db.execute(update(User).where(User.id == target_id).values(is_admin=True))
            else:
                await db.execute(delete(User).where(User.id == target_id))
            await db.commit()
        return replacement

    monkeypatch.setattr(admin_router, "hash_password_limited", hash_and_race)
    response = await admin.post(f"{PATH}/{target_id}/password", json=ADMIN_PASSWORD_BODY)
    assert response.status_code == expected
    if change != "target_deleted":
        assert (await alice.get("/api/auth/me")).status_code == 200
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AdminAccountAudit.id)) is None
        if change != "target_deleted":
            assert (
                await db.execute(
                    select(User.password_hash, User.password_cipher).where(User.id == target_id)
                )
            ).one() == original


async def test_admin_reads_password_only_for_regular_targets_with_auth_and_no_store(
    app: FastAPI,
    admin: Client,
    alice: Client,
    bob: Client,
    anon: Client,
    create_user: Callable[..., Awaitable[User]],
) -> None:
    alice_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    actor_id = (await admin.get("/api/auth/me")).json()["user"]["id"]
    other_admin = await create_user("fixture_other_operator", admin=True)
    async with app.state.db.sessions() as db:
        await db.execute(
            update(User)
            .where(User.id == alice_id)
            .values(password_cipher=app.state.password_vault.encrypt(PASSWORD))
        )
        await db.commit()
    path = f"{PATH}/{alice_id}/password"
    for client, status in ((anon, 401), (alice, 403), (bob, 403)):
        response = await client.get(path)
        assert response.status_code == status
        assert response.headers["cache-control"] == "no-store"

    missing = await admin.get(f"{PATH}/missing/password")
    assert missing.status_code == 404
    assert missing.json() == {"detail": "user_not_found"}
    for target_id in (actor_id, other_admin.id):
        protected = await admin.get(f"{PATH}/{target_id}/password")
        assert protected.status_code == 409
        assert protected.json() == {"detail": "admin_protected"}

    response = await admin.get(path)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"password": PASSWORD}
    assert all(PASSWORD not in value for value in response.headers.values())
    listed = await admin.get(PATH)
    assert listed.status_code == 200
    assert "password" not in listed.text
    assert "password_cipher" not in listed.text


async def test_admin_password_get_returns_null_for_missing_or_undecryptable_copy(
    app: FastAPI, admin: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    member = await create_user(MEMBER)
    path = f"{PATH}/{member.id}/password"
    missing = await admin.get(path)
    assert missing.status_code == 200
    assert missing.headers["cache-control"] == "no-store"
    assert missing.json() == {"password": None}

    foreign_vault = PasswordVault(Fernet.generate_key())
    for malformed in (
        "not a fernet token",
        "",
        foreign_vault.encrypt(PASSWORD),
    ):
        async with app.state.db.sessions() as db:
            await db.execute(
                update(User).where(User.id == member.id).values(password_cipher=malformed)
            )
            await db.commit()
        response = await admin.get(path)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == {"password": None}
        async with app.state.db.sessions() as db:
            assert (
                await db.scalar(select(User.password_cipher).where(User.id == member.id))
                == malformed
            )


async def test_admin_password_get_authorizes_and_reads_one_snapshot(
    app: FastAPI,
    admin: Client,
    alice: Client,
    create_user: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    successor = await create_user("fixture_successor")
    old_cipher = app.state.password_vault.encrypt(PASSWORD)
    new_cipher = app.state.password_vault.encrypt("rotated during read")
    async with app.state.db.sessions() as db:
        await db.execute(
            update(User).where(User.id == target_id).values(password_cipher=old_cipher)
        )
        await db.commit()
    checked, proceed = asyncio.Event(), asyncio.Event()
    require_admin = admin_router.require_admin

    async def pause_after_admin_check(auth: CurrentAuth) -> None:
        await require_admin(auth)
        checked.set()
        await proceed.wait()

    monkeypatch.setattr(admin_router, "require_admin", pause_after_admin_check)
    reading = asyncio.create_task(admin.get(f"{PATH}/{target_id}/password"))
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        await _run(Namespace(command="set-admin", login=successor.login), app.state.db)
        async with app.state.db.sessions() as db:
            await db.execute(
                update(User).where(User.id == target_id).values(password_cipher=new_cipher)
            )
            await db.commit()
    finally:
        proceed.set()
        response = await asyncio.wait_for(reading, timeout=5)
    assert response.status_code == 200
    assert response.json() == {"password": PASSWORD}
    assert (await admin.get(f"{PATH}/{target_id}/password")).status_code == 403


@pytest.mark.parametrize("new_password", ["🔑" * 12, " " + "x" * 10 + " ", "x" * 128])
async def test_admin_reset_accepts_code_point_bounds_without_trimming(
    app: FastAPI,
    admin: Client,
    create_user: Callable[..., Awaitable[User]],
    anon: Client,
    new_password: str,
) -> None:
    member = await create_user(MEMBER)
    response = await admin.post(f"{PATH}/{member.id}/password", json={"new_password": new_password})
    assert response.status_code == 204
    assert response.content == b""
    async with app.state.db.sessions() as db:
        user = await db.get(User, member.id)
        assert user is not None
        assert user.password_hash.startswith("$argon2id$")
        assert user.password_cipher is not None
        assert app.state.password_vault.decrypt(user.password_cipher) == new_password
        assert await verify_password_limited(user.password_hash, new_password)
    login = await anon.post(
        "/api/auth/login", json={"login": member.login, "password": new_password}
    )
    assert login.status_code == 200
    if new_password != new_password.strip():
        stripped = await anon.post(
            "/api/auth/login",
            json={"login": member.login, "password": new_password.strip()},
        )
        assert stripped.status_code == 401


async def test_admin_password_secrets_stay_out_of_errors_headers_and_logs(
    app: FastAPI, admin: Client, alice: Client, caplog: pytest.LogCaptureFixture
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    path = f"{PATH}/{target_id}/password"
    invalid_secret = "private-11!"
    secret = "private admin supplied password"
    with caplog.at_level("DEBUG"):
        invalid = await admin.post(path, json={"new_password": invalid_secret})
        assert invalid.status_code == 422
        assert invalid_secret not in invalid.text
        assert all(invalid_secret not in value for value in invalid.headers.values())
        changed = await admin.post(path, json={"new_password": secret})
        assert changed.status_code == 204
        assert changed.content == b""
        assert all(secret not in value for value in changed.headers.values())
        loaded = await admin.get(path)
        assert loaded.status_code == 200
        assert loaded.json() == {"password": secret}
        assert all(secret not in value for value in loaded.headers.values())
    assert all(secret not in record.getMessage() for record in caplog.records)
    assert all(invalid_secret not in record.getMessage() for record in caplog.records)
    async with app.state.db.sessions() as db:
        stored = (
            await db.execute(
                select(User.password_hash, User.password_cipher).where(User.id == target_id)
            )
        ).one()
        assert secret not in stored[0] and stored[1] is not None and secret not in stored[1]
        assert app.state.password_vault.decrypt(stored[1]) == secret


@pytest.mark.parametrize(
    ("method", "action", "table_event"),
    [
        ("PATCH", "profile", "INSERT ON admin_account_audit"),
        ("PATCH", "preferences", "INSERT ON admin_account_audit"),
        ("POST", "password", "UPDATE ON users"),
        ("POST", "password", "DELETE ON auth_sessions"),
        ("POST", "password", "INSERT ON admin_account_audit"),
    ],
)
async def test_account_edit_is_atomic_and_sanitizes_database_failures(
    app: FastAPI,
    admin: Client,
    alice: Client,
    method: str,
    action: str,
    table_event: str,
) -> None:
    target_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    account_query = select(
        User.password_hash,
        User.password_cipher,
        User.display_name,
        User.preferences,
        User.preferences_revision,
    ).where(User.id == target_id)
    async with app.state.db.sessions() as db:
        original = (await db.execute(account_query)).one()
        await db.execute(
            text(
                f"CREATE TRIGGER reject_account_edit BEFORE {table_event} "
                "BEGIN SELECT RAISE(ABORT, 'internal fixture failure'); END"
            )
        )
        await db.commit()

    payload = {
        "password": ADMIN_PASSWORD_BODY,
        "profile": {"display_name": "private fixture name"},
        "preferences": {"revision": 0, "speech": SPEECH},
    }[action]
    response = await admin.request(method, f"{PATH}/{target_id}/{action}", json=payload)
    assert response.status_code == 500
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"detail": "admin_account_database_error"}
    assert (await alice.get("/api/auth/me")).status_code == 200
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(AdminAccountAudit.id)) is None
        account = await db.execute(account_query)
        assert account.one() == original
