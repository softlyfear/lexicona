import sqlite3
from pathlib import Path

import pytest
from alembic import command

from tests.conftest import Client, add_word
from tests.test_app import alembic_config


async def test_reviewed_flag_is_owner_scoped_and_strict(alice: Client, bob: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    assert word["is_reviewed"] is False
    path = f"/api/words/{word['id']}/reviewed"

    saved = await alice.patch(path, json={"is_reviewed": True})
    assert saved.status_code == 200
    body = saved.json()
    assert body["is_reviewed"] is True
    assert body["is_learned"] is False and body["is_excluded"] is False
    assert body["edit_revision"] == word["edit_revision"]
    assert (await alice.get(f"/api/words/{word['id']}")).json()["is_reviewed"] is True

    for payload in (
        {},
        {"is_reviewed": None},
        {"is_reviewed": "true"},
        {"is_reviewed": True, "extra": True},
    ):
        assert (await alice.patch(path, json=payload)).status_code == 422
    assert (await bob.patch(path, json={"is_reviewed": False})).status_code == 404
    missing = await alice.patch("/api/words/missing/reviewed", json={"is_reviewed": True})
    assert missing.status_code == 404

    cleared = await alice.patch(path, json={"is_reviewed": False})
    assert cleared.status_code == 200
    assert cleared.json()["is_reviewed"] is False


async def test_reviewed_combines_with_learned_and_training_and_preserves_omitted_flag(
    alice: Client,
) -> None:
    learned = await add_word(alice, "dog", "пёс")
    learned_path = f"/api/words/{learned['id']}/learned"
    saved = await alice.patch(learned_path, json={"is_learned": True, "is_reviewed": True})
    assert saved.status_code == 200
    assert saved.json()["is_learned"] is True and saved.json()["is_reviewed"] is True
    kept = await alice.patch(learned_path, json={"is_learned": False})
    assert kept.status_code == 200
    assert kept.json()["is_learned"] is False and kept.json()["is_reviewed"] is True
    cleared = await alice.patch(learned_path, json={"is_learned": False, "is_reviewed": False})
    assert cleared.status_code == 200 and cleared.json()["is_reviewed"] is False
    assert (
        await alice.patch(learned_path, json={"is_learned": True, "is_reviewed": None})
    ).status_code == 422

    excluded = await add_word(alice, "bird", "птица")
    training_path = f"/api/words/{excluded['id']}/training"
    saved = await alice.patch(training_path, json={"is_excluded": True, "is_reviewed": True})
    assert saved.status_code == 200
    assert saved.json()["is_excluded"] is True and saved.json()["is_reviewed"] is True
    kept = await alice.patch(training_path, json={"is_excluded": True})
    assert kept.status_code == 200 and kept.json()["is_reviewed"] is True
    restored = await alice.patch(training_path, json={"is_excluded": False, "is_reviewed": False})
    assert restored.status_code == 200
    assert restored.json()["is_excluded"] is False and restored.json()["is_reviewed"] is False
    assert (
        await alice.patch(training_path, json={"is_excluded": True, "is_reviewed": None})
    ).status_code == 422


def test_reviewed_migration_preserves_words_and_guards_downgrade(tmp_path: Path) -> None:
    path = tmp_path / "reviewed.db"
    config = alembic_config(f"sqlite+aiosqlite:///{path}")
    prior, extended = "4e6d9f8c217a", "9c7e5a1d3b42"
    command.upgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO words (id, owner_id, headword, normalized_headword, progress, "
            "content_version, created_at, updated_at) "
            "VALUES ('w', 'u', 'go', 'go', 20, 2, '2026-01-01', '2026-01-01')"
        )
        words = db.execute("SELECT * FROM words").fetchall()

    command.upgrade(config, extended)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM words").fetchall() == [(*words[0], 0)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        db.execute("UPDATE words SET is_reviewed = 1")
    with pytest.raises(RuntimeError, match="reviewed words"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute("UPDATE words SET is_reviewed = 0")
    command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM words").fetchall() == words
