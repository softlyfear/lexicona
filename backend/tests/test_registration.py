import asyncio
from argparse import Namespace
from collections.abc import Awaitable, Callable
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import Response
from sqlalchemy import select, update

from lexicona.cli import _run
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import AuthSession, User
from lexicona.infrastructure.security import hash_password_limited
from lexicona.interfaces.http import preauth
from lexicona.interfaces.http.routers import auth
from tests.conftest import PASSWORD, Client, _client, add_word

DATA = {"login": "  New_User  ", "display_name": "  Новый пользователь  ", "password": PASSWORD}


async def _csrf(client: Client) -> str:
    response = await client.get("/api/auth/csrf")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return str(response.json()["csrf_token"])


async def _register(client: Client, **changes: object) -> Response:
    return await client.post(
        "/api/auth/register",
        headers={"X-CSRF-Token": await _csrf(client)},
        json={**DATA, **changes},
    )


async def test_public_registration_creates_no_session_and_isolates_words(
    app: FastAPI, anon: Client, bob: Client
) -> None:
    other_word = await add_word(bob, "dog", "пёс")
    password = "  длинный пароль  "
    registered = await _register(anon, password=password)
    assert registered.status_code == 201 and registered.content == b""
    assert registered.headers["cache-control"] == "no-store"
    assert "Max-Age=0" in registered.headers["set-cookie"]
    assert "lexicona_session" not in registered.headers["set-cookie"]
    assert (await anon.get("/api/auth/me")).status_code == 401

    database: Database = app.state.db
    async with database.sessions() as db:
        user = await db.scalar(select(User).where(User.login == "new_user"))
        assert user is not None
        assert user.display_name == "Новый пользователь"
        assert user.password_hash.startswith("$argon2id$")
        assert user.password_cipher is not None
        assert password not in user.password_cipher
        assert app.state.password_vault.decrypt(user.password_cipher) == password
        assert not user.is_admin
        assert not user.is_blocked
        assert await db.scalar(select(AuthSession.id).where(AuthSession.user_id == user.id)) is None

    not_exact_password = await anon.post(
        "/api/auth/login", json={"login": "NeW_UseR", "password": password.strip()}
    )
    assert not_exact_password.status_code == 401
    logged = await anon.login("NeW_UseR", password)
    assert logged["user"]["login"] == "new_user"
    assert logged["user"]["is_admin"] is False
    assert (await anon.get("/api/words")).json() == []
    own_word = await add_word(anon, "cat", "кот")
    assert (await anon.get(f"/api/words/{other_word['id']}")).status_code == 404
    assert (await bob.get(f"/api/words/{own_word['id']}")).status_code == 404


