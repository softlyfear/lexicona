import asyncio
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from fastapi import FastAPI
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application.tags import owns_tags
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import AdminTagAudit, User, Word
from lexicona.interfaces.http.routers import auth
from tests.conftest import Client, add_word
from tests.test_admin_words import CAT, account, check, selected
from tests.test_admin_words import operator as operator
from tests.test_app import alembic_config
from tests.test_auth import TRAINING
from tests.test_srs import get_progress, progress_tuple


async def tag_audit(db: Database) -> list[tuple[str, str, str, str]]:
    async with db.sessions() as session:
        rows = (
            await session.scalars(select(AdminTagAudit).order_by(AdminTagAudit.created_at))
        ).all()
        assert all(row.id and row.created_at.tzinfo is None for row in rows)
        return [(row.actor_id, row.target_id, row.tag_id, row.action) for row in rows]


@pytest.mark.parametrize(
    ("method", "suffix", "data"),
    [
        ("POST", "", {"name": "new"}),
        ("PUT", "/{id}", {"name": "new", "expected_name": "original"}),
        ("POST", "/{id}/delete", {"expected_name": "original"}),
    ],
)
async def test_tag_writes_require_live_admin_csrf_origin_and_selected_owner(
    app: FastAPI,
    operator: Client,
    alice: Client,
    bob: Client,
    anon: Client,
    method: str,
    suffix: str,
    data: dict[str, str],
) -> None:
    target = await selected(alice)
    original = (await add_word(alice, "cat", "кот", tags=["original"]))["tags"][0]
    foreign = (await add_word(bob, "fox", "лиса", tags=["foreign"]))["tags"][0]
    path = f"{target}/tags{suffix.format(id=original['id'])}"
    check(await anon.request(method, path, json=data), 401, "not_authenticated")
    check(await bob.request(method, path, json=data), 403, "admin_required")
    check(
        await operator.request(method, path.replace(target, "/api/admin/users/missing"), json=data),
        404,
        "user_not_found",
    )
    if suffix:
        for tag_id in ("missing", foreign["id"]):
            foreign_path = f"{target}/tags{suffix.format(id=tag_id)}"
            check(await operator.request(method, foreign_path, json=data), 404, "tag_not_found")
    del operator.headers["X-CSRF-Token"]
    for headers in (
        {},
        {"X-CSRF-Token": "invalid"},
        {"X-CSRF-Token": operator.csrf, "Origin": "https://example.com"},
        {"X-CSRF-Token": operator.csrf, "Sec-Fetch-Site": "same-site"},
    ):
        check(await operator.request(method, path, headers=headers, json=data), 403, "csrf_failed")
    operator.headers["X-CSRF-Token"] = operator.csrf
    check(
        await operator.request(method, f"{path}?name=private", json=data),
        422,
        "invalid_admin_tag_query",
    )
    actor_id = await account(operator)
    async with app.state.db.sessions() as db:
        await db.execute(update(User).where(User.id == actor_id).values(is_admin=False))
        await db.commit()
    check(await operator.request(method, path, json=data), 403, "admin_required")
    assert (await alice.get("/api/tags")).json() == [original]
    assert (await bob.get("/api/tags")).json() == [foreign]
    assert await tag_audit(app.state.db) == []


async def test_tag_create_rename_delete_validation_and_durable_audit(
    app: FastAPI, operator: Client, alice: Client, bob: Client
) -> None:
    target = await selected(alice)
    path = f"{target}/tags"
    await add_word(bob, "cat", "кот", tags=["Café Straße"])
    check(await operator.patch(target, json={"is_blocked": True}), 200)
    created = await operator.post(
        path, json={"name": "  Cafe\u0301\t Straße  "}, headers={"Origin": "http://test"}
    )
    check(created, 201)
    tag = created.json()
    assert tag == {"id": tag["id"], "name": "Café Straße"}
    check(await operator.post(path, json={"name": "CAFÉ  STRASSE"}), 409, "tag_exists")
    other = await operator.post(path, json={"name": "Other"})
    check(other, 201)
    rename_path = f"{path}/{tag['id']}"
    delete_path = f"{rename_path}/delete"
    private = "private-tag-value"
    for invalid in (
        {"name": True},
        {"name": " \u00a0 "},
        {"name": private * 10},
        {"name": private, "owner_id": private},
    ):
        rejected = await operator.post(path, json=invalid)
        check(rejected, 422)
        assert private not in rejected.text
    check(await operator.put(rename_path, json={"name": private}), 422)
    check(
        await operator.post(delete_path, json={"expected_name": tag["name"], "name": private}), 422
    )
    for stale in ("CAFÉ STRASSE", " Cafe\u0301 Straße "):
        check(
            await operator.put(rename_path, json={"name": "Other", "expected_name": stale}),
            412,
            "tag_changed",
        )
        check(await operator.post(delete_path, json={"expected_name": stale}), 412, "tag_changed")
    check(
        await operator.put(rename_path, json={"name": " other ", "expected_name": tag["name"]}),
        409,
        "tag_exists",
    )
    renamed = await operator.put(
        rename_path, json={"name": "CAFÉ STRASSE", "expected_name": tag["name"]}
    )
    check(renamed, 200)
    assert renamed.json() == {"id": tag["id"], "name": "CAFÉ STRASSE"}
    check(await operator.post(delete_path, json={"expected_name": tag["name"]}), 412, "tag_changed")
    deleted = await operator.post(delete_path, json={"expected_name": renamed.json()["name"]})
    check(deleted, 204)
    assert deleted.content == b""
    assert (await operator.get(path)).json() == [other.json()]
    assert (await bob.get("/api/tags")).json()[0]["name"] == "Café Straße"
    actor_id = await account(operator)
    assert await tag_audit(app.state.db) == [
        (actor_id, target.rsplit("/", 1)[1], entity, action)
        for entity, action in (
            (tag["id"], "create"),
            (other.json()["id"], "create"),
            (tag["id"], "rename"),
            (tag["id"], "delete"),
        )
    ]


