import asyncio
from typing import Any

import pytest
from fastapi import FastAPI
from sqlalchemy import select

from lexicona.domain import distractors
from lexicona.domain.normalize import normalize
from lexicona.infrastructure import dictionary
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import TrainingItem, TrainingSession, Word
from lexicona.interfaces.http.routers import training
from tests.conftest import Client, add_word
from tests.test_words import set_progress

ANIMALS = [
    ("cat", "кот"),
    ("dog", "собака"),
    ("cow", "корова"),
    ("fox", "лиса"),
    ("owl", "сова"),
    ("wolf", "волк"),
]


async def seed(client: Client) -> dict[str, Any]:
    return {en: await add_word(client, en, ru) for en, ru in ANIMALS}


async def start(client: Client, **body: Any) -> Any:
    response = await client.post("/api/training/sessions", json=body)
    assert response.status_code == 201, response.text
    return response.json()


async def correct_option(app: FastAPI, item_id: str) -> int:
    database: Database = app.state.db
    async with database.sessions() as db:
        item = await db.get(TrainingItem, item_id)
        assert item is not None
        assert item.correct_option is not None
        return item.correct_option


async def test_without_builtin_pool_needs_six_distinct_words(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    for en, ru in ANIMALS[:5]:
        await add_word(alice, en, ru)
    response = await alice.post("/api/training/sessions", json={})
    assert response.status_code == 409
    assert response.json()["detail"] == "not_enough_words"


async def test_session_has_six_unique_options_and_hides_answer(alice: Client) -> None:
    await seed(alice)
    session = await start(alice, size=5)
    assert len(session["items"]) == 5
    translations = dict(ANIMALS)
    for item in session["items"]:
        assert set(item) == {"id", "prompt", "options", "transcription", "word_id"}
        assert len(item["options"]) == 6
        assert len({normalize(o) for o in item["options"]}) == 6
        assert translations[item["prompt"]] in item["options"]
        assert item["transcription"] is None


async def test_english_prompt_shows_transcription_and_ru_en_hides_it(alice: Client) -> None:
    await add_word(alice, "hype", "хайп", transcription="  /haɪp/  ")
    await seed(alice)
    english = await start(alice, direction="en_ru", size="all")
    shown = next(item for item in english["items"] if item["prompt"] == "hype")
    assert shown["transcription"] == "/haɪp/"
    russian = await start(alice, direction="ru_en", size="all")
    hidden = next(item for item in russian["items"] if item["prompt"] == "хайп")
    assert hidden["transcription"] is None
    resumed = (await alice.get("/api/training/sessions/latest")).json()
    resumed_item = next(item for item in resumed["items"] if item["prompt"] == "хайп")
    assert resumed_item["transcription"] is None


async def test_every_translation_is_shown_in_both_directions(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    await add_word(alice, "damage", "вред", "ущерб", "нанести ущерб")
    await seed(alice)
    gloss = "вред, ущерб, нанести ущерб"

    session = await start(alice, direction="en_ru", size="all")
    item = next(item for item in session["items"] if item["prompt"] == "damage")
    assert gloss in item["options"]
    assert "вред" not in item["options"]

    session = await start(alice, direction="ru_en", size="all")
    item = next(item for item in session["items"] if item["prompt"] == gloss)
    assert "damage" in item["options"]

    typed = await alice.post(
        "/api/training/sessions",
        json={"mode": "input", "direction": "ru_en", "size": "all"},
    )
    assert typed.status_code == 201
    item = next(item for item in typed.json()["items"] if "вред" in item["prompt"])
    assert item["prompt"] == gloss


async def test_same_visible_gloss_is_not_offered_twice(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        distractors,
        "choice_candidates",
        lambda: [
            dictionary.ChoiceEntry(
                entry_id=1,
                headword="harm",
                normalized_headword="harm",
                translations=(("вред, ущерб", "вред, ущерб"),),
            )
        ],
    )
    await add_word(alice, "damage", "вред", "ущерб")
    await seed(alice)
    session = await start(alice, direction="en_ru", size="all")
    item = next(item for item in session["items"] if item["prompt"] == "damage")
    assert item["options"].count("вред, ущерб") == 1
    assert len(item["options"]) == len({normalize(option) for option in item["options"]}) == 6


async def test_ru_en_never_offers_two_answers_to_the_same_visible_prompt(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    await add_word(alice, "damage", "вред", "ущерб")
    await add_word(alice, "harm", "вред, ущерб")
    for en, ru in ANIMALS[:4]:
        await add_word(alice, en, ru)
    session = await start(alice, direction="ru_en", size="all")
    # Neither synonym has five unambiguous distractors.
    assert {item["prompt"] for item in session["items"]} == {ru for _, ru in ANIMALS[:4]}


async def test_ru_en_direction(alice: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    await seed(alice)
    session = await start(alice, direction="ru_en")
    english = {en for en, _ in ANIMALS}
    for item in session["items"]:
        assert set(item) == {"id", "prompt", "options", "transcription", "word_id"}
        assert len(item["options"]) == len({normalize(o) for o in item["options"]}) == 6
        assert item["prompt"] not in english
        assert set(item["options"]) <= english


async def test_distractors_never_share_a_meaning_with_the_target(alice: Client) -> None:
    await seed(alice)
    # "kitty" also means "кот": it must never appear as a wrong option for "cat".
    await add_word(alice, "kitty", "котёнок", "кот")
    for _ in range(10):
        session = await start(alice, size=10)
        for item in session["items"]:
            if item["prompt"] == "cat":
                assert "котёнок" not in item["options"]
            if item["prompt"] == "kitty":
                assert "кот" not in item["options"]


async def test_random_order_is_not_sorted_by_progress(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    words = await seed(alice)
    for en, value in [("cat", 90), ("dog", 80), ("cow", 70), ("fox", 0), ("owl", 10)]:
        await set_progress(app, words[en]["id"], value)
    populations: list[list[Word]] = []

    def reversed_population(population: list[Word], k: int) -> list[Word]:
        assert k == len(population)
        populations.append(population)
        return list(reversed(population))

    monkeypatch.setattr(training._rng, "sample", reversed_population)
    session = await start(alice, mode="input", size=2)
    expected = [populations[0][-1].headword, populations[0][-2].headword]
    assert [item["prompt"] for item in session["items"]] == expected


async def test_correct_and_wrong_answers_move_progress(app: FastAPI, alice: Client) -> None:
    words = await seed(alice)
    await set_progress(app, words["cat"]["id"], 50)
    session = await start(alice)
    item = next(i for i in session["items"] if i["prompt"] == "cat")
    right = await correct_option(app, item["id"])

    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"option": right})
    assert response.json() == {
        "outcome": "answered",
        "correct": True,
        "correct_option": right,
        "chosen_option": right,
        "delta": 4,
        "progress": 54,
    }

    other = next(i for i in session["items"] if i["prompt"] == "dog")
    other_right = await correct_option(app, other["id"])
    wrong = (other_right + 1) % 6
    response = await alice.post(f"/api/training/items/{other['id']}/answer", json={"option": wrong})
    body = response.json()
    assert body["correct"] is False
    assert body["delta"] == -4
    assert body["progress"] == 0  # clamped
    retry = await alice.post(
        f"/api/training/items/{other['id']}/answer", json={"option": (wrong + 1) % 6}
    )
    assert retry.json()["delta"] == 0
    final = await alice.post(
        f"/api/training/items/{other['id']}/answer", json={"option": other_right}
    )
    assert final.json()["correct"] is True
    assert final.json()["delta"] == 0
    assert final.json()["progress"] == 0


async def test_repeated_answer_counts_once(app: FastAPI, alice: Client) -> None:
    await seed(alice)
    item = (await start(alice))["items"][0]
    right = await correct_option(app, item["id"])
    url = f"/api/training/items/{item['id']}/answer"
    first = (await alice.post(url, json={"option": right})).json()
    again = (await alice.post(url, json={"option": (right + 1) % 6})).json()
    assert first == again
    assert first["progress"] == 4


async def test_concurrent_answers_count_once(app: FastAPI, alice: Client) -> None:
    await seed(alice)
    item = (await start(alice))["items"][0]
    right = await correct_option(app, item["id"])
    url = f"/api/training/items/{item['id']}/answer"
    results = await asyncio.gather(*[alice.post(url, json={"option": right}) for _ in range(5)])
    assert {r.json()["progress"] for r in results} == {4}


async def test_difficulty_is_frozen_per_session(app: FastAPI, alice: Client) -> None:
    await alice.put("/api/auth/settings", json={"difficulty": "very_easy"})
    await seed(alice)
    item = (await start(alice))["items"][0]
    await alice.put("/api/auth/settings", json={"difficulty": "very_hard"})
    right = await correct_option(app, item["id"])
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"option": right})
    assert response.json()["delta"] == 10


async def test_answer_after_meaning_edit_does_not_count(app: FastAPI, alice: Client) -> None:
    words = await seed(alice)
    session = await start(alice)
    item = next(i for i in session["items"] if i["prompt"] == "cat")
    await alice.put(
        f"/api/words/{words['cat']['id']}", json={"headword": "cat", "translations": ["кошка"]}
    )
    right = await correct_option(app, item["id"])
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"option": right})
    assert response.json()["delta"] == 0
    assert response.json()["progress"] == 0


