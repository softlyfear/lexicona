import asyncio
from argparse import Namespace
from collections.abc import AsyncIterator, Awaitable, Callable

import pytest
from fastapi import FastAPI
from sqlalchemy import delete, select, text, update
from sqlalchemy.exc import IntegrityError

from lexicona.cli import _run
from lexicona.infrastructure.models import AuthSession, User
from lexicona.infrastructure.security import verify_password_limited
from lexicona.interfaces.http.deps import CurrentAuth
from lexicona.interfaces.http.routers import admin as admin_router
from lexicona.interfaces.http.routers import auth as auth_router
from tests.conftest import PASSWORD, Client, _client, add_word

PATH = "/api/admin/users"
OPERATOR = "fixture_operator"
MEMBER = "fixture_member"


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
        },
        {
            "id": admin_id,
            "login": OPERATOR,
            "display_name": None,
            "is_admin": True,
            "is_blocked": False,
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

    with pytest.raises(IntegrityError, match="revocation failure"):
        await admin.patch(f"{PATH}/{user_id}", json={"is_blocked": True})
    assert (await alice.get("/api/auth/me")).status_code == 200
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(User.is_blocked).where(User.id == user_id)) is False


@pytest.mark.parametrize(("demote", "expected"), [(True, 403), (False, 401)])
async def test_patch_rechecks_admin_session_after_initial_authorization(
    app: FastAPI,
    admin: Client,
    create_user: Callable[..., Awaitable[User]],
    demote: bool,
    expected: int,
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
    changing = asyncio.create_task(admin.patch(f"{PATH}/{member.id}", json={"is_blocked": True}))
    try:
        await asyncio.wait_for(checked.wait(), timeout=5)
        if demote:
            await _run(Namespace(command="set-admin", login="fixture_successor"), app.state.db)
        else:
            async with app.state.db.sessions() as db:
                await db.execute(delete(AuthSession).where(AuthSession.user_id == admin_id))
                await db.commit()
    finally:
        proceed.set()
        await asyncio.wait_for(changing, timeout=5)
        app.dependency_overrides.clear()
    assert changing.result().status_code == expected
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(User.is_blocked).where(User.id == member.id)) is False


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
