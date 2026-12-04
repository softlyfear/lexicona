import asyncio
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from fastapi import FastAPI
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.domain.progress import Difficulty
from lexicona.infrastructure.models import (
    AdminTrainingAudit,
    AnswerEvent,
    TrainingItem,
    TrainingSession,
    User,
    Word,
)
from lexicona.interfaces.http import admin_scope
from lexicona.interfaces.http.deps import Auth
from lexicona.interfaces.http.routers import training
from lexicona.interfaces.http.routers.admin import require_admin
from tests.conftest import Client, add_word
from tests.test_admin_words import BASE, account, check
from tests.test_admin_words import operator as operator
from tests.test_app import alembic_config
from tests.test_srs import get_progress, start
from tests.test_training_offline import KEY, PACK

CONFIRM = {"confirm": True}
ROW_FIELDS = {
    "id",
    "mode",
    "direction",
    "purpose",
    "status",
    "created_at",
    "finished_at",
    "is_offline",
    "offline_retired",
}


def list_path(owner_id: str) -> str:
    return f"{BASE}/{owner_id}/training/sessions"


def personal_path(session_id: str) -> str:
    return f"/api/training/sessions/{session_id}"


def answer_path(item: dict[str, Any]) -> str:
    return f"/api/training/items/{item['id']}/answer"


async def audit(app: FastAPI) -> list[tuple[str, str, str, str]]:
    async with app.state.db.sessions() as db:
        rows = (await db.scalars(select(AdminTrainingAudit))).all()
        assert all(row.id and row.created_at.tzinfo is None for row in rows)
        return [(row.actor_id, row.target_id, row.session_id, row.action) for row in rows]


async def test_training_session_access_confirmation_and_owner_checks(
    app: FastAPI, operator: Client, alice: Client, bob: Client, anon: Client
) -> None:
    await add_word(alice, "cat", "кот")
    alice_id, bob_id, actor_id = await asyncio.gather(
        account(alice), account(bob), account(operator)
    )
    session_id = (await start(alice, mode="input", size=1))["id"]
    path = f"{list_path(alice_id)}/{session_id}"
    finish = f"{path}/finish"
    for method, suffix, payload in (
        ("GET", "", None),
        ("GET", f"/{session_id}", None),
        ("POST", f"/{session_id}/finish", CONFIRM),
    ):
        endpoint = list_path(alice_id) + suffix
        check(await anon.request(method, endpoint, json=payload), 401, "not_authenticated")
        for user in (alice, bob):
            check(await user.request(method, endpoint, json=payload), 403, "admin_required")
        check(
            await operator.request(method, list_path("missing") + suffix, json=payload),
            404,
            "user_not_found",
        )
        if suffix:
            check(
                await operator.request(method, list_path(bob_id) + suffix, json=payload),
                404,
                "session_not_found",
            )
    check(await operator.get(list_path(bob_id)), 200)
    assert (await operator.get(list_path(bob_id))).json() == {"items": [], "next_offset": None}
    check(await operator.get(personal_path(session_id)), 404, "session_not_found")
    check(await operator.get(personal_path(session_id) + "/summary"), 404, "session_not_found")
    check(await operator.post(personal_path(session_id) + "/finish"), 404, "session_not_found")
    check(await operator.get(path + "?include=items"), 422, "invalid_admin_training_query")
    check(
        await operator.post(finish + "?owner_id=other", json=CONFIRM),
        422,
        "invalid_admin_training_query",
    )
    for invalid in (
        None,
        {},
        {"confirm": False},
        {"confirm": 1},
        {"confirm": "true"},
        {"confirm": True, "owner_id": bob_id},
    ):
        check(await operator.post(finish, json=invalid), 422)
    del operator.headers["X-CSRF-Token"]
    check(await operator.get(path), 200)
    check(await operator.post(finish, json=CONFIRM), 403, "csrf_failed")
    operator.headers["X-CSRF-Token"] = operator.csrf
    for headers in ({"Origin": "https://example.com"}, {"Sec-Fetch-Site": "same-site"}):
        check(await operator.post(finish, headers=headers, json=CONFIRM), 403, "csrf_failed")
    async with app.state.db.sessions() as db:
        await db.execute(update(User).where(User.id == actor_id).values(is_admin=False))
        await db.commit()
    check(await operator.get(list_path(alice_id)), 403, "admin_required")
    check(await operator.get(path), 403, "admin_required")
    check(await operator.post(finish, json=CONFIRM), 403, "admin_required")
    assert await audit(app) == []


