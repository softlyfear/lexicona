import asyncio
import sqlite3
from collections.abc import AsyncIterator
from datetime import timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from alembic import command
from fastapi import FastAPI
from httpx import ASGITransport, Response
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import bulk_words
from lexicona.config import Settings
from lexicona.infrastructure.db import Database, utcnow
from lexicona.infrastructure.models import AuthSession, Word, WordBulkReceipt, WordProgress
from lexicona.main import create_app
from tests.conftest import Client, add_word
from tests.test_app import alembic_config
from tests.test_words import set_progress

URL = "/api/words/bulk"


@pytest.fixture
async def app(tmp_path: Path) -> AsyncIterator[FastAPI]:
    settings = Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path}/bulk.db",
        tts_dir=tmp_path / "tts",
    )
    await asyncio.to_thread(command.upgrade, alembic_config(settings.database_url), "head")
    application = create_app(settings)
    yield application
    await application.state.db.dispose()


async def bulk(client: Client, key: str, action: str, *ids: str, **headers: str) -> Response:
    response = await client.post(
        URL, json={"ids": ids, "action": action}, headers={"Idempotency-Key": key, **headers}
    )
    assert response.headers["cache-control"] == "no-store"
    if response.status_code == 204:
        assert not response.content
    return response


async def receipt_keys(app: FastAPI) -> list[str]:
    database: Database = app.state.db
    async with database.sessions() as db:
        return list(await db.scalars(select(WordBulkReceipt.request_key)))


async def test_bulk_validation_is_strict(alice: Client, app: FastAPI) -> None:
    valid = {"ids": ["word"], "action": "exclude"}
    key = str(uuid4())
    for headers in [
        [],
        [("Idempotency-Key", "x" * 32)],
        [("Idempotency-Key", key.replace("-", "", 1))],
        [("Idempotency-Key", f"{{{key}}}")],
        [("Idempotency-Key", key), ("Idempotency-Key", key)],
    ]:
        result = await alice.post(URL, json=valid, headers=headers)
        assert result.status_code == 422 and result.headers["cache-control"] == "no-store"
    for body in [
        {},
        {"ids": [], "action": "exclude"},
        {"ids": ["word", "word"], "action": "exclude"},
        {"ids": [""], "action": "exclude"},
        {"ids": ["x" * 33], "action": "exclude"},
        {"ids": [1], "action": "exclude"},
        {"ids": ["word"], "action": "restore"},
        {**valid, "owner_id": "unexpected"},
        {**valid, "ids": [str(i) for i in range(501)]},
    ]:
        result = await alice.post(URL, json=body, headers={"Idempotency-Key": key})
        assert result.status_code == 422 and result.headers["cache-control"] == "no-store"
    assert (await bulk(alice, key, "exclude", *(str(i) for i in range(500)))).status_code == 404
    assert await receipt_keys(app) == []


@pytest.mark.parametrize("action", ["delete", "exclude", "learned"])
async def test_bulk_mixed_ownership_or_missing_is_atomic(
    app: FastAPI, alice: Client, bob: Client, anon: Client, action: str
) -> None:
    own = await add_word(alice, "cat", "кот")
    foreign = await add_word(bob, "dog", "пёс")
    key = uuid4().hex
    for unavailable in (foreign["id"], uuid4().hex):
        response = await bulk(alice, key, action, own["id"], unavailable)
        assert response.status_code == 404 and response.json() == {"detail": "word_not_found"}
    assert (await bulk(anon, key, action, own["id"])).status_code == 401
    assert (await bulk(alice, key, action, own["id"], **{"X-CSRF-Token": ""})).status_code == 403
    assert (
        await bulk(alice, key, action, own["id"], Origin="https://elsewhere.example")
    ).status_code == 403
    assert (await alice.get(f"/api/words/{own['id']}")).json() == own
    assert (await bob.get(f"/api/words/{foreign['id']}")).json() == foreign
    assert await receipt_keys(app) == []
    assert (await bulk(alice, key, action, own["id"], Origin="http://test")).status_code == 204
    assert (
        await bulk(alice, key, action, own["id"], **{"Sec-Fetch-Site": "cross-site"})
    ).status_code == 403
    assert (await bulk(alice, key, action, own["id"], **{"X-CSRF-Token": ""})).status_code == 403
    assert (await bulk(bob, key, action, foreign["id"])).status_code == 204
    assert await receipt_keys(app) == [key, key]