async def test_items_of_deleted_words_remain_unavailable(app: FastAPI, alice: Client) -> None:
    words = await seed(alice)
    item = (await start(alice))["items"][0]
    word_id = next(w["id"] for en, w in words.items() if en == item["prompt"])
    await alice.delete(f"/api/words/{word_id}")
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"option": 0})
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "unavailable",
        "reason": "word_deleted",
        "delta": 0,
        "progress": None,
    }
    database: Database = app.state.db
    async with database.sessions() as db:
        saved = await db.scalar(select(TrainingItem).where(TrainingItem.id == item["id"]))
        assert saved is not None and saved.word_id is None


async def test_public_item_names_the_owner_word(alice: Client, bob: Client) -> None:
    words = await seed(alice)
    session = await start(alice, size=5)
    for item in session["items"]:
        assert item["word_id"] == words[item["prompt"]]["id"]
        assert item["word_id"] not in item["options"]
        assert "correct_option" not in item
        assert (await bob.get(f"/api/words/{item['word_id']}")).status_code == 404
    removed = session["items"][0]
    await alice.delete(f"/api/words/{removed['word_id']}")
    resumed = (await alice.get("/api/training/sessions/latest")).json()
    gone = next(row for row in resumed["items"] if row["id"] == removed["id"])
    assert gone["word_id"] is None
    kept = next(row for row in resumed["items"] if row["id"] != removed["id"])
    assert kept["word_id"] == words[kept["prompt"]]["id"]