async def test_paginated_training_rows_have_stable_order_and_only_metadata(
    app: FastAPI, operator: Client, alice: Client, bob: Client
) -> None:
    alice_id, bob_id = await asyncio.gather(account(alice), account(bob))
    path = list_path(alice_id)
    async with app.state.db.sessions() as db:
        for index in range(101):
            db.add(
                TrainingSession(
                    id=f"session-{index:03d}",
                    owner_id=alice_id,
                    mode="input",
                    difficulty=Difficulty.MEDIUM,
                    direction="en_ru",
                    created_at=datetime(2026, 1, 2 if index else 1),
                )
            )
        db.add(
            TrainingSession(
                id="other-owner",
                owner_id=bob_id,
                mode="input",
                difficulty=Difficulty.MEDIUM,
                direction="en_ru",
                created_at=datetime(2026, 1, 3),
            )
        )
        await db.commit()
    for invalid in (
        "?limit=0",
        "?limit=101",
        "?limit=no",
        "?offset=-1",
        "?offset=9223372036854775808",
        "?owner_id=other",
    ):
        check(await operator.get(path + invalid), 422)
    result = await operator.get(path)
    check(result, 200)
    first = result.json()
    assert set(first) == {"items", "next_offset"}
    assert first["next_offset"] == 50
    assert [row["id"] for row in first["items"]] == [
        f"session-{index:03d}" for index in range(1, 51)
    ]
    assert all(set(row) == ROW_FIELDS for row in first["items"])
    assert first["items"][0]["created_at"] == "2026-01-02T00:00:00Z"
    assert first["items"][0]["finished_at"] is None
    second = (await operator.get(path, params={"offset": 50})).json()
    assert second["next_offset"] == 100
    assert second["items"][-1]["id"] == "session-100"
    final = (await operator.get(path, params={"limit": 100, "offset": 100})).json()
    assert final["next_offset"] is None
    assert [row["id"] for row in final["items"]] == ["session-000"]
    far = await operator.get(path, params={"offset": 2**63 - 1})
    check(far, 200)
    assert far.json() == {"items": [], "next_offset": None}