async def test_delete_is_serialized_replays_after_restart_and_keeps_history(
    app: FastAPI, alice: Client
) -> None:
    cat = await add_word(alice, "cat", "кот", tags=["pets"])
    dog = await add_word(alice, "dog", "пёс", tags=["pets"])
    started = await alice.post(
        "/api/training/sessions", json={"mode": "input", "direction": "en_ru", "size": "all"}
    )
    assert started.status_code == 201
    items = {item["prompt"]: item["id"] for item in started.json()["items"]}
    cat_answer = f"/api/training/items/{items['cat']}/answer"
    answered = (await alice.post(cat_answer, json={"text": "кот"})).json()
    assert answered["outcome"] == "answered"
    key = uuid4()
    responses = await asyncio.gather(
        bulk(alice, str(key), "delete", cat["id"], dog["id"]),
        bulk(alice, key.hex.upper(), "delete", dog["id"], cat["id"]),
    )
    assert [response.status_code for response in responses] == [204, 204]
    assert await receipt_keys(app) == [key.hex]
    conflict = await bulk(alice, key.hex, "learned", cat["id"], dog["id"])
    assert conflict.status_code == 409 and conflict.json() == {"detail": "idempotency_key_conflict"}
    assert (await bulk(alice, key.hex, "delete", cat["id"])).status_code == 409
    assert (await alice.get("/api/words", params={"training": "all"})).json() == []
    assert (await alice.post(cat_answer, json={"text": "кот"})).json() == {
        **answered,
        "progress": None,
    }
    unavailable = await alice.post(
        f"/api/training/items/{items['dog']}/answer", json={"text": "пёс"}
    )
    assert unavailable.json() == {
        "outcome": "unavailable",
        "reason": "word_deleted",
        "delta": 0,
        "progress": None,
    }

    database: Database = app.state.db
    async with database.sessions() as db:
        assert await db.scalar(text("PRAGMA foreign_keys")) == 1
        assert (await db.execute(text("PRAGMA foreign_key_check"))).all() == []
        assert await db.scalar(text("SELECT count(*) FROM word_translations")) == 0
        assert await db.scalar(text("SELECT count(*) FROM word_tags")) == 0
        assert await db.scalar(text("SELECT count(*) FROM word_progress")) == 0
        assert await db.scalar(text("SELECT count(*) FROM tags")) == 1
        assert await db.scalar(text("SELECT count(*) FROM answer_events")) == 1
        assert (
            await db.scalar(text("SELECT count(*) FROM training_items WHERE word_id IS NULL")) == 2
        )
    await database.dispose()

    restarted = create_app(app.state.settings)
    try:
        async with Client(transport=ASGITransport(app=restarted), base_url="http://test") as client:
            await client.login("alice")
            assert (await bulk(client, key.hex, "delete", dog["id"], cat["id"])).status_code == 204
    finally:
        await restarted.state.db.dispose()


async def test_bulk_state_versions_preserve_progress_and_schedules(
    app: FastAPI, alice: Client
) -> None:
    forms = {"past_simple": ["went"], "past_participle": ["gone"]}
    go = await add_word(alice, "go", "идти", verb_forms=forms)
    dog = await add_word(alice, "dog", "пёс")
    owl = await add_word(alice, "owl", "сова")
    ids = [go["id"], dog["id"]]
    await set_progress(app, go["id"], 37)
    go_path, dog_path = (f"/api/words/{word_id}" for word_id in ids)
    excluded_dog = await alice.patch(f"{dog_path}/training", json={"is_excluded": True})
    assert excluded_dog.status_code == 200
    first = uuid4().hex
    for key in (first, first, uuid4().hex):
        assert (await bulk(alice, key, "exclude", *ids)).status_code == 204
    assert (await alice.get(dog_path)).json() == excluded_dog.json()
    excluded_go = (await alice.get(go_path)).json()
    assert excluded_go["review_token"] is not None
    assert (await bulk(alice, uuid4().hex, "learned", *ids, owl["id"])).status_code == 204
    learned_go = (await alice.get(go_path)).json()
    assert learned_go["review_token"] != excluded_go["review_token"]
    assert (await bulk(alice, uuid4().hex, "learned", *ids, owl["id"])).status_code == 204
    assert (await alice.get(go_path)).json() == learned_go

    database: Database = app.state.db
    async with database.sessions() as db:
        for word_id, progress, excluded in [
            (go["id"], 37, True),
            (dog["id"], 0, True),
            (owl["id"], 0, False),
        ]:
            word = await db.get(Word, word_id)
            assert word is not None
            assert word.is_excluded is excluded and word.is_learned
            assert word.progress == progress and word.content_version == 1
            assert word.verb_forms == (forms if word_id == go["id"] else None)
            assert word.training_version == (2 if excluded else 1)
            assert word.edit_revision == 1
            schedule = await db.get(WordProgress, (word.owner_id, word.id))
            assert schedule is not None
            assert (schedule.stage, schedule.progress_version, schedule.review_count) == (0, 1, 0)
    # A replay acknowledges the completed intent but must not exclude again.
    assert (
        await alice.patch(f"/api/words/{go['id']}/training", json={"is_excluded": False})
    ).status_code == 200
    assert (await bulk(alice, first, "exclude", *ids)).status_code == 204
    assert (await alice.get(f"/api/words/{go['id']}")).json()["is_excluded"] is False


