import asyncio

import pytest
from fastapi import FastAPI

from lexicona.infrastructure.models import TrainingItem, Word
from lexicona.interfaces.http.deps import CurrentAuth, Db
from lexicona.interfaces.http.preferences import public_preferences
from lexicona.interfaces.http.routers import training
from tests.conftest import Client, add_word
from tests.test_training import start
from tests.test_words import set_progress

FIELD = "training_auto_mark_learned"
SETTINGS = "/api/auth/settings"


async def test_auto_mark_preference_is_strict_and_persists_per_account(
    alice: Client, bob: Client
) -> None:
    assert (await alice.get("/api/auth/me")).json()["user"]["preferences"][FIELD] is False
    saved = await alice.put(SETTINGS, json={FIELD: True, "training_auto_check": True})
    assert saved.status_code == 200
    assert saved.json()["preferences"][FIELD] is True
    assert (await alice.put(SETTINGS, json={FIELD: "true"})).status_code == 422
    assert public_preferences({FIELD: "true"}).training_auto_mark_learned is False
    assert (await bob.get("/api/auth/me")).json()["user"]["preferences"][FIELD] is False
    await alice.post("/api/auth/logout")
    assert (await alice.login("alice"))["user"]["preferences"][FIELD] is True
    disabled = await alice.put(SETTINGS, json={FIELD: False})
    assert disabled.json()["preferences"][FIELD] is False
    assert disabled.json()["preferences"]["training_auto_check"] is True


@pytest.mark.parametrize(
    ("enabled", "initial_progress", "should_mark"),
    [(None, 99, False), (True, 0, False), (True, 100, False), (True, 99, True)],
)
async def test_only_a_new_crossing_with_enabled_preference_marks_word_learned(
    app: FastAPI,
    alice: Client,
    enabled: bool | None,
    initial_progress: int,
    should_mark: bool,
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    word_url = f"/api/words/{word_id}"
    reviewed = await alice.patch(f"{word_url}/reviewed", json={"is_reviewed": True})
    assert reviewed.status_code == 200
    token = reviewed.json()["review_token"]
    assert token is not None
    await set_progress(app, word_id, initial_progress)
    session = await start(alice, mode="input", direction="ru_en")
    if enabled is not None:
        assert (await alice.put(SETTINGS, json={FIELD: enabled})).status_code == 200
    item = session["items"][0]
    answer_url = f"/api/training/items/{item['id']}/answer"
    response = await alice.post(answer_url, json={"text": "cat"})
    assert response.status_code == 200
    progress = response.json()["progress"]
    if initial_progress == 0:
        assert 0 < progress < 100
    else:
        assert progress == 100
    learned = (await alice.get("/api/words?training=learned")).json()
    assert [word["id"] for word in learned] == ([word_id] if should_mark else [])
    updated = (await alice.get(word_url)).json()
    assert (updated["review_token"] != token) is should_mark
    if should_mark:
        assert learned[0]["is_excluded"] is False
        assert (await alice.get("/api/words?training=active")).json() == []
        # A retry cannot reapply the automatic mark after a user clears it.
        unmark = await alice.patch(f"/api/words/{word_id}/learned", json={"is_learned": False})
        assert unmark.status_code == 200
        replay = await alice.post(answer_url, json={"text": "cat"})
        assert replay.json() == response.json()
        assert (await alice.get("/api/words?training=learned")).json() == []


async def test_offline_answer_marks_learned_only_when_the_server_applies_progress(
    app: FastAPI, alice: Client, bob: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    await set_progress(app, word_id, 99)
    pack = await alice.post("/api/training/offline-pack", json={"key": "a" * 32, "version": 3})
    assert pack.status_code == 200
    item = pack.json()["exercises"][0]["items"][0]
    url = f"/api/training/items/{item['id']}/answer"
    assert (await alice.put(SETTINGS, json={FIELD: True})).status_code == 200
    assert (await bob.post(url, json={"text": "cat"})).status_code == 404
    assert (await alice.get("/api/words?training=learned")).json() == []
    answer = await alice.post(url, json={"text": "cat"})
    assert answer.status_code == 200
    assert answer.json()["progress"] == 100
    learned = (await alice.get("/api/words?training=learned")).json()
    assert [word["id"] for word in learned] == [word_id]


async def test_settings_change_before_progress_write_takes_effect(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    await set_progress(app, word_id, 99)
    assert (await alice.put(SETTINGS, json={FIELD: True})).status_code == 200
    session = await start(alice, mode="input", direction="ru_en")
    item_id = session["items"][0]["id"]
    loaded = asyncio.Event()
    changed = asyncio.Event()
    original = training._owned_item_and_word

    async def pause_before_write(
        item_id: str, auth: CurrentAuth, db: Db
    ) -> tuple[TrainingItem, Word | None]:
        result = await original(item_id, auth, db)
        loaded.set()
        await asyncio.wait_for(changed.wait(), timeout=5)
        return result

    monkeypatch.setattr(training, "_owned_item_and_word", pause_before_write)
    answer = asyncio.create_task(
        alice.post(f"/api/training/items/{item_id}/answer", json={"text": "cat"})
    )
    try:
        await asyncio.wait_for(loaded.wait(), timeout=5)
        assert (await alice.put(SETTINGS, json={FIELD: False})).status_code == 200
    finally:
        changed.set()
        response = await answer

    assert response.status_code == 200
    assert response.json()["progress"] == 100
    assert (await alice.get("/api/words?training=learned")).json() == []
