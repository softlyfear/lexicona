import asyncio
import sqlite3
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from fastapi import FastAPI, Request
from httpx import Response
from sqlalchemy import delete, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import (
    AdminWordAudit,
    AuthSession,
    TrainingItem,
    User,
    Word,
)
from lexicona.interfaces.http import admin_scope
from lexicona.interfaces.http.deps import Auth, current_auth
from lexicona.interfaces.http.routers.admin import require_admin
from tests.conftest import Client, _client, add_word
from tests.test_app import alembic_config
from tests.test_srs import get_progress, progress_tuple, start

BASE = "/api/admin/users"
CAT = {"headword": "cat", "translations": ["кот"]}
ACTIVE_FLAGS = {"is_learned": False, "is_excluded": False}


@pytest.fixture
async def operator(
    app: FastAPI, create_user: Callable[..., Awaitable[User]]
) -> AsyncIterator[Client]:
    await create_user("operator", admin=True)
    async with _client(app) as client:
        await client.login("operator")
        yield client


async def account(client: Client) -> str:
    response = await client.get("/api/auth/me")
    assert response.status_code == 200
    result: str = response.json()["user"]["id"]
    return result


async def selected(client: Client) -> str:
    return f"{BASE}/{await account(client)}"


async def audit(database: Database) -> list[tuple[str, str, str, str]]:
    async with database.sessions() as db:
        events = (
            await db.scalars(select(AdminWordAudit).order_by(AdminWordAudit.created_at))
        ).all()
        assert all(event.created_at.tzinfo is None and event.id for event in events)
        return [(event.actor_id, event.target_id, event.word_id, event.action) for event in events]


def check(response: Response, status: int, detail: str | None = None) -> None:
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store"
    if detail is not None:
        assert response.json() == {"detail": detail}


async def test_admin_verb_forms_preserve_learning_even_with_legacy_reset_confirmation(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    original = {"headword": "go", "translations": ["идти"]}
    forms = {"past_simple": ["went"], "past_participle": ["gone"]}
    created = await operator.post(f"{target}/words", json={**original, "verb_forms": forms})
    check(created, 201)
    word = created.json()
    assert word["verb_forms"] == forms
    path = f"{target}/words/{word['id']}"
    legacy = await operator.put(
        path, headers={"If-Match": word["edit_token"]}, json={"word": original}
    )
    check(legacy, 200)
    assert legacy.json()["verb_forms"] == forms

    item = (await start(alice, mode="input", purpose="scheduled", size=1))["items"][0]
    answer = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "идти"})
    check(answer, 200)
    learning = f"{path}/progress"
    before = (await operator.get(learning)).json()
    before_srs = progress_tuple(await get_progress(app, word["id"]))
    assert before["progress"] > 0 and before["schedule"]["has_review"]

    changed = await operator.put(
        path,
        headers={"If-Match": legacy.json()["edit_token"]},
        json={"word": {**original, "verb_forms": None}, "confirm_reset": True},
    )
    check(changed, 200)
    assert changed.json()["verb_forms"] is None
    assert changed.json()["progress"] == before["progress"]
    fresh = (await operator.get(learning)).json()
    assert fresh["reset_token"] != before["reset_token"]
    assert fresh == {**before, "reset_token": fresh["reset_token"]}
    assert progress_tuple(await get_progress(app, word["id"])) == before_srs

    reset_path = f"{learning}/reset"
    check(
        await operator.post(
            reset_path, json={"reset_token": before["reset_token"], "confirm": True}
        ),
        412,
        "progress_changed",
    )
    check(
        await operator.post(
            reset_path, json={"reset_token": fresh["reset_token"], "confirm": False}
        ),
        422,
    )
    assert (await operator.get(learning)).json() == fresh
    reset = await operator.post(
        reset_path, json={"reset_token": fresh["reset_token"], "confirm": True}
    )
    check(reset, 200)
    assert reset.json()["progress"] == 0
    assert progress_tuple(await get_progress(app, word["id"])) == (
        0,
        False,
        None,
        None,
        0,
        0,
        0,
        before_srs[-1] + 1,
    )