async def test_receipt_expiration_does_not_refresh_on_replay_and_new_intent_prunes(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word = await add_word(alice, "cat", "кот")
    now = utcnow()
    monkeypatch.setattr(bulk_words, "utcnow", lambda: now)
    first, second = uuid4().hex, uuid4().hex
    assert (await bulk(alice, first, "exclude", word["id"])).status_code == 204
    assert (await bulk(alice, second, "exclude", word["id"])).status_code == 204
    now += timedelta(hours=24, microseconds=-1)
    assert (await bulk(alice, first, "exclude", word["id"])).status_code == 204
    now += timedelta(microseconds=1)
    assert (await bulk(alice, first, "learned", word["id"])).status_code == 204
    assert await receipt_keys(app) == [first]


async def test_bulk_rolls_back_word_changes_if_receipt_commit_fails(
    app: FastAPI, alice: Client
) -> None:
    cat = await add_word(alice, "cat", "кот", tags=["pets"])
    dog = await add_word(alice, "dog", "пёс")
    database: Database = app.state.db
    async with database.sessions.begin() as db:
        await db.execute(text("CREATE TABLE parent (id INTEGER PRIMARY KEY)"))
        await db.execute(
            text(
                "CREATE TABLE child (id INTEGER REFERENCES parent(id) "
                "DEFERRABLE INITIALLY DEFERRED)"
            )
        )
        # Only commit fails; the word deletion and the receipt INSERT have succeeded.
        await db.execute(
            text(
                "CREATE TRIGGER reject_receipt_commit AFTER INSERT ON word_bulk_receipts "
                "BEGIN INSERT INTO child VALUES (1); END"
            )
        )
    key = uuid4().hex
    assert (await bulk(alice, key, "delete", cat["id"], dog["id"])).status_code == 500
    assert await receipt_keys(app) == []
    assert (await alice.get(f"/api/words/{cat['id']}")).json() == cat
    assert (await alice.get(f"/api/words/{dog['id']}")).json() == dog
    async with database.sessions.begin() as db:
        await db.execute(text("DROP TRIGGER reject_receipt_commit"))
    assert (await bulk(alice, key, "delete", cat["id"], dog["id"])).status_code == 204


async def test_bulk_checks_live_session_after_prior_writer_revokes_it(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word = await add_word(alice, "cat", "кот")
    database: Database = app.state.db
    attempted_lock = asyncio.Event()
    execute = AsyncSession.execute

    async def observe_lock(db: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            attempted_lock.set()
        return await execute(db, statement, *args, **kwargs)

    async with database.sessions() as writer:
        await writer.execute(text("BEGIN IMMEDIATE"))
        await writer.execute(delete(AuthSession))
        monkeypatch.setattr(AsyncSession, "execute", observe_lock)
        pending = asyncio.create_task(bulk(alice, uuid4().hex, "delete", word["id"]))
        try:
            await asyncio.wait_for(attempted_lock.wait(), timeout=3)
        finally:
            await writer.commit()
        assert (await asyncio.wait_for(pending, timeout=5)).status_code == 401
    assert await receipt_keys(app) == []
    await alice.login("alice")
    assert (await alice.get(f"/api/words/{word['id']}")).json() == word


def test_bulk_receipt_migration_downgrade_guards_only_unexpired_receipts(tmp_path: Path) -> None:
    path = tmp_path / "migration.db"
    cfg = alembic_config(f"sqlite+aiosqlite:///{path}")
    prev = "9ec7284a1bf0"
    command.upgrade(cfg, prev)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('owner', 'alice', 'hash', 0, 'medium', '2020-01-01')"
        )
    command.upgrade(cfg, "head")
    with sqlite3.connect(path) as db:
        db.execute("INSERT INTO word_bulk_receipts VALUES ('owner', 'key', 'digest', '2999-01-01')")
    with pytest.raises(RuntimeError, match="unexpired word bulk receipts"):
        command.downgrade(cfg, prev)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT request_key FROM word_bulk_receipts").fetchall() == [("key",)]
        db.execute("UPDATE word_bulk_receipts SET expires_at = '2000-01-01'")
    command.downgrade(cfg, prev)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT id FROM users").fetchall() == [("owner",)]