async def test_cannot_answer_someone_elses_item(alice: Client, bob: Client) -> None:
    await seed(alice)
    item = (await start(alice))["items"][0]
    response = await bob.post(f"/api/training/items/{item['id']}/answer", json={"option": 0})
    assert response.status_code == 404


async def test_option_out_of_range(alice: Client) -> None:
    await seed(alice)
    item = (await start(alice))["items"][0]
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"option": 6})
    assert response.status_code == 422


@pytest.mark.parametrize("option", [4, 5])
async def test_new_options_and_invalid_replay(app: FastAPI, alice: Client, option: int) -> None:
    await seed(alice)
    item = (await start(alice))["items"][0]
    url = f"/api/training/items/{item['id']}/answer"
    for invalid in (6, -1, True, 1.0, "1"):
        response = await alice.post(url, json={"option": invalid})
        assert response.status_code == 422
        assert response.headers["cache-control"] == "no-store"
    first = await alice.post(url, json={"option": option})
    assert first.status_code == 200 and first.json()["chosen_option"] == option
    assert (await alice.post(url, json={"option": 6})).status_code == 422
    right = await correct_option(app, item["id"])
    replay = (await alice.post(url, json={"option": (right + 1) % 6})).json()
    if first.json()["correct"]:
        assert replay == first.json()
    else:
        assert replay["correct"] is False and replay["delta"] == 0


@pytest.mark.parametrize("option", range(4))
async def test_legacy_four_option_snapshot(
    app: FastAPI, alice: Client, bob: Client, option: int
) -> None:
    word = await add_word(alice, "cat", "кот")
    database: Database = app.state.db
    async with database.sessions() as db:
        saved_word = await db.get(Word, word["id"])
        assert saved_word is not None
        session = TrainingSession(
            owner_id=saved_word.owner_id, mode="choice", direction="en_ru", difficulty="medium"
        )
        item = TrainingItem(
            word_id=saved_word.id,
            word_content_version=saved_word.content_version,
            word_training_version=saved_word.training_version,
            position=0,
            prompt="cat",
            options=["кот", "собака", "корова", "лиса"],
            correct_option=option,
        )
        session.items.append(item)
        db.add(session)
        await db.commit()
        item_id = item.id
    url = f"/api/training/items/{item_id}/answer"
    assert (await bob.post(url, json={"option": 5})).status_code == 404
    for invalid in (4, 5, 6):
        assert (await alice.post(url, json={"option": invalid})).status_code == 422
    alice.headers.pop("X-CSRF-Token")
    assert (await alice.post(url, json={"option": option})).status_code == 403
    alice.headers["X-CSRF-Token"] = alice.csrf
    first = await alice.post(url, json={"option": option})
    assert first.status_code == 200 and first.json()["progress"] == 4
    assert (await alice.post(url, json={"option": 4})).status_code == 422
    assert (await alice.post(url, json={"option": 0})).json() == first.json()


@pytest.mark.parametrize("direction", ["en_ru", "ru_en"])
async def test_ambiguous_pool_creates_no_partial_session(
    app: FastAPI, alice: Client, direction: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(distractors, "choice_candidates", lambda: [])
    for en, ru in ANIMALS:
        await add_word(alice, en, ru, "общее")
    response = await alice.post("/api/training/sessions", json={"direction": direction})
    assert response.status_code == 409 and response.json()["detail"] == "not_enough_words"
    database: Database = app.state.db
    async with database.sessions() as db:
        assert (await db.scalars(select(TrainingSession))).all() == []
        assert (await db.scalars(select(TrainingItem))).all() == []