@pytest.mark.parametrize(
    ("method", "suffix", "params", "needs_csrf"),
    [
        ("POST", "/words/search", {"json": {}}, True),
        ("GET", "/tags", {}, False),
        ("GET", "/words/{word}", {}, False),
        ("POST", "/words", {"json": CAT}, True),
        ("PUT", "/words/{word}", {"json": {"word": CAT}}, True),
        (
            "PATCH",
            "/words/{word}/state",
            {"json": {"expected": ACTIVE_FLAGS, "state": {**ACTIVE_FLAGS, "is_learned": True}}},
            True,
        ),
        ("DELETE", "/words/{word}", {}, True),
    ],
)
async def test_live_auth_target_and_csrf_for_every_endpoint(
    app: FastAPI,
    operator: Client,
    alice: Client,
    bob: Client,
    anon: Client,
    method: str,
    suffix: str,
    params: dict[str, Any],
    needs_csrf: bool,
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "dog", "пёс")
    path = suffix.format(word=word["id"])
    check(await anon.request(method, target + path, **params), 401, "not_authenticated")
    check(await bob.request(method, target + path, **params), 403, "admin_required")
    check(await bob.request(method, f"{BASE}/missing{path}", **params), 403, "admin_required")
    check(await operator.request(method, f"{BASE}/missing{path}", **params), 404, "user_not_found")
    if "{word}" in suffix:
        foreign = await add_word(bob, "fox", "лиса")
        for word_id in ("missing", foreign["id"]):
            check(
                await operator.request(method, target + suffix.format(word=word_id), **params),
                404,
                "word_not_found",
            )
    if needs_csrf:
        del operator.headers["X-CSRF-Token"]
        for headers in (
            {},
            {"X-CSRF-Token": "invalid"},
            {"X-CSRF-Token": operator.csrf, "Origin": "https://example.com"},
            {"X-CSRF-Token": operator.csrf, "Sec-Fetch-Site": "same-site"},
        ):
            check(
                await operator.request(method, target + path, headers=headers, **params),
                403,
                "csrf_failed",
            )
        operator.headers["X-CSRF-Token"] = operator.csrf
    actor_id = await account(operator)
    async with app.state.db.sessions() as db:
        await db.execute(delete(AuthSession).where(AuthSession.user_id == actor_id))
        await db.commit()
    check(await operator.request(method, target + path, **params), 401, "not_authenticated")
    assert await audit(app.state.db) == []


