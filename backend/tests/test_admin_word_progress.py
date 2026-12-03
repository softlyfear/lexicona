import asyncio
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from fastapi import FastAPI
from sqlalchemy import delete, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words
from lexicona.infrastructure.models import (
    AdminWordProgressAudit,
    TrainingItem,
    User,
    Word,
    WordProgress,
)
from tests.conftest import Client, add_word
from tests.test_admin_words import BASE, CAT, account, check, selected
from tests.test_admin_words import audit as word_audit
from tests.test_admin_words import operator as operator
from tests.test_app import alembic_config
from tests.test_srs import get_progress, progress_tuple, set_progress_state, start
from tests.test_words import set_progress

EMPTY_SCHEDULE = {
    "stage": 0,
    "has_review": False,
    "due_at": None,
    "last_review_at": None,
    "success_streak": 0,
    "review_count": 0,
    "lapse_count": 0,
}


async def audit(app: FastAPI) -> list[tuple[str, str, str, str]]:
    async with app.state.db.sessions() as db:
        rows = (await db.scalars(select(AdminWordProgressAudit))).all()
        assert all(row.id and row.created_at.tzinfo is None for row in rows)
        return [(row.actor_id, row.target_id, row.word_id, row.action) for row in rows]


async def path_for(owner: Client, word_id: str) -> str:
    return f"{await selected(owner)}/words/{word_id}/progress"


def confirmation(view: dict[str, Any]) -> dict[str, Any]:
    return {"reset_token": view["reset_token"], "confirm": True}


