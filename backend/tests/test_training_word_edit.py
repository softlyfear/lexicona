import asyncio
from typing import Any

import pytest
from fastapi import FastAPI
from sqlalchemy import select

from lexicona.application import training_creation
from lexicona.domain import distractors
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import (
    AnswerEvent,
    TrainingItem,
    TrainingSession,
    Word,
    WordProgress,
)
from lexicona.interfaces.http.deps import CurrentAuth, Db
from lexicona.interfaces.http.routers import training
from tests.conftest import Client, add_word
from tests.test_words import set_progress


async def start(alice: Client, **settings: Any) -> dict[str, Any]:
    response = await alice.post("/api/training/sessions", json={"mode": "input", **settings})
    assert response.status_code == 201, response.text
    session: dict[str, Any] = response.json()
    return session


def word_token(word: dict[str, Any]) -> str:
    return f'"{word["id"]}:{word["edit_revision"]}"'


async def test_training_word_edit_checks_owner_csrf_and_token(alice: Client, bob: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    session = await start(alice)
    item = session["items"][0]
    url = f"/api/training/items/{item['id']}/word"
    body = {"headword": "kitten", "translations": ["котёнок"]}
    headers = {"If-Match": word_token(word)}
    for client, request_headers, status, detail in (
        (bob, headers, 404, "item_not_found"),
        (alice, {**headers, "X-CSRF-Token": ""}, 403, "csrf_failed"),
        (alice, {"If-Match": f'"{word["id"]}:0"'}, 412, "word_changed"),
    ):
        response = await client.patch(url, json=body, headers=request_headers)
        assert (response.status_code, response.json()) == (status, {"detail": detail})
        assert response.headers["cache-control"] == "no-store"
    assert (await alice.get(f"/api/words/{word['id']}")).json() == word

    updated = await alice.patch(url, json=body, headers=headers)
    assert updated.status_code == 200, updated.text
    assert updated.headers["cache-control"] == "no-store"
    assert updated.json()["word"]["edit_revision"] == word["edit_revision"] + 1
    assert updated.json()["item"] == {
        **item,
        "prompt": "kitten",
        "snapshot_revision": 1,
        "state": "open",
        "result": None,
    }

    # Stale edits are rejected even with a current word token.
    next_headers = {"If-Match": word_token(updated.json()["word"])}
    stale = await alice.patch(url, json=body, headers=next_headers)
    assert (stale.status_code, stale.json()) == (409, {"detail": "training_item_changed"})
    second = await alice.patch(url, json=body, headers={**next_headers, "X-Training-Revision": "1"})
    assert second.status_code == 200, second.text
    assert second.json()["item"] == updated.json()["item"]


async def learning_state(
    app: FastAPI, word_id: str, item_id: str
) -> tuple[tuple[Any, ...], tuple[Any, ...], tuple[Any, ...] | None]:
    database: Database = app.state.db
    async with database.sessions() as db:
        word = await db.get(Word, word_id)
        item = await db.get(TrainingItem, item_id)
        assert word is not None and item is not None
        schedule = await db.get(WordProgress, (word.owner_id, word_id))
        assert schedule is not None
        event = await db.scalar(
            select(AnswerEvent).where(
                AnswerEvent.owner_id == word.owner_id, AnswerEvent.item_id == item_id
            )
        )
        return (
            tuple(getattr(schedule, column.key) for column in WordProgress.__table__.columns),
            (
                word.progress,
                word.training_version,
                item.word_training_version,
                item.word_progress_version,
                item.answered_at,
            ),
            (event.id, event.correct, event.delta) if event else None,
        )


async def test_refresh_preserves_first_attempt_and_schedule_in_verb_forms_retry(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, "forget", "забывать")
    assert word["verb_forms"] is not None
    await set_progress(app, word["id"], 50)
    session = await start(alice, purpose="scheduled", direction="ru_en", include_verb_forms=True)
    (item,) = session["items"]
    assert item["asks_verb_forms"] is True
    url = f"/api/training/items/{item['id']}"
    wrong = await alice.post(
        f"{url}/answer", json={"past_simple": "forgotten", "past_participle": "forget"}
    )
    assert wrong.status_code == 200, wrong.text
    assert (wrong.json()["correct"], wrong.json()["delta"]) == (False, -4)
    first_state = await learning_state(app, word["id"], item["id"])
    assert first_state[2] is not None

    edited = await alice.patch(
        f"{url}/word",
        headers={"If-Match": word_token(word)},
        json={"headword": "speak", "translations": ["говорить"]},
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["word"]["progress"] == 46
    assert edited.json()["item"] == {
        **item,
        "prompt": "speak",
        "snapshot_revision": 1,
        "state": "retryable",
        "result": {"outcome": "retryable", "correct": False, "delta": -4, "progress": 46},
    }
    for route in (session["id"], "latest"):
        resumed = await alice.get(f"/api/training/sessions/{route}")
        assert resumed.json()["items"] == [edited.json()["item"]]
    assert await learning_state(app, word["id"], item["id"]) == first_state
    answer = await alice.post(
        f"{url}/answer",
        json={"past_simple": "spoke", "past_participle": "spoken"},
        headers={"X-Training-Revision": "1"},
    )
    assert answer.status_code == 200, answer.text
    assert (answer.json()["correct"], answer.json()["delta"]) == (True, 0)
    assert await learning_state(app, word["id"], item["id"]) == first_state
    closed = await alice.patch(
        f"{url}/word",
        json={"headword": "forget", "translations": ["забывать"]},
        headers={"X-Training-Revision": "1"},
    )
    assert (closed.status_code, closed.json()) == (409, {"detail": "item_closed"})


async def test_choice_rebuild_uses_updated_word_and_unsafe_options_roll_back(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    word = await add_word(alice, "lemon", "лимон")
    await add_word(alice, "cat", "кот")
    await add_word(alice, "dog", "пёс")
    await add_word(alice, "fish", "рыба")
    await add_word(alice, "cow", "корова")
    await add_word(alice, "bird", "птица")
    session = await start(alice, mode="choice")
    item = next(candidate for candidate in session["items"] if candidate["word_id"] == word["id"])
    url = f"/api/training/items/{item['id']}"
    headers = {"If-Match": word_token(word)}
    ambiguous = await alice.patch(
        f"{url}/word", json={"headword": "lime", "translations": ["кот"]}, headers=headers
    )
    assert (ambiguous.status_code, ambiguous.json()) == (409, {"detail": "not_enough_words"})
    assert (await alice.get(f"/api/words/{word['id']}")).json() == word
    resumed = (await alice.get(f"/api/training/sessions/{session['id']}")).json()
    assert {**item, "state": "open", "result": None} in resumed["items"]

    edited = await alice.patch(
        f"{url}/word", json={"headword": "lime", "translations": ["лайм"]}, headers=headers
    )
    assert edited.status_code == 200, edited.text
    snapshot = edited.json()["item"]
    assert snapshot["prompt"] == "lime"
    assert "correct_option" not in snapshot
    assert set(snapshot["options"]) == {"лайм", "кот", "пёс", "рыба", "корова", "птица"}
    correct = snapshot["options"].index("лайм")
    answer = await alice.post(
        f"{url}/answer", json={"option": correct}, headers={"X-Training-Revision": "1"}
    )
    assert answer.status_code == 200, answer.text
    assert answer.json()["correct"] is True
    assert answer.json()["delta"] > 0


@pytest.mark.parametrize("mode", ["choice", "input"])
async def test_cosmetic_word_edit_keeps_retry_and_updates_word_projection(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    word = await add_word(alice, "cat", "кот")
    await set_progress(app, word["id"], 50)
    session = await start(alice, mode=mode, size=1)
    (item,) = session["items"]
    path = f"/api/training/items/{item['id']}"
    session_path = f"/api/training/sessions/{session['id']}"
    if mode == "choice":
        correct = {"option": item["options"].index("кот")}
        wrong: dict[str, int | str] = {"option": (correct["option"] + 1) % len(item["options"])}

        def unexpected_rebuild(*args: object) -> None:
            pytest.fail("cosmetic edit rebuilt the choice options")

        monkeypatch.setattr(training_creation, "build_item", unexpected_rebuild)
    else:
        hint = await alice.post(f"{path}/hint", json={"text": ""})
        assert hint.json() == {"text": "к", "complete": False}
        correct = {"text": "кот"}
        wrong = {"text": "собака"}
    answer = await alice.post(f"{path}/answer", json=wrong)
    assert answer.status_code == 200 and answer.json()["correct"] is False
    retry = (await alice.get(session_path)).json()["items"][0]
    assert retry["state"] == "retryable"
    edited = await alice.patch(
        f"{path}/word",
        headers={"If-Match": word_token(word)},
        json={
            "headword": "cat",
            "translations": ["кот"],
            "note": "pet",
            "tags": ["animals"],
            "transcription": "kæt",
        },
    )
    assert edited.status_code == 200, edited.text
    result = edited.json()
    assert result["word"]["note"] == "pet"
    assert [tag["name"] for tag in result["word"]["tags"]] == ["animals"]
    assert result["word"]["transcription"] == "kæt"
    assert result["word"]["edit_revision"] == word["edit_revision"] + 1
    assert result["item"] == {**retry, "transcription": "kæt"}
    assert (await alice.get(session_path)).json()["items"] == [result["item"]]
    corrected = await alice.post(f"{path}/answer", json=correct)
    assert corrected.status_code == 200, corrected.text
    assert corrected.json()["correct"] and corrected.json()["delta"] == 0


@pytest.mark.parametrize(
    "changes", [{"headword": "Cat"}, {"translations": ["Кот"]}, {"verb_forms": None}]
)
async def test_choice_rebuilds_for_visible_or_version_change(
    alice: Client, changes: dict[str, Any]
) -> None:
    forms = {"past_simple": ["catted"], "past_participle": ["catted"]}
    word = await add_word(alice, "cat", "кот", verb_forms=forms)
    session = await start(alice, mode="choice", size=1)
    (item,) = session["items"]
    path = f"/api/training/items/{item['id']}"
    body = {"headword": "cat", "translations": ["кот"]} | changes
    edited = await alice.patch(f"{path}/word", headers={"If-Match": word_token(word)}, json=body)
    assert edited.status_code == 200, edited.text
    updated = edited.json()["item"]
    assert updated["snapshot_revision"] == 1
    assert updated["prompt"] == body["headword"] and body["translations"][0] in updated["options"]


async def test_skip_does_not_expose_previous_answer_after_exercise_content_changes(
    alice: Client,
) -> None:
    await add_word(alice, "cat", "кот")
    session = await start(alice)
    (item,) = session["items"]
    path = f"/api/training/items/{item['id']}"
    wrong = await alice.post(f"{path}/answer", json={"text": "пёс"})
    assert wrong.status_code == 200 and wrong.json()["correct"] is False
    edited = await alice.patch(
        f"{path}/word", json={"headword": "kitten", "translations": ["котёнок"]}
    )
    assert edited.status_code == 200 and edited.json()["item"]["state"] == "retryable"
    skipped = await alice.post(f"{path}/skip", headers={"X-Training-Revision": "1"})
    assert skipped.status_code == 200
    assert skipped.json() == {"outcome": "skipped", "delta": 0, "progress": 0}


async def test_refresh_discards_hints_for_replaced_answer(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    session = await start(alice, purpose="scheduled", direction="ru_en")
    (item,) = session["items"]
    url = f"/api/training/items/{item['id']}"
    hint = await alice.post(f"{url}/hint", json={"text": ""})
    assert hint.status_code == 200 and hint.json() == {"text": "c", "complete": False}

    refreshed = await alice.patch(f"{url}/word", json={"headword": "I", "translations": ["я"]})
    assert refreshed.status_code == 200, refreshed.text
    result = await alice.post(
        f"{url}/answer", json={"text": "I"}, headers={"X-Training-Revision": "1"}
    )
    assert result.status_code == 200, result.text
    assert (result.json()["correct"], result.json()["delta"], result.json()["progress"]) == (
        True,
        8,
        8,
    )

    database: Database = app.state.db
    async with database.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None
        schedule = await db.get(WordProgress, (saved.owner_id, saved.id))
        assert schedule is not None and schedule.review_count == 1 and schedule.has_review


@pytest.mark.parametrize("translations", [["кот", "кошка"], ["КОШКА.", "КОТ"], ["КОТ", "котик"]])
async def test_refresh_retains_hints_when_answers_overlap(
    alice: Client, translations: list[str]
) -> None:
    await add_word(alice, "cat", "кот", "кошка")
    session = await start(alice)
    (item,) = session["items"]
    url = f"/api/training/items/{item['id']}"
    hint = await alice.post(f"{url}/hint", json={"text": ""})
    assert hint.status_code == 200 and hint.json() == {"text": "к", "complete": False}
    refreshed = await alice.patch(
        f"{url}/word", json={"headword": "cat", "translations": translations, "note": "feline"}
    )
    assert refreshed.status_code == 200, refreshed.text
    revision = 0 if translations == ["кот", "кошка"] else 1
    assert refreshed.json()["item"].get("snapshot_revision", 0) == revision
    result = await alice.post(
        f"{url}/answer", json={"text": "кот"}, headers={"X-Training-Revision": str(revision)}
    )
    assert result.status_code == 200, result.text
    assert (result.json()["correct"], result.json()["delta"]) == (True, 4)


@pytest.mark.parametrize("kind", ["matching", "offline", "finished", "restored"])
async def test_training_word_edit_rejects_ineligible_items(alice: Client, kind: str) -> None:
    word = await add_word(alice, "cat", "кот")
    if kind == "offline":
        pack = await alice.post("/api/training/offline-pack", json={"key": "a" * 32})
        assert pack.status_code == 200, pack.text
        (item,) = pack.json()["items"]
    else:
        session = await start(alice, mode="matching" if kind == "matching" else "input")
        (item,) = session["items"]
        if kind == "finished":
            finished = await alice.post(f"/api/training/sessions/{session['id']}/finish")
            assert finished.status_code == 200, finished.text
        if kind == "restored":
            for excluded in (True, False):
                toggle = await alice.patch(
                    f"/api/words/{word['id']}/training", json={"is_excluded": excluded}
                )
                assert toggle.status_code == 200, toggle.text
    expected = {
        "matching": (422, "invalid_edit_for_mode"),
        "offline": (422, "invalid_edit_for_mode"),
        "finished": (409, "session_finished"),
        "restored": (409, "item_closed"),
    }
    status, detail = expected[kind]
    edited = await alice.patch(
        f"/api/training/items/{item['id']}/word",
        json={"headword": "kitten", "translations": ["котёнок"]},
    )
    assert (edited.status_code, edited.json()) == (status, {"detail": detail})
    current = (await alice.get(f"/api/words/{word['id']}")).json()
    assert current["headword"] == "cat"
    assert current["translations"] == ["кот"]


@pytest.mark.parametrize(
    ("action", "body"),
    [("answer", {"text": "кот"}), ("hint", {"text": "кот"}), ("reveal", None), ("skip", None)],
)
async def test_action_loses_to_concurrent_snapshot_refresh(
    alice: Client, monkeypatch: pytest.MonkeyPatch, action: str, body: dict[str, str] | None
) -> None:
    await add_word(alice, "cat", "кот")
    session = await start(alice)
    (item,) = session["items"]
    url = f"/api/training/items/{item['id']}"
    loaded = asyncio.Event()
    refreshed = asyncio.Event()
    original = training._owned_item_and_word

    async def pause_first_load(
        item_id: str, auth: CurrentAuth, db: Db
    ) -> tuple[TrainingItem, Word | None]:
        result = await original(item_id, auth, db)
        if not loaded.is_set():
            loaded.set()
            await asyncio.wait_for(refreshed.wait(), timeout=5)
        return result

    monkeypatch.setattr(training, "_owned_item_and_word", pause_first_load)
    pending = asyncio.create_task(alice.post(f"{url}/{action}", json=body))
    try:
        await asyncio.wait_for(loaded.wait(), timeout=5)
        edited = await alice.patch(
            f"{url}/word", json={"headword": "cat", "translations": ["кошка"]}
        )
        assert edited.status_code == 200, edited.text
    finally:
        refreshed.set()
        raced = await pending

    for response in (
        raced,
        await alice.post(f"{url}/{action}", json=body, headers={"X-Training-Revision": "0"}),
    ):
        assert (response.status_code, response.json()) == (409, {"detail": "training_item_changed"})
    resumed = (await alice.get(f"/api/training/sessions/{session['id']}")).json()
    assert resumed["items"] == [edited.json()["item"]]


@pytest.mark.parametrize("latest", [False, True])
async def test_resume_uses_consistent_snapshot_during_word_refresh(
    alice: Client, monkeypatch: pytest.MonkeyPatch, latest: bool
) -> None:
    word = await add_word(alice, "forget", "забывать")
    session = await start(alice, direction="ru_en", include_verb_forms=True, size=1)
    (item,) = session["items"]
    assert item["asks_verb_forms"] is True
    original = training._session_words
    items_loaded = asyncio.Event()
    edit_committed = asyncio.Event()

    async def pause_before_words(
        session: TrainingSession, auth: CurrentAuth, db: Db
    ) -> dict[str, Word]:
        items_loaded.set()
        await asyncio.wait_for(edit_committed.wait(), timeout=5)
        return await original(session, auth, db)

    monkeypatch.setattr(training, "_session_words", pause_before_words)
    route = f"/api/training/sessions/{'latest' if latest else session['id']}"
    pending = asyncio.create_task(alice.get(route))
    try:
        await asyncio.wait_for(items_loaded.wait(), timeout=5)
        edited = await alice.patch(
            f"/api/training/items/{item['id']}/word",
            headers={"If-Match": word_token(word)},
            json={"headword": "speak", "translations": ["говорить"]},
        )
        assert edited.status_code == 200, edited.text
    finally:
        edit_committed.set()
        raced = await pending

    assert raced.status_code == 200, raced.text
    assert raced.json()["items"] == [{**item, "state": "open", "result": None}]
    fresh = await alice.get(route)
    assert fresh.status_code == 200, fresh.text
    assert fresh.json()["items"] == [edited.json()["item"]]
    assert fresh.json()["items"][0]["prompt"] == "speak"
    assert fresh.json()["items"][0]["state"] == "open"
