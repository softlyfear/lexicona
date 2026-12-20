import sqlite3
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from alembic import command

from tests.conftest import Client, add_word
from tests.test_app import alembic_config


async def test_reviewed_flag_is_owner_scoped_and_strict(alice: Client, bob: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    assert word["is_reviewed"] is False
    assert word["review_token"] is None
    path = f"/api/words/{word['id']}/reviewed"

    saved = await alice.patch(path, json={"is_reviewed": True})
    assert saved.status_code == 200
    body = saved.json()
    assert body["is_reviewed"] is True
    assert body["is_learned"] is False and body["is_excluded"] is False
    assert body["edit_revision"] == word["edit_revision"]
    assert UUID(body["review_token"]).hex == body["review_token"]
    assert (await alice.patch(path, json={"is_reviewed": True})).json() == body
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
    assert cleared.json()["review_token"] != body["review_token"]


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


def review_snapshot(word: dict[str, Any]) -> dict[str, Any]:
    return {
        key: word[key]
        for key in ("edit_revision", "is_learned", "is_excluded", "is_reviewed", "review_token")
    }


async def test_review_cannot_claim_or_undo_an_independent_decision(
    alice: Client, bob: Client
) -> None:
    word = await add_word(alice, "dog", "пёс")
    path = f"/api/words/{word['id']}"
    apply = {"is_learned": True, "is_reviewed": True, "expected": review_snapshot(word)}
    assert (await bob.patch(f"{path}/learned", json=apply)).status_code == 404

    await alice.patch(f"{path}/learned", json={"is_learned": True})
    stale = await alice.patch(f"{path}/learned", json=apply)
    assert (stale.status_code, stale.json()) == (412, {"detail": "word_changed"})
    stored = (await alice.get(path)).json()
    assert stored["is_learned"] and not stored["is_reviewed"]

    await alice.patch(f"{path}/learned", json={"is_learned": False})
    still_stale = await alice.patch(f"{path}/learned", json=apply)
    assert (still_stale.status_code, still_stale.json()) == (412, {"detail": "word_changed"})
    apply["expected"] = review_snapshot((await alice.get(path)).json())
    result = await alice.patch(f"{path}/learned", json=apply)
    assert result.status_code == 200
    undo = {
        "is_learned": False,
        "is_reviewed": False,
        "expected": review_snapshot(result.json()),
    }
    await alice.patch(f"{path}/training", json={"is_excluded": True})
    assert (await alice.patch(f"{path}/learned", json=undo)).status_code == 412
    stored = (await alice.get(path)).json()
    assert stored["is_learned"] and stored["is_reviewed"] and stored["is_excluded"]


async def test_review_undo_rejects_later_decision_with_identical_flags(alice: Client) -> None:
    word = await add_word(alice, "dog", "пёс")
    path = f"/api/words/{word['id']}/learned"
    applied = await alice.patch(
        path,
        json={
            "is_learned": True,
            "is_reviewed": True,
            "expected": review_snapshot(word),
            "review_token": uuid4().hex,
        },
    )
    assert applied.status_code == 200
    expected = review_snapshot(applied.json())
    undo = {
        "is_learned": False,
        "is_reviewed": False,
        "expected": expected,
        "review_token": uuid4().hex,
    }
    cleared = await alice.patch(path, json={"is_learned": False})
    assert cleared.status_code == 200
    other_tab = await alice.patch(path, json={"is_learned": True})
    assert other_tab.status_code == 200
    later_snapshot = review_snapshot(other_tab.json())
    assert later_snapshot["review_token"] != expected["review_token"]
    assert {**later_snapshot, "review_token": expected["review_token"]} == expected
    stale = await alice.patch(path, json=undo)
    assert (stale.status_code, stale.json()) == (412, {"detail": "word_changed"})
    assert (await alice.get(path.removesuffix("/learned"))).json() == other_tab.json()


@pytest.mark.parametrize(
    ("route", "change"),
    [
        ("learned", {"is_learned": True, "is_reviewed": True}),
        ("training", {"is_excluded": True, "is_reviewed": True}),
        ("reviewed", {"is_reviewed": True}),
    ],
)
async def test_review_retry_recovers_last_transition_without_mutating(
    alice: Client, bob: Client, route: str, change: dict[str, bool]
) -> None:
    word = await add_word(alice, "dog", "пёс")
    path = f"/api/words/{word['id']}/{route}"
    token = uuid4().hex
    apply = {**change, "expected": review_snapshot(word), "review_token": token}
    applied = await alice.patch(path, json=apply)
    assert applied.status_code == 200
    assert applied.json()["review_token"] == token

    # Treat the first response as lost: retry the exact intent from the original snapshot.
    retry = await alice.patch(path, json=apply)
    assert retry.status_code == 200
    assert retry.headers["cache-control"] == "no-store"
    assert retry.json() == applied.json()
    assert (await bob.patch(path, json=apply)).status_code == 404
    assert (await alice.patch(path, json=apply, headers={"X-CSRF-Token": ""})).status_code == 403

    inverse = dict.fromkeys(change, False)
    restored = {**inverse, "expected": review_snapshot(retry.json())}
    for payload in ({**apply, **inverse}, {**restored, "review_token": token}):
        mismatched = await alice.patch(path, json=payload)
        assert (mismatched.status_code, mismatched.json()) == (412, {"detail": "word_changed"})

    no_op = await alice.patch(
        path,
        json={**apply, "expected": review_snapshot(retry.json()), "review_token": uuid4().hex},
    )
    assert no_op.status_code == 200 and no_op.json() == retry.json()
    assert (await alice.patch(path, json=apply)).json() == retry.json()

    undo_token = uuid4().hex
    undone = await alice.patch(path, json={**restored, "review_token": undo_token})
    assert undone.status_code == 200
    assert review_snapshot(undone.json()) == {**review_snapshot(word), "review_token": undo_token}
    assert (await alice.patch(path, json=apply)).status_code == 412


async def test_review_operation_id_requires_valid_preconditions(alice: Client) -> None:
    word = await add_word(alice, "dog", "пёс")
    path = f"/api/words/{word['id']}"
    previous = review_snapshot(word)
    apply = {"is_reviewed": True, "review_token": uuid4().hex, "expected": previous}
    for invalid in (
        {**apply, "expected": None},
        {**apply, "review_token": None},
        {**apply, "review_token": "a" * 31},
        {**apply, "review_token": "g" * 32},
        {**apply, "expected": {**previous, "review_token": 0}},
        {
            **apply,
            "expected": {key: value for key, value in previous.items() if key != "review_token"},
        },
    ):
        assert (await alice.patch(f"{path}/reviewed", json=invalid)).status_code == 422
    assert (await alice.get(path)).json() == word

    assert (await alice.patch(f"{path}/reviewed", json=apply)).status_code == 200
    edited = await alice.put(path, json={"headword": "dog", "translations": ["пёс"], "note": "new"})
    assert edited.status_code == 200 and edited.json()["review_token"] == apply["review_token"]
    assert (await alice.patch(f"{path}/reviewed", json=apply)).status_code == 412


@pytest.mark.parametrize(
    ("route", "change"),
    [
        ("training", {"is_excluded": True, "is_reviewed": True}),
        ("reviewed", {"is_reviewed": True}),
    ],
)
async def test_review_rejects_an_edited_card(
    alice: Client, route: str, change: dict[str, bool]
) -> None:
    word = await add_word(alice, "dog", "пёс")
    path = f"/api/words/{word['id']}"
    changed = await alice.put(path, json={"headword": "dog", "translations": ["собака"]})
    assert changed.status_code == 200
    assert (
        await alice.patch(f"{path}/{route}", json={**change, "expected": review_snapshot(word)})
    ).status_code == 412
    result = await alice.patch(
        f"{path}/{route}", json={**change, "expected": review_snapshot(changed.json())}
    )
    assert result.status_code == 200
    assert all(result.json()[key] == value for key, value in change.items())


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
    command.upgrade(config, "head")
    command.check(config)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM words").fetchall() == [(*words[0], 1, None)]
        db.execute("UPDATE words SET review_token = ?", (uuid4().hex,))
    command.downgrade(config, extended)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM words").fetchall() == [(*words[0], 1)]
    with pytest.raises(RuntimeError, match="reviewed words"):
        command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        db.execute("UPDATE words SET is_reviewed = 0")
    command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM words").fetchall() == words