async def test_progress_access_and_confirmation(
    app: FastAPI, operator: Client, alice: Client, bob: Client, anon: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = await path_for(alice, word_id)
    target_id = await account(alice)
    actor_id = await account(operator)
    view = (await operator.get(path)).json()
    body = confirmation(view)
    score = {"reset_token": view["reset_token"], "progress": 32}
    for method, suffix, payload in [
        ("GET", "", None),
        ("POST", "/reset", body),
        ("PATCH", "", score),
    ]:
        check(await anon.request(method, path + suffix, json=payload), 401, "not_authenticated")
        for user in (alice, bob):
            check(await user.request(method, path + suffix, json=payload), 403, "admin_required")
        missing_owner = f"{BASE}/missing/words/{word_id}/progress"
        check(
            await operator.request(method, missing_owner + suffix, json=payload),
            404,
            "user_not_found",
        )
        for invalid_path in (await path_for(bob, word_id), await path_for(alice, "missing")):
            check(
                await operator.request(method, invalid_path + suffix, json=payload),
                404,
                "word_not_found",
            )
    check(await operator.get(path), 200)
    check(await operator.get(f"/api/words/{word_id}"), 404, "word_not_found")
    for invalid in (
        {"reset_token": body["reset_token"]},
        {"confirm": True},
        *({**body, "confirm": not_confirmed} for not_confirmed in (False, 1, "true")),
        {**body, "stage": 2},
    ):
        check(await operator.post(path + "/reset", json=invalid), 422)
    for invalid in (
        {"progress": 0},
        {"reset_token": view["reset_token"]},
        *({**score, "progress": value} for value in (True, "32", 32.0, -1, 101, None)),
        *({**score, "reset_token": value} for value in ("", 1, None)),
        {**score, "stage": 2},
        {**score, "confirm": True},
    ):
        check(await operator.patch(path, json=invalid), 422)
    del operator.headers["X-CSRF-Token"]
    check(await operator.post(path + "/reset", json=body), 403, "csrf_failed")
    check(await operator.patch(path, json=score), 403, "csrf_failed")
    operator.headers["X-CSRF-Token"] = operator.csrf
    check(
        await operator.post(path + "/reset", json=body, headers={"Origin": "https://example.com"}),
        403,
        "csrf_failed",
    )
    check(
        await operator.patch(path, json=score, headers={"Origin": "https://example.com"}),
        403,
        "csrf_failed",
    )
    check(await operator.patch(f"{BASE}/{target_id}", json={"is_blocked": True}), 200)
    assert (await operator.get(path)).json() == view
    assert await audit(app) == []
    async with app.state.db.sessions() as db:
        await db.execute(update(User).where(User.id == actor_id).values(is_admin=False))
        await db.commit()
    check(await operator.get(path), 403, "admin_required")
    check(await operator.post(path + "/reset", json=body), 403, "admin_required")
    check(await operator.patch(path, json=score), 403, "admin_required")
    assert await audit(app) == []
    assert await word_audit(app.state.db) == []


@pytest.mark.parametrize(
    "change", ["schedule", "answer", "training", "content", "absent", "appeared", "word"]
)
async def test_reset_token_cannot_be_used_for_a_different_snapshot(
    app: FastAPI, operator: Client, alice: Client, change: str
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = await path_for(alice, word_id)
    if change == "appeared":
        async with app.state.db.sessions() as db:
            await db.execute(delete(WordProgress).where(WordProgress.word_id == word_id))
            await db.commit()
    stale = (await operator.get(path)).json()
    if change == "schedule":
        # A generation change matters even if every visible field is unchanged.
        await set_progress_state(app, word_id, progress_version=2)
    elif change == "answer":
        item = (await start(alice, mode="input", purpose="scheduled", size=1))["items"][0]
        check(
            await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"}), 200
        )
    elif change == "training":
        personal = f"/api/words/{word_id}/training"
        for is_excluded in (True, False):
            check(await alice.patch(personal, json={"is_excluded": is_excluded}), 200)
    elif change == "content":
        check(
            await alice.put(f"/api/words/{word_id}", json={**CAT, "translations": ["кошка"]}), 200
        )
    elif change == "absent":
        async with app.state.db.sessions() as db:
            await db.execute(delete(WordProgress).where(WordProgress.word_id == word_id))
            await db.commit()
    elif change == "appeared":
        assert stale["schedule"] is None
        await start(alice, mode="input", size=1)
    else:
        other = await add_word(alice, "dog", "пёс")
        path = await path_for(alice, other["id"])
    current = (await operator.get(path)).json()
    assert current["reset_token"] != stale["reset_token"]
    if change == "schedule":
        assert current == {**stale, "reset_token": current["reset_token"]}
    check(await operator.post(path + "/reset", json=confirmation(stale)), 412, "progress_changed")
    check(
        await operator.patch(path, json={"reset_token": stale["reset_token"], "progress": 1}),
        412,
        "progress_changed",
    )
    assert (await operator.get(path)).json() == current
    assert await audit(app) == []
    assert await word_audit(app.state.db) == []
    if change == "absent":
        assert current["schedule"] is None
        reset = await operator.post(path + "/reset", json=confirmation(current))
        check(reset, 200)
        assert reset.json()["schedule"] == EMPTY_SCHEDULE
        assert (await get_progress(app, word_id)).progress_version == 2


async def test_progress_projection_keeps_one_wal_snapshot(
    app: FastAPI, operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = await path_for(alice, word_id)
    view = (await operator.get(path)).json()
    read_word, continue_read = asyncio.Event(), asyncio.Event()
    original = words.word_schedule

    async def pause_before_schedule(db: AsyncSession, word: Word) -> WordProgress | None:
        read_word.set()
        await continue_read.wait()
        return await original(db, word)

    item = (await start(alice, mode="input", purpose="scheduled", size=1))["items"][0]
    monkeypatch.setattr(words, "word_schedule", pause_before_schedule)
    pending = asyncio.create_task(operator.get(path))
    try:
        await asyncio.wait_for(read_word.wait(), timeout=3)
        check(
            await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"}), 200
        )
    finally:
        continue_read.set()
        result = await asyncio.wait_for(pending, timeout=5)
    check(result, 200)
    assert result.json() == view
    current = (await operator.get(path)).json()
    assert current["progress"] > 0 and current["schedule"]["review_count"] == 1
    assert current["reset_token"] != view["reset_token"]


async def test_reset_invalidates_pending_attempts_but_preserves_history(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот", tags=["pets"], note="a note"))["id"]
    path = await path_for(alice, word_id)
    completed = await start(alice, mode="input", purpose="scheduled", size=1)
    answered_path = f"/api/training/items/{completed['items'][0]['id']}/answer"
    answered = await alice.post(answered_path, json={"text": "кот"})
    check(answered, 200)
    session_path = f"/api/training/sessions/{completed['id']}"
    check(await alice.post(session_path + "/finish"), 200)
    historical_summary = (await alice.get(session_path + "/summary")).json()
    historical_stats = (await alice.get("/api/statistics")).json()
    assert historical_stats["total_answers"] == 1

    online = await start(alice, mode="input", size=1)
    pack = await alice.post("/api/training/offline-pack", json={"key": "a" * 32, "version": 3})
    check(pack, 200)
    offline = next(track for track in pack.json()["exercises"] if track["mode"] == "input")
    candidates = [(online["items"][0]["id"], "кот"), (offline["items"][0]["id"], "cat")]
    reviewed = datetime(2026, 1, 2, 3, 4, 5)
    due = reviewed + timedelta(days=14)
    await set_progress_state(
        app,
        word_id,
        stage=4,
        due_at=due,
        last_review_at=reviewed,
        success_streak=3,
        review_count=6,
        lapse_count=2,
    )
    before_version = (await get_progress(app, word_id)).progress_version
    response = await operator.get(path)
    check(response, 200)
    view = response.json()
    assert set(view) == {"progress", "schedule", "reset_token"}
    assert view["progress"] == answered.json()["progress"] > 0
    assert view["schedule"] == {
        "stage": 4,
        "has_review": True,
        "due_at": "2026-01-16T03:04:05Z",
        "last_review_at": "2026-01-02T03:04:05Z",
        "success_streak": 3,
        "review_count": 6,
        "lapse_count": 2,
    }
    assert datetime.fromisoformat(view["schedule"]["due_at"]) == due.replace(tzinfo=UTC)
    reset_path = path + "/reset"
    results = await asyncio.gather(
        *(operator.post(reset_path, json=confirmation(view)) for _ in range(2))
    )
    assert sorted(result.status_code for result in results) == [200, 412]
    reset, stale = sorted(results, key=lambda result: result.status_code)
    check(reset, 200)
    check(stale, 412, "progress_changed")
    after = reset.json()
    assert after["reset_token"] != view["reset_token"]
    assert (
        after
        == (await operator.get(path)).json()
        == {
            "progress": 0,
            "schedule": EMPTY_SCHEDULE,
            "reset_token": after["reset_token"],
        }
    )
    async with app.state.db.sessions() as db:
        for item_id, expected in candidates:
            item = await db.get(TrainingItem, item_id)
            assert item is not None
            assert item.outcome is None and item.answered_at is None
            assert item.expected_answers == [expected]
            assert item.word_training_version == 1
    for item_id, answer in candidates:
        result = await alice.post(f"/api/training/items/{item_id}/answer", json={"text": answer})
        check(result, 200)
        assert result.json()["outcome"] == "unavailable"
        assert result.json()["progress"] == result.json()["delta"] == 0
    assert (await operator.get(path)).json() == after
    assert progress_tuple(await get_progress(app, word_id)) == (
        0,
        False,
        None,
        None,
        0,
        0,
        0,
        before_version + 1,
    )
    replay = await alice.post(answered_path, json={"text": "ignored"})
    check(replay, 200)
    assert replay.json() == {**answered.json(), "progress": 0}
    assert (await alice.get(session_path + "/summary")).json() == historical_summary
    assert (await alice.get("/api/statistics")).json() == historical_stats
    async with app.state.db.sessions() as db:
        word = await db.get(Word, word_id)
        assert word is not None
        assert (word.content_version, word.edit_revision, word.training_version) == (1, 1, 2)
    assert await audit(app) == [(await account(operator), await account(alice), word_id, "reset")]


async def test_score_only_preserves_history_schedule_and_open_training(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот", tags=["pets"], note="a note"))["id"]
    path = await path_for(alice, word_id)
    word_path = path.removesuffix("/progress")
    completed = await start(alice, mode="input", purpose="scheduled", size=1)
    history_path = f"/api/training/sessions/{completed['id']}"
    past_item = completed["items"][0]["id"]
    check(await alice.post(f"/api/training/items/{past_item}/answer", json={"text": "кот"}), 200)
    check(await alice.post(history_path + "/finish"), 200)
    summary = (await alice.get(history_path + "/summary")).json()
    before_stats = (await alice.get("/api/statistics")).json()
    pending = (await start(alice, mode="input", size=1))["items"][0]
    before_word = (await operator.get(word_path)).json()
    before = (await operator.get(path)).json()
    schedule = progress_tuple(await get_progress(app, word_id))
    payload = {"progress": 41, "reset_token": before["reset_token"]}
    results = await asyncio.gather(*(operator.patch(path, json=payload) for _ in range(2)))
    saved, stale = sorted(results, key=lambda response: response.status_code)
    check(saved, 200)
    check(stale, 412, "progress_changed")
    after = saved.json()
    assert after["progress"] == 41
    assert after["schedule"] == before["schedule"]
    assert after["reset_token"] != before["reset_token"]
    check(await operator.post(path + "/reset", json=confirmation(before)), 412, "progress_changed")
    noop = await operator.patch(path, json={"progress": 41, "reset_token": after["reset_token"]})
    check(noop, 200)
    assert noop.json() == after == (await operator.get(path)).json()
    after_word = (await operator.get(word_path)).json()
    assert after_word == {**before_word, "progress": 41, "updated_at": after_word["updated_at"]}
    assert progress_tuple(await get_progress(app, word_id)) == schedule
    assert (await alice.get(history_path + "/summary")).json() == summary
    assert (await alice.get("/api/statistics")).json() == before_stats
    async with app.state.db.sessions() as db:
        word = await db.get(Word, word_id)
        assert word is not None
        assert (word.content_version, word.edit_revision, word.training_version) == (1, 1, 1)
    answered = await alice.post(f"/api/training/items/{pending['id']}/answer", json={"text": "кот"})
    check(answered, 200)
    answer = answered.json()
    assert answer["outcome"] == "answered" and answer["delta"] > 0
    assert answer["progress"] == 41 + answer["delta"]
    assert (await alice.get(history_path + "/summary")).json() == summary
    assert await audit(app) == []
    assert await word_audit(app.state.db) == [
        (await account(operator), await account(alice), word_id, "update")
    ]


async def test_manual_score_round_trip_invalidates_old_score_and_reset_tokens(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = await path_for(alice, word_id)
    await set_progress(app, word_id, 36)
    original = (await operator.get(path)).json()
    current = original
    for score in (73, 36):
        response = await operator.patch(
            path, json={"reset_token": current["reset_token"], "progress": score}
        )
        check(response, 200)
        current = response.json()
        assert current["progress"] == score
    assert current["progress"] == original["progress"]
    assert current["schedule"] == original["schedule"]

    check(
        await operator.patch(path, json={"reset_token": original["reset_token"], "progress": 41}),
        412,
        "progress_changed",
    )
    check(
        await operator.post(path + "/reset", json=confirmation(original)), 412, "progress_changed"
    )
    assert (await operator.get(path)).json() == current
    noop = await operator.patch(path, json={"reset_token": current["reset_token"], "progress": 36})
    check(noop, 200)
    assert noop.json() == current
    fresh = await operator.patch(path, json={"reset_token": current["reset_token"], "progress": 41})
    check(fresh, 200)
    assert fresh.json()["progress"] == 41
    reset = await operator.post(path + "/reset", json=confirmation(fresh.json()))
    check(reset, 200)
    assert reset.json()["progress"] == 0
    assert reset.json()["schedule"] == EMPTY_SCHEDULE
    assert reset.json()["reset_token"] != fresh.json()["reset_token"]
    async with app.state.db.sessions() as db:
        word = await db.get(Word, word_id)
        assert word is not None
        assert word.manual_score_revision == 3  # Neither the no-op nor reset advances it.
    event = (await account(operator), await account(alice), word_id)
    assert await word_audit(app.state.db) == [(*event, "update")] * 3
    assert await audit(app) == [(*event, "reset")]


async def test_score_only_does_not_create_missing_schedule_or_change_inactive_flags(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = await path_for(alice, word_id)
    personal = f"/api/words/{word_id}"
    check(await alice.patch(personal + "/training", json={"is_excluded": True}), 200)
    check(await alice.patch(personal + "/learned", json={"is_learned": True}), 200)
    async with app.state.db.sessions() as db:
        await db.execute(delete(WordProgress).where(WordProgress.word_id == word_id))
        await db.commit()
    view = (await operator.get(path)).json()
    assert view["schedule"] is None
    assert view["progress"] == 0
    updated = await operator.patch(path, json={"reset_token": view["reset_token"], "progress": 100})
    check(updated, 200)
    assert updated.json()["progress"] == 100
    assert updated.json()["schedule"] is None
    check(
        await operator.patch(
            path, json={"reset_token": updated.json()["reset_token"], "progress": 0}
        ),
        200,
    )
    projection = (await alice.get(personal)).json()
    assert projection["is_excluded"] and projection["is_learned"]
    assert projection["progress"] == 0
    assert (await operator.get(path)).json()["schedule"] is None


@pytest.mark.parametrize("failure", ["audit", "commit", None])
async def test_reset_transaction_preserves_word_content_and_flags(
    app: FastAPI, operator: Client, alice: Client, failure: str | None
) -> None:
    word_id = (await add_word(alice, "cat", "кот", tags=["pets"], note="a note"))["id"]
    path = await path_for(alice, word_id)
    personal = f"/api/words/{word_id}"
    check(await alice.patch(personal + "/training", json={"is_excluded": True}), 200)
    check(await alice.patch(personal + "/learned", json={"is_learned": True}), 200)
    await set_progress(app, word_id, 37)
    await set_progress_state(app, word_id, stage=1, has_review=True, progress_version=7)
    word_path = path.removesuffix("/progress")
    before = (await operator.get(word_path)).json()
    view = (await operator.get(path)).json()
    async with app.state.db.sessions() as db:
        if failure == "audit":
            await db.execute(
                text(
                    "CREATE TRIGGER reject_audit BEFORE INSERT ON admin_word_progress_audit "
                    "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
                )
            )
        elif failure == "commit":
            await db.execute(text("CREATE TABLE parent (id INTEGER PRIMARY KEY)"))
            await db.execute(
                text(
                    "CREATE TABLE child (id INTEGER REFERENCES parent(id) "
                    "DEFERRABLE INITIALLY DEFERRED)"
                )
            )
            await db.execute(
                text(
                    "CREATE TRIGGER reject_commit AFTER INSERT ON admin_word_progress_audit "
                    "BEGIN INSERT INTO child VALUES (1); END"
                )
            )
        await db.commit()
    reset = await operator.post(path + "/reset", json=confirmation(view))
    if failure:
        check(reset, 500, "admin_word_database_error")
        assert (await operator.get(path)).json() == view
        assert (await operator.get(word_path)).json() == before
        assert (await get_progress(app, word_id)).progress_version == 7
        assert await audit(app) == []
    else:
        check(reset, 200)
        after = (await operator.get(word_path)).json()
        assert after["is_excluded"] and after["is_learned"]
        assert after == {**before, "progress": 0, "updated_at": after["updated_at"]}
        assert (await get_progress(app, word_id)).progress_version == 8
        check(await operator.delete(word_path, headers={"If-Match": after["edit_token"]}), 204)
        assert await audit(app) == [
            (await account(operator), await account(alice), word_id, "reset")
        ]


def test_manual_score_revision_migration_preserves_existing_word_data(tmp_path: Path) -> None:
    path = tmp_path / "manual-score.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior = "25e8a3512afa"
    command.upgrade(config, prior)
    insert = (
        "INSERT INTO words (id, owner_id, headword, normalized_headword, progress, "
        "training_version, content_version, edit_revision, created_at, updated_at) "
        "VALUES (?, 'u', ?, ?, 36, 3, 4, 5, '2026-01-01', '2026-01-01')"
    )
    existing_columns = (
        "SELECT progress, training_version, content_version, edit_revision FROM words ORDER BY id"
    )
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute(insert, ("w", "cat", "cat"))
    command.upgrade(config, "13b2b760d06f")
    with sqlite3.connect(path) as db:
        assert db.execute(existing_columns).fetchall() == [(36, 3, 4, 5)]
        assert db.execute("SELECT manual_score_revision FROM words").fetchall() == [(0,)]
        db.execute(insert, ("x", "dog", "dog"))
        assert db.execute("SELECT manual_score_revision FROM words ORDER BY id").fetchall() == [
            (0,),
            (0,),
        ]
        db.execute("UPDATE words SET manual_score_revision = 2 WHERE id = 'w'")
    command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert db.execute(existing_columns).fetchall() == [(36, 3, 4, 5), (36, 3, 4, 5)]
        assert "manual_score_revision" not in {
            column[1] for column in db.execute("PRAGMA table_info(words)")
        }


def test_progress_audit_migration_is_additive_and_guards_downgrade(tmp_path: Path) -> None:
    path = tmp_path / "progress-audit.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior = "597a69e52db7"
    command.upgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO admin_word_audit VALUES ('a', '2026-01-01', 'actor', 'u', 'w', 'create')"
        )
        existing_audit = db.execute("SELECT * FROM admin_word_audit").fetchall()
    command.upgrade(config, "head")
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM admin_word_audit").fetchall() == existing_audit
        assert [row[1] for row in db.execute("PRAGMA table_info(admin_word_progress_audit)")] == [
            "id",
            "created_at",
            "actor_id",
            "target_id",
            "word_id",
            "action",
        ]
        insert = "INSERT INTO admin_word_progress_audit VALUES (?, ?, ?, ?, ?, ?)"
        with pytest.raises(sqlite3.IntegrityError, match="admin_word_progress_audit_action"):
            db.execute(insert, ("b", "2026-01-02", "actor", "u", "w", "edit"))
        row = ("b", "2026-01-02", "actor", "u", "w", "reset")
        db.execute(insert, row)
    with pytest.raises(RuntimeError, match="admin word progress audit events"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM admin_word_progress_audit").fetchall() == [row]