async def test_tag_use_and_linked_word_revision_leave_learning_state_unchanged(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", tags=["Study"])
    second = await add_word(alice, "fox", "лиса", tags=["Study"])
    unlinked = await add_word(alice, "bird", "птица")
    tag = word["tags"][0]
    path = f"{target}/tags/{tag['id']}"
    settings_path = "/api/auth/settings"
    async with app.state.db.sessions() as db:
        await db.execute(
            update(Word)
            .where(Word.owner_id == await account(alice), Word.id == word["id"])
            .values(
                progress=47,
                is_learned=True,
                is_excluded=True,
                training_version=6,
                content_version=3,
            )
        )
        await db.commit()
    srs_before = progress_tuple(await get_progress(app, word["id"]))
    word_path = f"{target}/words/{word['id']}"
    before = (await operator.get(word_path)).json()
    check(await operator.post(f"{path}/delete", json={"expected_name": "Study"}), 409, "tag_in_use")

    updated = await operator.put(path, json={"name": "Practice", "expected_name": "Study"})
    check(updated, 200)
    renamed = {"id": tag["id"], "name": "Practice"}
    assert (await operator.get(word_path)).json() == {
        **before,
        "tags": [renamed],
        "edit_revision": 2,
        "edit_token": f'"{word["id"]}:2"',
    }
    for entry, revision in ((second, 2), (unlinked, 1)):
        detail = await operator.get(f"{target}/words/{entry['id']}")
        assert detail.json()["edit_token"] == f'"{entry["id"]}:{revision}"'
    assert progress_tuple(await get_progress(app, word["id"])) == srs_before
    check(
        await operator.put(
            word_path, json={"word": CAT}, headers={"If-Match": before["edit_token"]}
        ),
        412,
        "word_changed",
    )
    old_training = {**TRAINING, "tag_ids": [tag["id"]]}
    check(await alice.put(settings_path, json={"training": old_training}), 200)
    for entry in (word, second):
        edited = await alice.put(
            f"/api/words/{entry['id']}",
            json={
                "headword": entry["headword"],
                "translations": entry["translations"],
                "tags": [],
            },
        )
        check(edited, 200)
    check(
        await operator.post(f"{path}/delete", json={"expected_name": "Practice"}), 409, "tag_in_use"
    )
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"]["training"][
        "tag_ids"
    ] == [tag["id"]]
    check(await alice.put(settings_path, json={"training": None}), 200)
    check(await operator.post(f"{path}/delete", json={"expected_name": "Practice"}), 204)
    check(await alice.put(settings_path, json={"training": old_training}), 404, "tag_not_found")


async def test_tag_name_precondition_and_uniqueness_are_serialized(
    operator: Client, alice: Client
) -> None:
    path = f"{await selected(alice)}/tags"
    created = await asyncio.gather(
        operator.post(path, json={"name": "Name"}),
        operator.post(path, json={"name": "name"}),
    )
    assert sorted(response.status_code for response in created) == [201, 409]
    check(next(response for response in created if response.status_code == 409), 409, "tag_exists")
    tag = next(response.json() for response in created if response.status_code == 201)
    payloads = [{"name": name, "expected_name": tag["name"]} for name in ("One", "Two")]
    renamed = await asyncio.gather(
        *(operator.put(f"{path}/{tag['id']}", json=payload) for payload in payloads)
    )
    assert sorted(response.status_code for response in renamed) == [200, 412]
    check(next(response for response in renamed if response.status_code == 412), 412, "tag_changed")
    assert (await operator.get(path)).json() == [
        next(response.json() for response in renamed if response.status_code == 200)
    ]