async def test_search_tags_detail_blocked_and_own_targets(
    app: FastAPI, operator: Client, alice: Client, bob: Client
) -> None:
    target_id = await account(alice)
    target = f"{BASE}/{target_id}"
    own = await add_word(operator, "private to actor", "только у автора", tags=["actor tag"])
    foreign = await add_word(bob, "foreign", "чужое", tags=["foreign tag"])
    excluded = await add_word(alice, "hedgehog", "Ёж", tags=["target tag"])
    learned = await add_word(alice, "some%word", "другое", tags=["target tag"])
    active = await add_word(alice, "some_word", "третье")
    check(
        await alice.patch(f"/api/words/{excluded['id']}/training", json={"is_excluded": True}), 200
    )
    check(await alice.patch(f"/api/words/{learned['id']}/learned", json={"is_learned": True}), 200)
    async with app.state.db.sessions() as db:
        # A tie verifies the deterministic secondary ordering.
        await db.execute(
            update(Word).where(Word.owner_id == target_id).values(created_at=datetime(2026, 1, 1))
        )
        await db.commit()
    check(await operator.patch(target, json={"is_blocked": True}), 200)
    check(await alice.get("/api/words"), 401, "not_authenticated")

    expected_order = sorted([excluded["id"], learned["id"], active["id"]])
    for offset, next_offset in [(0, 1), (1, 2), (2, None)]:
        page = await operator.post(f"{target}/words/search", json={"offset": offset, "limit": 1})
        check(page, 200)
        assert [item["id"] for item in page.json()["items"]] == expected_order[offset : offset + 1]
        assert page.json()["next_offset"] == next_offset
    page = await operator.post(f"{target}/words/search", json={"offset": (1 << 63) - 1})
    check(page, 200)
    assert page.json() == {"items": [], "next_offset": None}
    for q, expected in [
        (" ЕЖ. ", excluded),
        (" HEDGEHOG. ", excluded),
        ("%", learned),
        ("_", active),
    ]:
        page = await operator.post(f"{target}/words/search", json={"q": q})
        check(page, 200)
        item = page.json()["items"][0]
        assert page.json() == {"items": [item], "next_offset": None}
        assert item["id"] == expected["id"]
        assert item["edit_token"] == f'"{item["id"]}:1"'
        detail = await operator.get(f"{target}/words/{expected['id']}")
        check(detail, 200)
        assert detail.json() == item
        assert set(item) == set(expected) | {"edit_token"}
    tags = await operator.get(f"{target}/tags")
    check(tags, 200)
    assert tags.json() == excluded["tags"]
    assert (await operator.get("/api/tags")).json() == own["tags"]
    self_target = await selected(operator)
    page = await operator.post(f"{self_target}/words/search", json={})
    assert [item["id"] for item in page.json()["items"]] == [own["id"]]
    for word in (excluded, foreign):
        private_api = f"/api/words/{word['id']}"
        check(await operator.get(private_api), 404, "word_not_found")
        check(await operator.put(private_api, json=CAT), 404, "word_not_found")
        check(await operator.delete(private_api), 404, "word_not_found")
    assert await audit(app.state.db) == []


async def test_strict_admin_inputs(app: FastAPI, operator: Client, alice: Client) -> None:
    target = (await selected(alice)) + "/words"
    cat = await add_word(alice, "cat", "кот")
    path = f"{target}/{cat['id']}"
    headers = {"If-Match": f'"{cat["id"]}:1"'}
    for invalid in (
        {"owner_id": "other"},
        {"sort": "created_desc"},
        {"training": "all"},
        {"tag_id": "unknown"},
        {"q": "x" * 201},
        {"offset": -1},
        {"offset": 1 << 63},
        {"offset": "1"},
        {"offset": True},
        {"limit": 0},
        {"limit": 101},
        {"limit": 1.0},
    ):
        check(await operator.post(f"{target}/search", json=invalid), 422)
    check(
        await operator.post(f"{target}/search?sort=created_desc", json={}),
        422,
        "invalid_admin_word_query",
    )
    for key in (
        "owner_id",
        "progress",
        "is_admin",
        "is_learned",
        "is_excluded",
        "content_version",
        "training_version",
        "edit_revision",
        "edit_token",
    ):
        invalid_word = {**CAT, key: "unknown"}
        check(await operator.post(target, json=invalid_word), 422)
        check(await operator.put(path, json={"word": invalid_word}, headers=headers), 422)
    for invalid_replace in (
        CAT,
        {"word": CAT, "confirm_reset": "true"},
        {"word": CAT, "owner_id": "other"},
    ):
        check(await operator.put(path, headers=headers, json=invalid_replace), 422)
    check(
        await operator.request("DELETE", path, headers=headers, json={"progress": 100}),
        422,
        "invalid_admin_word_body",
    )
    assert (await alice.get(f"/api/words/{cat['id']}")).json() == cat
    assert await audit(app.state.db) == []