async def test_finish_preserves_results_and_projects_only_aggregate_history(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    alice_id, actor_id = await asyncio.gather(account(alice), account(operator))
    word_id = (await add_word(alice, "cat secret prompt", "secret answer key"))["id"]
    await add_word(alice, "dog", "пёс")
    session = await start(alice, mode="input", purpose="scheduled", size="all")
    answered = next(item for item in session["items"] if item["word_id"] == word_id)
    open_item = next(item for item in session["items"] if item is not answered)
    original = await alice.post(answer_path(answered), json={"text": "secret wrong submission"})
    check(original, 200)
    personal = personal_path(session["id"])
    summary = (await alice.get(personal + "/summary")).json()
    assert summary["first_attempt"]["incorrect"] == 1
    assert summary["completion"]["pending"] == 2
    path = f"{list_path(alice_id)}/{session['id']}"
    async with app.state.db.sessions() as db:
        # All rows beyond training_sessions, including raw snapshots, must be unchanged.
        queries = [
            text("SELECT * FROM training_items ORDER BY id"),
            text("SELECT * FROM answer_events ORDER BY id"),
            text("SELECT * FROM words ORDER BY id"),
            text("SELECT * FROM word_progress ORDER BY word_id"),
        ]
        before = [(await db.execute(query)).all() for query in queries]
    before_view = (await operator.get(path)).json()
    assert before_view == {"session": before_view["session"], "summary": summary}
    finished = await operator.post(
        path + "/finish", json=CONFIRM, headers={"Origin": "http://test"}
    )
    check(finished, 200)
    row = finished.json()
    assert set(row) == ROW_FIELDS
    assert row == {
        **before_view["session"],
        "status": "finished",
        "finished_at": row["finished_at"],
    }
    assert datetime.fromisoformat(row["finished_at"]).tzinfo == UTC
    response = await operator.get(path)
    check(response, 200)
    assert response.json() == {"session": row, "summary": summary}
    assert "secret" not in response.text
    check(await operator.post(path + "/finish", json=CONFIRM), 409, "session_not_active")
    for item, answer in ((answered, "secret answer key"), (open_item, "пёс")):
        check(await alice.post(answer_path(item), json={"text": answer}), 409, "session_finished")
    assert (await alice.get(personal + "/summary")).json() == summary
    assert (await alice.post(personal + "/finish")).json() == {
        "id": session["id"],
        "status": "finished",
        "finished_at": row["finished_at"].removesuffix("Z"),
    }
    async with app.state.db.sessions() as db:
        assert [(await db.execute(query)).all() for query in queries] == before
    assert await audit(app) == [(actor_id, alice_id, session["id"], "finish")]


async def test_training_summary_uses_target_statistics_boundary(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    alice_id, actor_id = await asyncio.gather(account(alice), account(operator))
    await add_word(alice, "cat", "кот")
    session = await start(alice, mode="input")
    async with app.state.db.sessions() as db:
        await db.execute(
            update(TrainingSession)
            .where(TrainingSession.id == session["id"])
            .values(created_at=datetime(2026, 1, 2))
        )
        await db.execute(
            update(User)
            .where(User.id == actor_id)
            .values(statistics_started_at=datetime(2026, 1, 1))
        )
        await db.execute(
            update(User)
            .where(User.id == alice_id)
            .values(statistics_started_at=datetime(2026, 1, 3))
        )
        await db.execute(
            update(TrainingItem)
            .where(TrainingItem.id == session["items"][0]["id"])
            .values(outcome="skipped", answered_at=datetime(2026, 1, 2))
        )
        await db.commit()
    result = await operator.get(f"{list_path(alice_id)}/{session['id']}")
    check(result, 200)
    summary = result.json()["summary"]
    assert summary == (await alice.get(personal_path(session["id"]) + "/summary")).json()
    assert summary["first_attempt"]["unknown"] == 1
    assert summary["first_attempt"]["accuracy_percent"] is None


async def test_offline_session_finish_is_protected_and_pending_answer_survives(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    await add_word(alice, "cat", "кот")
    pack = await alice.post(PACK, json=KEY)
    check(pack, 200)
    offline = pack.json()
    path = f"{list_path(await account(alice))}/{offline['id']}"
    before = await operator.get(path)
    check(before, 200)
    assert before.json()["session"]["is_offline"] is True
    assert before.json()["session"]["status"] == "active"
    check(await operator.post(path + "/finish", json=CONFIRM), 409, "offline_session_protected")
    assert (await operator.get(path)).json() == before.json()
    assert await audit(app) == []
    answer = await alice.post(answer_path(offline["items"][0]), json={"text": "кот"})
    check(answer, 200)
    assert answer.json()["correct"] is True


async def test_training_detail_materializes_one_snapshot_with_auth(
    app: FastAPI, operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    await add_word(alice, "cat", "кот")
    session = await start(alice, mode="input")
    alice_id, actor_id = await asyncio.gather(account(alice), account(operator))
    path = f"{list_path(alice_id)}/{session['id']}"
    before = (await operator.get(path)).json()
    checked, proceed = asyncio.Event(), asyncio.Event()

    async def pause_before_owned_data(auth: Auth) -> None:
        await require_admin(auth)
        checked.set()
        await proceed.wait()

    monkeypatch.setattr(admin_scope, "require_admin", pause_before_owned_data)
    pending = asyncio.create_task(operator.get(path))
    try:
        await asyncio.wait_for(checked.wait(), timeout=3)
        check(await alice.post(answer_path(session["items"][0]), json={"text": "кот"}), 200)
        check(await alice.post(personal_path(session["id"]) + "/finish"), 200)
        async with app.state.db.sessions() as db:
            await db.execute(update(User).where(User.id == actor_id).values(is_admin=False))
            await db.commit()
    finally:
        proceed.set()
        result = await asyncio.wait_for(pending, timeout=5)
    check(result, 200)
    assert result.json() == before
    check(await operator.get(path), 403, "admin_required")


async def test_finish_rechecks_admin_after_acquiring_the_writer_lock(
    app: FastAPI, operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    await add_word(alice, "cat", "кот")
    session = await start(alice, mode="input")
    alice_id, actor_id = await asyncio.gather(account(alice), account(operator))
    path = f"{list_path(alice_id)}/{session['id']}/finish"
    lock_attempted = asyncio.Event()
    execute = AsyncSession.execute

    async def observe_finish_lock(
        db: AsyncSession, statement: Any, *args: Any, **kwargs: Any
    ) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            lock_attempted.set()
        return await execute(db, statement, *args, **kwargs)

    async with app.state.db.sessions() as writer:
        await writer.execute(text("BEGIN IMMEDIATE"))
        await writer.execute(update(User).where(User.id == actor_id).values(is_admin=False))
        monkeypatch.setattr(AsyncSession, "execute", observe_finish_lock)
        pending = asyncio.create_task(operator.post(path, json=CONFIRM))
        try:
            await asyncio.wait_for(lock_attempted.wait(), timeout=3)
        finally:
            await writer.commit()
            result = await asyncio.wait_for(pending, timeout=5)
    check(result, 403, "admin_required")
    assert await audit(app) == []
    assert (await alice.get(personal_path(session["id"]))).json()["status"] == "active"


@pytest.mark.parametrize("answer_first", [False, True])
async def test_admin_finish_serializes_with_training_answer(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    answer_first: bool,
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    alice_id, actor_id = await asyncio.gather(account(alice), account(operator))
    session = await start(alice, mode="input", purpose="scheduled", size=1)
    path = f"{list_path(alice_id)}/{session['id']}/finish"
    paused, proceed, lock_attempted = asyncio.Event(), asyncio.Event(), asyncio.Event()
    if answer_first:
        updated_state = training._updated_item_state
        execute = AsyncSession.execute

        async def pause_with_answer_lock(*args: Any) -> Any:
            paused.set()
            await proceed.wait()
            return await updated_state(*args)

        async def observe_finish_lock(
            db: AsyncSession, statement: Any, *args: Any, **kwargs: Any
        ) -> Any:
            if str(statement) == "BEGIN IMMEDIATE":
                lock_attempted.set()
            return await execute(db, statement, *args, **kwargs)

        monkeypatch.setattr(training, "_updated_item_state", pause_with_answer_lock)
        monkeypatch.setattr(AsyncSession, "execute", observe_finish_lock)
    else:
        load_item = training._owned_item_and_word

        async def pause_with_stale_active_item(*args: Any) -> Any:
            result = await load_item(*args)
            assert result[0].session.status == "active"
            paused.set()
            await proceed.wait()
            return result

        monkeypatch.setattr(training, "_owned_item_and_word", pause_with_stale_active_item)
    url = answer_path(session["items"][0])
    answering = asyncio.create_task(alice.post(url, json={"text": "кот"}))
    try:
        await asyncio.wait_for(paused.wait(), timeout=3)
        if answer_first:
            finishing = asyncio.create_task(operator.post(path, json=CONFIRM))
            try:
                await asyncio.wait_for(lock_attempted.wait(), timeout=3)
            finally:
                proceed.set()
                finished = await asyncio.wait_for(finishing, timeout=5)
        else:
            finished = await operator.post(path, json=CONFIRM)
    finally:
        proceed.set()
        answer = await asyncio.wait_for(answering, timeout=5)
    check(finished, 200)
    if answer_first:
        check(answer, 200)
        assert answer.json()["correct"] is True
        replay = await alice.post(url, json={"text": "different"})
        check(replay, 200)
        assert replay.json() == answer.json()
    else:
        check(answer, 409, "session_finished")
    assert (await get_progress(app, word_id)).review_count == int(answer_first)
    async with app.state.db.sessions() as db:
        word = await db.get(Word, word_id)
        assert word is not None
        assert word.progress == (answer.json()["delta"] if answer_first else 0)
        assert len((await db.scalars(select(AnswerEvent))).all()) == int(answer_first)
    assert await audit(app) == [(actor_id, alice_id, session["id"], "finish")]


@pytest.mark.parametrize("failure", ["audit", "commit"])
async def test_finish_rolls_back_if_audit_or_commit_fails(
    app: FastAPI, operator: Client, alice: Client, failure: str
) -> None:
    await add_word(alice, "cat", "кот")
    session = await start(alice, mode="input")
    path = f"{list_path(await account(alice))}/{session['id']}"
    async with app.state.db.sessions() as db:
        if failure == "audit":
            await db.execute(
                text(
                    "CREATE TRIGGER reject_audit BEFORE INSERT ON admin_training_audit "
                    "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
                )
            )
        else:
            await db.execute(text("CREATE TABLE parent (id INTEGER PRIMARY KEY)"))
            await db.execute(
                text(
                    "CREATE TABLE child (id INTEGER REFERENCES parent(id) "
                    "DEFERRABLE INITIALLY DEFERRED)"
                )
            )
            await db.execute(
                text(
                    "CREATE TRIGGER reject_commit AFTER INSERT ON admin_training_audit "
                    "BEGIN INSERT INTO child VALUES (1); END"
                )
            )
        await db.commit()
    before = (await operator.get(path)).json()
    check(await operator.post(path + "/finish", json=CONFIRM), 500, "admin_training_database_error")
    assert (await operator.get(path)).json() == before
    assert await audit(app) == []
    check(await alice.post(answer_path(session["items"][0]), json={"text": "кот"}), 200)


def test_training_audit_migration_preserves_history_and_guards_downgrade(tmp_path: Path) -> None:
    path = tmp_path / "admin-training.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior, revision = "2c45a27a8f9b", "25e8a3512afa"
    command.upgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO training_sessions (id, owner_id, mode, direction, difficulty, created_at) "
            "VALUES ('s', 'u', 'input', 'en_ru', 'medium', '2026-01-02')"
        )
        db.execute(
            "INSERT INTO training_items (id, session_id, word_content_version, position, prompt, "
            "options, expected_answers, submitted_text, outcome, is_correct, delta, answered_at) "
            """VALUES ('i', 's', 1, 0, 'word', '[]', '["answer"]', 'answer', 'answered', 1, 1,
                '2026-01-02')"""
        )
        db.execute(
            "INSERT INTO answer_events (id, owner_id, item_id, session_id, word_id, created_at, "
            "mode, direction, purpose, correct, delta) "
            "VALUES ('e', 'u', 'i', 's', 'w', '2026-01-02', 'input', 'en_ru', 'free', 1, 1)"
        )
        queries = (
            "SELECT * FROM training_sessions",
            "SELECT * FROM training_items",
            "SELECT * FROM answer_events",
        )
        before = [db.execute(query).fetchall() for query in queries]
    command.upgrade(config, revision)
    insert = "INSERT INTO admin_training_audit VALUES (?, ?, ?, ?, ?, ?)"
    event = ("a", "2026-01-03", "actor", "u", "s", "finish")
    with sqlite3.connect(path) as db:
        assert [db.execute(query).fetchall() for query in queries] == before
        assert [row[1] for row in db.execute("PRAGMA table_info(admin_training_audit)")] == [
            "id",
            "created_at",
            "actor_id",
            "target_id",
            "session_id",
            "action",
        ]
        assert db.execute("PRAGMA foreign_key_list(admin_training_audit)").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="admin_training_audit_action"):
            db.execute(insert, (*event[:-1], "edit"))
        db.execute(insert, event)
    with pytest.raises(RuntimeError, match="admin training audit events"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert [db.execute(query).fetchall() for query in queries] == before
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (revision,)
        assert db.execute("SELECT * FROM admin_training_audit").fetchall() == [event]