async def test_delete_wins_against_a_pending_personal_preference_save(
    operator: Client, alice: Client, bob: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = f"{await selected(alice)}/tags"
    tag = (await operator.post(path, json={"name": "Study"})).json()
    training = {**TRAINING, "tag_ids": [tag["id"]]}
    settings_path = "/api/auth/settings"
    check(await bob.put(settings_path, json={"training": training}), 404, "tag_not_found")
    checked, proceed = asyncio.Event(), asyncio.Event()

    async def hold() -> None:
        checked.set()
        await proceed.wait()

    monkeypatch.setattr(auth, "preference_write_gate", hold)
    pending = asyncio.create_task(alice.put(settings_path, json={"training": training}))
    try:
        await asyncio.wait_for(checked.wait(), timeout=3)
        check(
            await operator.post(f"{path}/{tag['id']}/delete", json={"expected_name": "Study"}), 204
        )
    finally:
        proceed.set()
        result = await asyncio.wait_for(pending, timeout=5)
    check(result, 404, "tag_not_found")
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"]["training"] is None


async def test_personal_preference_save_wins_after_checking_tag_under_write_lock(
    operator: Client, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = f"{await selected(alice)}/tags"
    tag = (await operator.post(path, json={"name": "Study"})).json()
    checked, deleting, proceed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    execute = AsyncSession.execute

    async def hold_after_lookup(db: AsyncSession, owner_id: str, tag_ids: list[str]) -> bool:
        found = await owns_tags(db, owner_id, tag_ids)
        checked.set()
        await proceed.wait()
        return found

    async def observe_delete_lock(db: AsyncSession, statement: Any, *args: Any, **kw: Any) -> Any:
        if checked.is_set() and str(statement) == "BEGIN IMMEDIATE":
            deleting.set()
        return await execute(db, statement, *args, **kw)

    monkeypatch.setattr(auth, "owns_tags", hold_after_lookup)
    monkeypatch.setattr(AsyncSession, "execute", observe_delete_lock)
    save = asyncio.create_task(
        alice.put("/api/auth/settings", json={"training": {**TRAINING, "tag_ids": [tag["id"]]}})
    )
    try:
        await asyncio.wait_for(checked.wait(), timeout=3)
        delete = asyncio.create_task(
            operator.post(f"{path}/{tag['id']}/delete", json={"expected_name": "Study"})
        )
        try:
            await asyncio.wait_for(deleting.wait(), timeout=3)
        finally:
            proceed.set()
            check(await asyncio.wait_for(delete, timeout=5), 409, "tag_in_use")
    finally:
        proceed.set()
        check(await asyncio.wait_for(save, timeout=5), 200)


async def test_tag_audit_failure_rolls_back_rename_and_linked_word_revision(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", tags=["Private original"])
    tag = word["tags"][0]
    word_path = f"{target}/words/{word['id']}"
    before = (await operator.get(word_path)).json()
    async with app.state.db.sessions() as db:
        await db.execute(
            text(
                "CREATE TRIGGER reject_tag_audit BEFORE INSERT ON admin_tag_audit "
                "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
            )
        )
        await db.commit()
    check(
        await operator.put(
            f"{target}/tags/{tag['id']}",
            json={"name": "Private replacement", "expected_name": tag["name"]},
        ),
        500,
        "admin_tag_database_error",
    )
    assert (await operator.get(word_path)).json() == before
    assert (await operator.get(f"{target}/tags")).json() == [tag]
    assert await tag_audit(app.state.db) == []


def test_tag_audit_migration_is_content_free_and_downgrade_preserves_events(tmp_path: Path) -> None:
    path = tmp_path / "admin-tag-audit.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior = "3e23ae917a96"
    command.upgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute("INSERT INTO tags VALUES ('g', 'u', 'Name', 'name')")
    command.upgrade(config, "head")
    with sqlite3.connect(path) as db:
        version_before = db.execute("SELECT version_num FROM alembic_version").fetchone()
        assert db.execute("SELECT * FROM tags").fetchall() == [("g", "u", "Name", "name")]
        columns: list[tuple[Any, ...]] = db.execute("PRAGMA table_info(admin_tag_audit)").fetchall()
        assert {column[1] for column in columns} == {
            "id",
            "created_at",
            "actor_id",
            "target_id",
            "tag_id",
            "action",
        }
        assert db.execute("PRAGMA foreign_key_list(admin_tag_audit)").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="admin_tag_audit_action"):
            db.execute(
                "INSERT INTO admin_tag_audit VALUES ('a', '2026-01-01', 'actor', 'u', 'g', 'edit')"
            )
        db.execute(
            "INSERT INTO admin_tag_audit VALUES ('a', '2026-01-01', 'actor', 'u', 'g', 'delete')"
        )
    with pytest.raises(RuntimeError, match="admin tag audit events"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == version_before
        assert db.execute("SELECT action FROM admin_tag_audit").fetchall() == [("delete",)]