async def test_admin_crud_shares_validation_duplicates_provenance_and_tag_rules(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    actor_id, owner_id = await account(operator), await account(alice)
    path = f"{BASE}/{owner_id}/words"
    await add_word(operator, "cat", "кот", tags=["Animal tag"])
    ref = {
        "source_id": "freedict-wikdict-eng-rus-2025.11.23",
        "entry_id": 1,
        "field": "translation",
        "value": "кот",
    }
    data = {
        **CAT,
        "source_refs": [ref],
        "tags": ["  Animal  tag  "],
        "transcription": "/kæt/",
        "transcription_dialect": "US",
    }
    created = await operator.post(path, json=data)
    check(created, 201)
    initial = created.json()
    word_id = initial["id"]
    target = f"{path}/{word_id}"
    me = f"/api/words/{word_id}"
    assert initial["tags"][0]["name"] == "Animal tag"
    assert initial["source_refs"] == [ref]
    assert initial["edit_token"] == f'"{word_id}:1"'
    assert (await operator.get("/api/tags")).json()[0]["id"] != initial["tags"][0]["id"]
    assert (await alice.get(me)).json() == {k: v for k, v in initial.items() if k != "edit_token"}

    check(await operator.post(path, json={**CAT, "headword": " CAT. "}), 409, "word_exists")
    for invalid in (
        {**CAT, "translations": ["кот", "КОТ."]},
        {**CAT, "source_refs": [{**ref, "value": "not the translation"}]},
        {**CAT, "transcription_dialect": "UK"},
        {**CAT, "tags": ["First tag", " first tag "]},
    ):
        check(await operator.post(path, json=invalid), 422)
        check(await alice.post("/api/words", json=invalid), 422)

    # Emulate an existing legacy duplicate; an unchanged normalized headword is still editable.
    duplicate = await add_word(alice, "feline", "кот")
    async with app.state.db.sessions() as db:
        await db.execute(
            update(Word)
            .where(Word.owner_id == owner_id, Word.id == duplicate["id"])
            .values(normalized_headword="cat")
        )
        await db.commit()
    cleaned = await operator.put(
        target,
        json={"word": {**CAT, "transcription": "/kæt/"}},
        headers={"If-Match": initial["edit_token"]},
    )
    check(cleaned, 200)
    current = cleaned.json()
    assert current["tags"] == initial["tags"]
    assert current["source_refs"] == initial["source_refs"]
    assert current["transcription_dialect"] == "US"
    assert current["edit_token"] == f'"{word_id}:2"'
    cleared = await operator.put(
        target,
        json={"word": {**CAT, "source_refs": [], "tags": []}},
        headers={"If-Match": current["edit_token"]},
    )
    check(cleared, 200)
    assert cleared.json()["source_refs"] == cleared.json()["tags"] == []
    assert cleared.json()["transcription_dialect"] is None
    assert cleared.json()["edit_token"] == f'"{word_id}:3"'

    renamed = await operator.put(
        target,
        json={"word": {**CAT, "headword": "new term"}},
        headers={"If-Match": cleared.json()["edit_token"]},
    )
    check(renamed, 200)
    assert renamed.json()["headword"] == "new term"
    check(await operator.delete(target, headers={"If-Match": renamed.json()["edit_token"]}), 204)
    check(await alice.get(me), 404, "word_not_found")
    check(await operator.get(target), 404, "word_not_found")
    expected = [
        (actor_id, owner_id, word_id, action)
        for action in ("create", "update", "update", "update", "delete")
    ]
    assert await audit(app.state.db) == expected

    await app.state.db.dispose()
    reopened = Database(app.state.settings.database_url)
    try:
        assert await audit(reopened) == expected
        async with reopened.sessions() as db:
            columns = (await db.execute(text("PRAGMA table_info(admin_word_audit)"))).all()
            assert {row[1] for row in columns} == {
                "id",
                "created_at",
                "actor_id",
                "target_id",
                "word_id",
                "action",
            }
    finally:
        await reopened.dispose()


@pytest.mark.parametrize("owner_change", ["translation", "tag", "no-op"])
async def test_personal_put_stales_put_and_delete(
    app: FastAPI, operator: Client, alice: Client, owner_change: str
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", tags=["old tag"])
    personal = f"/api/words/{word['id']}"
    path = f"{target}/words/{word['id']}"
    original = (await operator.get(path)).json()
    if owner_change == "translation":
        changed = {**CAT, "translations": ["кошка"]}
    elif owner_change == "tag":
        changed = {**CAT, "tags": ["new tag"]}
    else:
        changed = CAT
    personal_result = await alice.put(personal, json=changed)
    check(personal_result, 200)
    assert "edit_token" not in personal_result.json()
    for method, payload in [
        ("PUT", {"word": CAT, "confirm_reset": True}),
        ("DELETE", None),
    ]:
        check(await operator.request(method, path, json=payload), 428, "word_precondition_required")
        for invalid in [
            "*",
            f"W/{original['edit_token']}",
            f'{original["edit_token"]}, "other:1"',
            '"example:0"',
            "not-quoted:1",
            "",
        ]:
            response = await operator.request(
                method, path, headers={"If-Match": invalid}, json=payload
            )
            check(response, 422, "invalid_word_precondition")
        repeated = [("If-Match", original["edit_token"])] * 2
        check(
            await operator.request(method, path, headers=repeated, json=payload),
            422,
            "invalid_word_precondition",
        )
        check(
            await operator.request(
                method, path, headers={"If-Match": original["edit_token"]}, json=payload
            ),
            412,
            "word_changed",
        )
    assert (await alice.get(personal)).json() == personal_result.json()
    assert await audit(app.state.db) == []


async def test_one_token_allows_only_one_concurrent_update(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word = await add_word(alice, "cat", "кот")
    path = f"{await selected(alice)}/words/{word['id']}"
    headers = {"If-Match": (await operator.get(path)).json()["edit_token"]}
    results = await asyncio.gather(
        *[
            operator.put(path, headers=headers, json={"word": {**CAT, "note": note}})
            for note in ("first", "second")
        ]
    )
    assert sorted(result.status_code for result in results) == [200, 412]
    winner, rejected = sorted(results, key=lambda response: response.status_code)
    check(rejected, 412, "word_changed")
    assert (await operator.get(path)).json() == winner.json()
    assert winner.json()["edit_token"] == f'"{word["id"]}:2"'
    assert await audit(app.state.db) == [
        (await account(operator), await account(alice), word["id"], "update")
    ]


@pytest.mark.parametrize(("demote", "expected"), [(True, 403), (False, 401)])
@pytest.mark.parametrize("endpoint", ["create", "state"])
async def test_live_write_auth_runs_after_prior_demotion_or_revocation_commits(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    demote: bool,
    expected: int,
    endpoint: str,
) -> None:
    target = await selected(alice)
    actor_id = await account(operator)
    if endpoint == "state":
        word = await add_word(alice, "cat", "кот")
        path = f"{target}/words/{word['id']}"
        initial = (await operator.get(path)).json()
        request = operator.patch(
            path + "/state",
            headers={"If-Match": initial["edit_token"]},
            json={"expected": ACTIVE_FLAGS, "state": {**ACTIVE_FLAGS, "is_learned": True}},
        )
        expected_words = [word]
    else:
        request = operator.post(f"{target}/words", json=CAT)
        expected_words = []
    database: Database = app.state.db
    lock_attempted = asyncio.Event()
    execute = AsyncSession.execute
    auth_calls = 0

    async def observe_lock(db: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            lock_attempted.set()
        return await execute(db, statement, *args, **kwargs)

    async def observe_auth(request: Request, db: AsyncSession) -> Auth:
        nonlocal auth_calls
        assert lock_attempted.is_set(), "authentication ran before the writer lock"
        auth_calls += 1
        return await current_auth(request, db)

    async with database.sessions() as writer:
        assert await writer.scalar(text("PRAGMA journal_mode")) == "wal"
        await writer.execute(text("BEGIN IMMEDIATE"))
        if demote:
            await writer.execute(update(User).where(User.id == actor_id).values(is_admin=False))
        else:
            await writer.execute(delete(AuthSession).where(AuthSession.user_id == actor_id))
        monkeypatch.setattr(AsyncSession, "execute", observe_lock)
        monkeypatch.setattr(admin_scope, "current_auth", observe_auth)
        pending = asyncio.create_task(request)
        try:
            await asyncio.wait_for(lock_attempted.wait(), timeout=3)
            assert auth_calls == 0
        finally:
            await writer.commit()
            response = await asyncio.wait_for(pending, timeout=5)

    assert auth_calls == 1
    check(response, expected, "admin_required" if demote else "not_authenticated")
    assert (await alice.get("/api/words")).json() == expected_words
    assert await audit(database) == []


@pytest.mark.parametrize("endpoint", ["search", "detail", "tags"])
async def test_admin_reads_materialize_one_wal_snapshot_of_auth_and_owned_data(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    endpoint: str,
) -> None:
    target = await selected(alice)
    actor_id = await account(operator)
    word = await add_word(alice, "cat", "кот", tags=["original"])
    detail_path = f"{target}/words/{word['id']}"
    database: Database = app.state.db
    checked, proceed = asyncio.Event(), asyncio.Event()

    async def pause_after_auth(auth: Auth) -> None:
        await require_admin(auth)
        checked.set()
        await proceed.wait()

    monkeypatch.setattr(admin_scope, "require_admin", pause_after_auth)

    async def read() -> Response:
        if endpoint == "search":
            return await operator.post(f"{target}/words/search", json={})
        return await operator.get(detail_path if endpoint == "detail" else f"{target}/tags")

    pending = asyncio.create_task(read())
    try:
        await asyncio.wait_for(checked.wait(), timeout=3)
        async with database.sessions() as writer:
            assert await writer.scalar(text("PRAGMA journal_mode")) == "wal"
            await writer.execute(update(User).where(User.id == actor_id).values(is_admin=False))
            await writer.commit()
        check(
            await alice.put(
                f"/api/words/{word['id']}",
                json={**CAT, "translations": ["кошка"], "tags": ["later"]},
            ),
            200,
        )
        await add_word(alice, "dog", "пёс")
    finally:
        proceed.set()
        response = await asyncio.wait_for(pending, timeout=5)

    check(response, 200)
    snapshot = {**word, "edit_token": f'"{word["id"]}:1"'}
    assert (
        response.json()
        == {
            "search": {"items": [snapshot], "next_offset": None},
            "detail": snapshot,
            "tags": word["tags"],
        }[endpoint]
    )
    check(await read(), 403, "admin_required")
    assert await audit(database) == []


@pytest.mark.parametrize("stage", ["dictionary", "audit", "commit"])
async def test_admin_write_failure_never_commits_partial_changes(
    app: FastAPI, operator: Client, alice: Client, stage: str
) -> None:
    target = await selected(alice)
    database: Database = app.state.db
    word = await add_word(alice, "cat", "кот", tags=["original"])
    path = f"{target}/words/{word['id']}"
    original = (await operator.get(path)).json()
    srs_before = progress_tuple(await get_progress(app, word["id"]))
    async with database.sessions() as db:
        if stage == "commit":
            await db.execute(text("CREATE TABLE parent (id INTEGER PRIMARY KEY)"))
            await db.execute(
                text(
                    "CREATE TABLE deferred_child (id INTEGER REFERENCES parent(id) "
                    "DEFERRABLE INITIALLY DEFERRED)"
                )
            )
            # The audit insert succeeds; COMMIT alone fails on this deferred constraint.
            await db.execute(
                text(
                    "CREATE TRIGGER reject_commit AFTER INSERT ON admin_word_audit "
                    "BEGIN INSERT INTO deferred_child VALUES (1); END"
                )
            )
        elif stage == "audit":
            await db.execute(
                text(
                    "CREATE TRIGGER reject_audit BEFORE INSERT ON admin_word_audit "
                    "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
                )
            )
        else:
            await db.execute(
                text(
                    "CREATE TRIGGER reject_dictionary BEFORE UPDATE ON word_translations "
                    "BEGIN SELECT RAISE(ABORT, 'dictionary failure'); END"
                )
            )
        await db.commit()
    response = await operator.put(
        path,
        headers={"If-Match": original["edit_token"]},
        json={"word": {**CAT, "translations": ["кошка"], "tags": ["later"]}},
    )
    check(response, 500, "admin_word_database_error")
    assert (await operator.get(path)).json() == original
    assert (await operator.get(f"{target}/tags")).json() == word["tags"]
    assert progress_tuple(await get_progress(app, word["id"])) == srs_before
    assert await audit(database) == []


async def test_real_writer_lock_contention_is_reported_as_busy(
    app: FastAPI, operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = await selected(alice)
    execute = AsyncSession.execute

    async def short_timeout(db: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            await execute(db, text("PRAGMA busy_timeout=1"))
        return await execute(db, statement, *args, **kwargs)

    async with app.state.db.sessions() as writer:
        await writer.execute(text("BEGIN IMMEDIATE"))
        monkeypatch.setattr(AsyncSession, "execute", short_timeout)
        check(await operator.post(f"{target}/words", json=CAT), 503, "database_busy")
        # WAL reads do not need the write lock, even with POST search.
        check(await operator.post(f"{target}/words/search", json={}), 200)
    assert await audit(app.state.db) == []


async def test_training_does_not_stale_edit_token_and_admin_edits_preserve_snapshot_rules(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", "кошка")
    path = f"{target}/words/{word['id']}"
    initial_token = (await operator.get(path)).json()["edit_token"]
    train = await start(alice, mode="input", purpose="scheduled", size=1)
    old_answered = f"/api/training/items/{train['items'][0]['id']}/answer"
    response = await alice.post(old_answered, json={"text": "кот"})
    assert response.json()["progress"] > 0
    progress = response.json()["progress"]
    before_srs = progress_tuple(await get_progress(app, word["id"]))
    database: Database = app.state.db

    async def versions() -> tuple[int, int, int]:
        async with database.sessions() as db:
            row = await db.get(Word, word["id"])
            assert row is not None
            return row.content_version, row.training_version, row.edit_revision

    after_training = await operator.get(path)
    assert after_training.json()["edit_token"] == initial_token
    assert await versions() == (1, 1, 1)
    cosmetic_data = {
        "headword": "CAT.",
        "translations": ["КОШКА", "кот"],
        "tags": ["allowed"],
        "note": "note",
    }
    cosmetic = await operator.put(
        path, json={"word": cosmetic_data}, headers={"If-Match": initial_token}
    )
    check(cosmetic, 200)
    assert cosmetic.json()["progress"] == progress
    assert cosmetic.json()["translations"] == cosmetic_data["translations"]
    assert await versions() == (1, 1, 2)
    assert progress_tuple(await get_progress(app, word["id"])) == before_srs

    old_online = await start(alice, mode="input", size=1)
    offline = await alice.post("/api/training/offline-pack", json={"key": "a" * 32, "version": 2})
    check(offline, 200)
    stale_online = old_online["items"][0]["id"]
    stale_offline = offline.json()["exercises"][0]["items"][0]["id"]
    token = cosmetic.json()["edit_token"]
    change = {"word": {**CAT, "translations": ["кошка домашняя"]}}
    changed = await operator.put(path, json=change, headers={"If-Match": token})
    check(changed, 200)
    assert changed.json()["translations"] == change["word"]["translations"]
    assert changed.json()["progress"] == progress
    assert await versions() == (2, 1, 3)
    assert progress_tuple(await get_progress(app, word["id"])) == before_srs
    for item_id, outcome in [(stale_online, "answered"), (stale_offline, "unavailable")]:
        attempt = await alice.post(f"/api/training/items/{item_id}/answer", json={"text": "кот"})
        check(attempt, 200)
        assert attempt.json()["outcome"] == outcome and attempt.json()["delta"] == 0
    assert (await operator.get(path)).json()["progress"] == progress
    assert progress_tuple(await get_progress(app, word["id"])) == before_srs

    open_item = (await start(alice, mode="input", size=1))["items"][0]["id"]
    personal = f"/api/words/{word['id']}"
    check(await alice.patch(f"{personal}/training", json={"is_excluded": True}), 200)
    check(await alice.patch(f"{personal}/learned", json={"is_learned": True}), 200)
    assert await versions() == (2, 2, 3)
    assert (await operator.get(path)).json()["edit_token"] == changed.json()["edit_token"]
    preserve_flags = await operator.put(
        path,
        json={"word": CAT},
        headers={"If-Match": changed.json()["edit_token"]},
    )
    check(preserve_flags, 200)
    assert preserve_flags.json()["is_excluded"] and preserve_flags.json()["is_learned"]
    assert preserve_flags.json()["progress"] == progress
    assert progress_tuple(await get_progress(app, word["id"])) == before_srs
    check(
        await operator.delete(path, headers={"If-Match": preserve_flags.json()["edit_token"]}), 204
    )
    attempt = await alice.post(f"/api/training/items/{open_item}/answer", json={"text": "кот"})
    check(attempt, 200)
    assert attempt.json()["outcome"] == "unavailable" and attempt.json()["reason"] == "word_deleted"
    async with database.sessions() as db:
        item = await db.get(TrainingItem, train["items"][0]["id"])
        assert item is not None and item.word_id is None and item.outcome == "answered"
        assert item.prompt == "cat"
    assert [row[-1] for row in await audit(database)] == ["update", "update", "update", "delete"]


def test_admin_word_migration_is_additive_and_nonempty_audit_blocks_downgrade(
    tmp_path: Path,
) -> None:
    def read_word(db: sqlite3.Connection) -> dict[str, object]:
        cursor = db.execute("SELECT * FROM words")
        cursor.row_factory = sqlite3.Row
        row = cursor.fetchone()
        assert row is not None
        return dict(row)

    path = tmp_path / "admin-audit.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior = "f2e6a5304b17"
    command.upgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO words (id, owner_id, headword, normalized_headword, progress, "
            "content_version, created_at, updated_at) "
            "VALUES ('w', 'u', 'cat', 'cat', 37, 5, '2026-01-01', '2026-01-01')"
        )
        db.execute("INSERT INTO word_translations VALUES ('t', 'w', 0, 'кот', 'кот')")
        db.execute("INSERT INTO tags VALUES ('g', 'u', 'Name', 'name')")
        db.execute("INSERT INTO word_tags VALUES ('u', 'w', 'g')")
        word = read_word(db)
    command.upgrade(config, "head")
    command.check(config)
    translations = [("t", "w", 0, "кот", "кот")]
    links = [("u", "w", "g")]
    event = ("a", "2026-01-01", "a", "u", "w", "delete")
    with sqlite3.connect(path) as db:
        version_before = db.execute("SELECT version_num FROM alembic_version").fetchone()
        assert read_word(db) == {
            **word,
            "edit_revision": 1,
            "manual_score_revision": 0,
            "verb_forms": None,
            "is_reviewed": 0,
            "review_token": None,
        }
        assert db.execute("SELECT * FROM word_translations").fetchall() == translations
        assert db.execute("SELECT * FROM word_tags").fetchall() == links
        assert db.execute("SELECT * FROM admin_word_audit").fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="admin_word_audit_action"):
            db.execute(
                "INSERT INTO admin_word_audit VALUES ('a', '2026-01-01', 'a', 'u', 'w', 'edit')"
            )
        db.execute("INSERT INTO admin_word_audit VALUES (?, ?, ?, ?, ?, ?)", event)
        db.execute("UPDATE words SET manual_score_revision = 7 WHERE id = 'w'")
    with pytest.raises(RuntimeError, match="admin word audit events"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert read_word(db) == {
            **word,
            "edit_revision": 1,
            "manual_score_revision": 7,
            "verb_forms": None,
            "is_reviewed": 0,
            "review_token": None,
        }
        assert db.execute("SELECT * FROM word_translations").fetchall() == translations
        assert db.execute("SELECT * FROM word_tags").fetchall() == links
        assert db.execute("SELECT * FROM admin_word_audit").fetchall() == [event]
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == version_before
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