async def test_login_backfills_and_refreshes_encrypted_copy_for_legacy_account(
    app: FastAPI, anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    legacy = await create_user("legacy_member")
    async with app.state.db.sessions() as db:
        assert await db.scalar(select(User.password_cipher).where(User.id == legacy.id)) is None
    await anon.login("legacy_member")
    async with app.state.db.sessions() as db:
        first = await db.scalar(select(User.password_cipher).where(User.id == legacy.id))
        assert first is not None and first != PASSWORD
        assert app.state.password_vault.decrypt(first) == PASSWORD
        await db.execute(
            update(User)
            .where(User.id == legacy.id)
            .values(password_cipher="stale undecryptable copy")
        )
        await db.commit()
    await anon.login("legacy_member")
    async with app.state.db.sessions() as db:
        refreshed = await db.scalar(select(User.password_cipher).where(User.id == legacy.id))
        assert refreshed is not None and refreshed != first
        assert app.state.password_vault.decrypt(refreshed) == PASSWORD


async def test_preauth_is_independent_of_existing_session(alice: Client) -> None:
    assert (await alice.post("/api/auth/register", json=DATA)).json()["detail"] == "csrf_failed"
    assert (await _register(alice)).status_code == 201
    me = (await alice.get("/api/auth/me")).json()
    assert me["user"]["login"] == "alice"
    assert me["csrf_token"] == alice.csrf
    assert (await alice.post("/api/auth/register", json=DATA)).status_code == 403


async def test_csrf_requires_cookie_header_match_and_server_issued_token(
    app: FastAPI, anon: Client
) -> None:
    url = "/api/auth/register"
    token = await _csrf(anon)
    for headers in ({}, {"X-CSRF-Token": "bad"}):
        response = await anon.post(url, headers=headers, json=DATA)
        assert response.status_code == 403
        assert response.json() == {"detail": "csrf_failed"}
        assert response.headers["cache-control"] == "no-store"
    response = await anon.post(url, headers=[(b"X-CSRF-Token", b"\xff")], json=DATA)
    assert response.status_code == 403
    async with _client(app) as another:
        for headers in (
            {"X-CSRF-Token": token},
            {
                "X-CSRF-Token": "9999999999.fake.fake",
                "Cookie": "lexicona_preauth=9999999999.fake.fake",
            },
        ):
            response = await another.post(url, headers=headers, json=DATA)
            assert response.status_code == 403


@pytest.mark.parametrize(
    "headers",
    [
        {"Sec-Fetch-Site": "cross-site"},
        {"Sec-Fetch-Site": "same-site"},
        {"Origin": "https://example.com"},
        {"Origin": "null"},
    ],
)
async def test_cross_origin_preauth_and_registration_are_rejected(
    anon: Client, headers: dict[str, str]
) -> None:
    token = await _csrf(anon)
    foreign = await anon.get("/api/auth/csrf", headers=headers)
    assert foreign.status_code == 403 and "set-cookie" not in foreign.headers
    response = await anon.post(
        "/api/auth/register", json=DATA, headers={**headers, "X-CSRF-Token": token}
    )
    assert response.status_code == 403 and response.json() == {"detail": "csrf_failed"}


async def test_secure_cookie_and_https_origin_behind_caddy(app: FastAPI, anon: Client) -> None:
    app.state.settings.cookie_secure = True
    origin = {"Origin": "https://test", "Sec-Fetch-Site": "same-origin"}
    csrf = await anon.get("/api/auth/csrf", headers=origin)
    assert csrf.status_code == 200
    cookie = csrf.headers["set-cookie"]
    for attribute in (
        "__Host-lexicona_preauth=",
        "HttpOnly",
        "Secure",
        "SameSite=strict",
        "Path=/",
    ):
        assert attribute in cookie
    assert "Max-Age=600" in cookie and "Domain=" not in cookie
    response = await anon.post(
        "/api/auth/register",
        json=DATA,
        headers={
            **origin,
            "Cookie": cookie.partition(";")[0],
            "X-CSRF-Token": csrf.json()["csrf_token"],
        },
    )
    assert response.status_code == 201


async def test_expired_preauth_cookie_rejected_even_when_sent(
    anon: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = SimpleNamespace(time=lambda: 1_000.0)
    monkeypatch.setattr(preauth, "time", clock)
    token = await _csrf(anon)
    clock.time = lambda: 1_600.0
    response = await anon.post("/api/auth/register", json=DATA, headers={"X-CSRF-Token": token})
    assert response.status_code == 403


async def test_registration_requires_json(anon: Client) -> None:
    token = await _csrf(anon)
    response = await anon.post("/api/auth/register", data=DATA, headers={"X-CSRF-Token": token})
    assert response.status_code == 415
    assert response.json() == {"detail": "json_required"}


@pytest.mark.parametrize(
    "changes",
    [
        {"login": "ab"},
        {"login": "a" * 33},
        {"login": "ДРУГ"},
        {"login": "with-hyphen"},
        {"display_name": " "},
        {"display_name": "Я" * 81},
        {"password": "p" * 11},
        {"password": "sensitive_value" * 9},
        {"is_admin": True},
    ],
)
async def test_validation_rejects_bad_registration_without_echoing_password(
    anon: Client,
    changes: dict[str, object],
) -> None:
    response = await _register(anon, **changes)
    assert response.status_code == 422
    assert "sensitive_value" not in response.text


async def test_registration_throttle_bounds_hashes_across_logins(
    anon: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    async def hash_password(_password: str) -> str:
        nonlocal calls
        calls += 1
        return "test"

    monkeypatch.setattr(auth, "hash_password_limited", hash_password)
    clock = SimpleNamespace(monotonic=lambda: 1_000.0)
    monkeypatch.setattr(auth, "time", clock)
    for index in range(12):
        assert (await _register(anon, login=f"member_{index}")).status_code == 201
    blocked = await _register(anon, login="different")
    assert blocked.status_code == 429 and blocked.json() == {"detail": "too_many_attempts"}
    assert calls == 12
    clock.monotonic = lambda: 1_060.0
    assert (await _register(anon, login="different")).status_code == 201
    assert calls == 13


async def test_legacy_accounts_keep_exact_lookup_and_block_casefold_collisions(
    anon: Client, create_user: Callable[..., Awaitable[User]]
) -> None:
    for name in ("Friend", "FRIEND", "Straße"):
        await create_user(name, admin=True)
    for login in ("friend", "STRASSE"):
        result = await _register(anon, login=login)
        assert result.status_code == 409 and result.json() == {"detail": "login_taken"}
    assert (
        await anon.post("/api/auth/login", json={"login": "friend", "password": PASSWORD})
    ).status_code == 401
    for login in ("Friend", "FRIEND", "Straße"):
        principal = (await anon.login(login))["user"]
        assert principal["is_admin"] and principal["login"] == login


async def test_new_account_login_throttle_shares_ascii_variants(anon: Client) -> None:
    assert (await _register(anon)).status_code == 201
    for casing in ("NEW_USER", "new_USER") * 5:
        login = await anon.post("/api/auth/login", json={"login": casing, "password": "wrong"})
        assert login.status_code == 401
    blocked = await anon.post("/api/auth/login", json={"login": "NeW_User", "password": PASSWORD})
    assert blocked.status_code == 429


async def test_concurrent_duplicate_creates_only_one_account(
    app: FastAPI, anon: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    hashing = asyncio.Barrier(2)

    async def synchronize(password: str) -> str:
        await asyncio.wait_for(hashing.wait(), timeout=5)
        return await hash_password_limited(password)

    monkeypatch.setattr(auth, "hash_password_limited", synchronize)
    passwords = [PASSWORD, "other strong password"]
    async with _client(app) as other:
        results = await asyncio.gather(
            _register(anon, login="FRIEND", password=passwords[0]),
            _register(other, login="friend", password=passwords[1]),
        )
    assert sorted(result.status_code for result in results) == [201, 409]
    winner = next(i for i, result in enumerate(results) if result.status_code == 201)
    assert (await anon.login("FRIEND", passwords[winner]))["user"]["login"] == "friend"
    loser_login = await anon.post(
        "/api/auth/login", json={"login": "friend", "password": passwords[1 - winner]}
    )
    assert loser_login.status_code == 401


async def test_http_and_cli_concurrent_creation_cannot_claim_casefold_compatible_login(
    app: FastAPI, anon: Client
) -> None:
    database: Database = app.state.db
    barrier = asyncio.Barrier(2)
    args = Namespace(command="create-user", login="FrIEnd", password_hash="test")
    token = await _csrf(anon)

    async def cli() -> bool:
        await barrier.wait()
        try:
            await _run(args, database)
        except SystemExit as error:
            assert "already exists" in str(error)
            return False
        return True

    async def web() -> int:
        await barrier.wait()
        response = await anon.post(
            "/api/auth/register",
            headers={"X-CSRF-Token": token},
            json={**DATA, "login": "friend"},
        )
        return response.status_code

    won, status = await asyncio.wait_for(asyncio.gather(cli(), web()), timeout=5)
    assert status == (409 if won else 201)
    async with database.sessions() as db:
        assert (await db.scalars(select(User.login))).all() == ["FrIEnd" if won else "friend"]


async def test_cli_will_not_shadow_registered_login(app: FastAPI, anon: Client) -> None:
    assert (await _register(anon, login="kyle")).status_code == 201
    with pytest.raises(SystemExit, match="already exists"):
        await _run(
            Namespace(command="create-user", login="KYLE", password_hash="test"),
            app.state.db,
        )
    assert (await anon.login("KYLE"))["user"]["is_admin"] is False
