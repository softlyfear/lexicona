import asyncio
from typing import Any, cast

import pytest
from fastapi import FastAPI

from tests.conftest import Client, add_word
from tests.test_words import set_progress


async def start_input(client: Client, direction: str = "en_ru") -> dict[str, Any]:
    response = await client.post(
        "/api/training/sessions", json={"mode": "input", "direction": direction, "size": 10}
    )
    assert response.status_code == 201, response.text
    return cast(dict[str, Any], response.json()["items"][0])


@pytest.mark.parametrize(
    ("direction", "prompt", "answer", "expected"),
    [
        ("en_ru", "cat", "  КОШКА. ", ["кот", "кошка"]),
        ("ru_en", "кот, кошка", "CAT.", ["cat"]),
    ],
)
async def test_input_checks_snapshot_without_leaking(
    alice: Client, direction: str, prompt: str, answer: str, expected: list[str]
) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    item = await start_input(alice, direction)
    assert item == {
        "id": item["id"],
        "prompt": prompt,
        "options": [],
        "transcription": None,
        "word_id": word["id"],
    }
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": answer})
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "answered",
        "correct": True,
        "submitted_text": answer,
        "expected_answers": expected,
        "delta": 8,
        "progress": 8,
    }
    assert response.headers["cache-control"] == "no-store"


async def test_verb_forms_are_checked_by_field_and_resume_without_revealing(alice: Client) -> None:
    word = {
        "headword": "Forgets",
        "translations": ["забывать"],
        "verb_forms": {"past_simple": ["forgot"], "past_participle": ["forgotten", "forgot"]},
    }
    saved = await alice.post("/api/words", json=word)
    assert saved.status_code == 201, saved.text
    regular = await start_input(alice, "ru_en")
    assert regular["prompt"] == "забывать"
    assert "asks_verb_forms" not in regular

    started = await alice.post(
        "/api/training/sessions",
        json={"mode": "input", "direction": "ru_en", "include_verb_forms": True},
    )
    assert started.status_code == 201, started.text
    session = started.json()
    item = session["items"][0]
    assert item["asks_verb_forms"] is True
    assert item["prompt"] == "forget"
    assert "forgot" not in started.text
    url = f"/api/training/items/{item['id']}"
    assert (await alice.post(f"{url}/hint", json={"text": ""})).status_code == 422
    assert (await alice.post(f"{url}/answer", json={"text": "forgot"})).status_code == 422

    swapped = {"past_simple": "forgotten", "past_participle": "forgot"}
    wrong = await alice.post(f"{url}/answer", json=swapped)
    assert wrong.status_code == 200
    assert (wrong.json()["correct"], wrong.json()["delta"]) == (False, -4)
    assert wrong.json()["incorrect_forms"] == ["past_simple"]
    assert wrong.json()["expected_answers"] == []
    resumed = await alice.get(f"/api/training/sessions/{session['id']}")
    snapshot = resumed.json()["items"][0]
    assert snapshot["asks_verb_forms"] is True
    assert snapshot["state"] == "retryable"
    assert snapshot["result"]["submitted_text"] == "forgotten\nforgot"
    assert snapshot["result"]["incorrect_forms"] == ["past_simple"]
    assert "expected_answers" not in snapshot["result"]

    corrected = {"past_simple": " FORGOT. ", "past_participle": "forgot"}
    correct = await alice.post(f"{url}/answer", json=corrected)
    assert correct.status_code == 200
    assert (correct.json()["correct"], correct.json()["delta"]) == (True, 0)
    assert correct.json()["expected_answers"] == ["forgot", "forgotten / forgot"]


@pytest.mark.parametrize(
    ("headword", "translation", "verb_forms"),
    [
        ("put", "класть", None),
        ("come", "приходить", None),
        (
            "Costs",
            "стоить",
            {"past_simple": ["costed", "COST."], "past_participle": ["costed"]},
        ),
        (
            "re-read",
            "перечитывать",
            {"past_simple": ["reread"], "past_participle": ["RE READ."]},
        ),
    ],
)
async def test_verb_forms_fall_back_to_translation_when_prompt_reveals_an_answer(
    alice: Client, headword: str, translation: str, verb_forms: dict[str, list[str]] | None
) -> None:
    word: dict[str, Any] = {"headword": headword, "translations": [translation]}
    if verb_forms is not None:
        word["verb_forms"] = verb_forms
    saved = await alice.post("/api/words", json=word)
    assert saved.status_code == 201, saved.text

    started = await alice.post(
        "/api/training/sessions",
        json={"mode": "input", "direction": "ru_en", "include_verb_forms": True},
    )
    assert started.status_code == 201, started.text
    (item,) = started.json()["items"]
    assert item["prompt"] == translation
    assert item["word_id"] == saved.json()["id"]
    assert "asks_verb_forms" not in item

    answer = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": headword})
    assert answer.status_code == 200, answer.text
    assert (answer.json()["correct"], answer.json()["delta"]) == (True, 8)
    assert answer.json()["expected_answers"] == [headword]


async def test_editing_verb_forms_invalidates_the_open_forms_exercise(alice: Client) -> None:
    word = {
        "headword": "go",
        "translations": ["идти"],
        "verb_forms": {"past_simple": ["went"], "past_participle": ["gone"]},
    }
    saved = await alice.post("/api/words", json=word)
    assert saved.status_code == 201, saved.text
    started = await alice.post(
        "/api/training/sessions",
        json={"mode": "input", "direction": "ru_en", "include_verb_forms": True},
    )
    assert started.status_code == 201, started.text
    session = started.json()
    updated = await alice.put(f"/api/words/{saved.json()['id']}", json={**word, "verb_forms": None})
    assert updated.status_code == 200, updated.text
    item = session["items"][0]
    resumed = await alice.get(f"/api/training/sessions/{session['id']}")
    assert resumed.json()["items"][0]["result"]["outcome"] == "unavailable"
    revealed = await alice.post(f"/api/training/items/{item['id']}/reveal")
    assert revealed.json()["outcome"] == "unavailable"
    assert "expected_answers" not in revealed.json()


async def test_input_invalid_answers_do_not_close_item(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/answer"
    for invalid in (
        {"option": 0},
        {"text": "  .  "},
        {"text": "x" * 201},
        {"text": "кот", "option": 0},
        {"text": 8},
        {},
    ):
        response = await alice.post(url, json=invalid)
        assert response.status_code == 422, invalid
    response = await alice.post(url, json={"text": "кот"})
    assert response.json()["delta"] == 8


async def test_input_retries_and_concurrent_answers_apply_once(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/answer"
    results = await asyncio.gather(
        *[alice.post(url, json={"text": text}) for text in ["кот", "ошибка", "кот"]]
    )
    bodies = [response.json() for response in results]
    assert all(response.status_code == 200 for response in results)
    assert all(body == bodies[0] for body in bodies)
    first = bodies[0]
    assert (first["correct"], first["delta"], first["progress"]) in {(True, 8, 8), (False, -4, 0)}
    again = await alice.post(url, json={"text": "different answer"})
    if first["correct"]:
        assert again.json() == first
    else:
        assert again.json()["correct"] is False
        assert again.json()["delta"] == 0
        assert again.json()["progress"] == 0
        final = await alice.post(url, json={"text": "кот"})
        assert final.json()["correct"] is True
        assert final.json()["delta"] == 0
        assert final.json()["progress"] == 0


async def test_input_snapshot_stale_meaning_and_difficulty(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 50)
    await alice.put("/api/auth/settings", json={"difficulty": "very_easy"})
    item = await start_input(alice)
    await alice.put("/api/auth/settings", json={"difficulty": "very_hard"})
    await alice.put(f"/api/words/{word['id']}", json={"headword": "cat", "translations": ["котик"]})
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кошка"})
    assert response.json() == {
        "outcome": "answered",
        "correct": True,
        "submitted_text": "кошка",
        "expected_answers": ["кот", "кошка"],
        "delta": 0,
        "progress": 50,
    }
    item = await start_input(alice)
    await alice.put("/api/auth/settings", json={"difficulty": "very_easy"})
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "котик"})
    assert response.json()["delta"] == 4  # very_hard was frozen at the second session start


async def test_letter_hint_stays_with_the_primary_translation(alice: Client) -> None:
    await add_word(alice, "cat", "кошка", "кот")
    item = await start_input(alice)
    hinted = await alice.post(f"/api/training/items/{item['id']}/hint", json={"text": "ко"})
    assert hinted.status_code == 200
    assert hinted.json() == {"text": "кош", "complete": False}
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кошка"})
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 4
    assert answered.json()["progress"] == 4


async def test_reordering_translations_keeps_the_open_answer_score(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 40)
    item = await start_input(alice)
    edited = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "cat", "translations": ["кошка", "кот"]},
    )
    assert edited.json()["progress"] == 40
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"})
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 8
    assert answered.json()["progress"] == 48


async def test_letter_hint_reveals_one_character_and_halves_the_gain(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/hint"
    first = await alice.post(url, json={"text": ""})
    assert first.status_code == 200
    assert first.json() == {"text": "к", "complete": False}
    second = await alice.post(url, json={"text": first.json()["text"]})
    assert second.json() == {"text": "ко", "complete": False}
    third = await alice.post(url, json={"text": "ко"})
    assert third.json() == {"text": "кот", "complete": True}
    answered = await alice.post(
        f"/api/training/items/{item['id']}/answer", json={"text": third.json()["text"]}
    )
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 0
    assert answered.json()["progress"] == 0


async def test_typed_prefix_with_hints_still_earns_half(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/hint"
    first = await alice.post(url, json={"text": "к"})
    assert first.json() == {"text": "ко", "complete": False}
    second = await alice.post(url, json={"text": "ко"})
    assert second.json() == {"text": "кот", "complete": True}
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"})
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 4
    assert answered.json()["progress"] == 4


async def test_fully_hinted_phrase_earns_nothing(alice: Client) -> None:
    await add_word(alice, "cat", "домашний кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/hint"
    text = ""
    for _ in range(11):
        text = (await alice.post(url, json={"text": text})).json()["text"]
    assert text == "домашний кот"
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": text})
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 0
    assert answered.json()["progress"] == 0


async def test_fully_hinted_answer_does_not_advance_srs(app: FastAPI, alice: Client) -> None:
    from sqlalchemy import select

    from lexicona.infrastructure.models import WordProgress

    word = await add_word(alice, "cat", "домашний кот")
    response = await alice.post(
        "/api/training/sessions",
        json={"mode": "input", "purpose": "scheduled", "size": 10},
    )
    assert response.status_code == 201, response.text
    item = response.json()["items"][0]
    text = ""
    for _ in range(11):
        text = (
            await alice.post(f"/api/training/items/{item['id']}/hint", json={"text": text})
        ).json()["text"]
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": text})
    assert answered.json()["delta"] == 0
    async with app.state.db.sessions() as db:
        progress = await db.scalar(select(WordProgress).where(WordProgress.word_id == word["id"]))
    assert progress is not None
    assert progress.stage == 0
    assert progress.review_count == 0
    assert progress.has_review is False


async def test_letter_hint_keeps_a_penalty_and_a_clean_answer(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    hinted = await start_input(alice)
    assert (
        await alice.post(f"/api/training/items/{hinted['id']}/hint", json={"text": "кх"})
    ).json()["text"] == "ко"
    wrong = await alice.post(f"/api/training/items/{hinted['id']}/answer", json={"text": "собака"})
    assert wrong.json()["delta"] == -4

    clean = await start_input(alice)
    preview = await alice.post(f"/api/training/items/{clean['id']}/hint", json={"text": "кот"})
    assert preview.json() == {"text": "кот", "complete": True}
    right = await alice.post(f"/api/training/items/{clean['id']}/answer", json={"text": "кот"})
    assert right.json()["delta"] == 8


async def test_letter_hint_is_private_and_not_for_choice(alice: Client, bob: Client) -> None:
    await add_word(alice, "cat", "кот")
    for index in range(5):
        await add_word(alice, f"word{index}", f"перевод{index}")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/hint"
    assert (await bob.post(url, json={"text": ""})).status_code == 404
    del alice.headers["X-CSRF-Token"]
    assert (await alice.post(url, json={"text": ""})).status_code == 403
    alice.headers["X-CSRF-Token"] = alice.csrf
    started = await alice.post(
        "/api/training/sessions", json={"mode": "choice", "direction": "en_ru", "size": 1}
    )
    assert started.status_code == 201, started.text
    choice = started.json()["items"][0]
    refused = await alice.post(f"/api/training/items/{choice['id']}/hint", json={"text": ""})
    assert refused.status_code == 422
    assert "кот" not in refused.text


async def test_input_other_user_and_missing_csrf(alice: Client, bob: Client) -> None:
    await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/answer"
    assert (await bob.post(url, json={"text": "кот"})).status_code == 404
    del alice.headers["X-CSRF-Token"]
    assert (await alice.post(url, json={"text": "кот"})).status_code == 403
    alice.headers["X-CSRF-Token"] = alice.csrf
    assert (await alice.post(url, json={"text": "кот"})).json()["progress"] == 8


async def test_input_progress_bounds_and_conservative_normalization(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, "can't", "не могу")
    await set_progress(app, word["id"], 98)
    item = await start_input(alice, "ru_en")
    response = await alice.post(
        f"/api/training/items/{item['id']}/answer", json={"text": " CAN’T. "}
    )
    assert response.json()["correct"] is True
    assert response.json()["progress"] == 100

    await set_progress(app, word["id"], 2)
    item = await start_input(alice, "ru_en")
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "can"})
    assert response.json()["correct"] is False
    assert response.json()["delta"] == -4
    assert response.json()["progress"] == 0


async def test_input_cosmetic_edit_keeps_snapshot_and_progress(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 30)
    item = await start_input(alice)
    response = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "Cat", "translations": ["Кот", "кошка"], "note": "pet"},
    )
    assert response.status_code == 200
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "КОТ"})
    assert response.json()["expected_answers"] == ["кот", "кошка"]
    assert response.json()["delta"] == 8
    assert response.json()["progress"] == 38


async def test_input_session_owner_csrf_and_no_store(alice: Client, bob: Client) -> None:
    await add_word(alice, "cat", "кот")
    payload = {"mode": "input", "direction": "en_ru", "size": 1}
    response = await bob.post("/api/training/sessions", json=payload)
    assert response.status_code == 409
    assert response.json()["detail"] == "not_enough_words"
    assert response.headers["cache-control"] == "no-store"

    del alice.headers["X-CSRF-Token"]
    assert (await alice.post("/api/training/sessions", json=payload)).status_code == 403
    alice.headers["X-CSRF-Token"] = alice.csrf
    response = await alice.post("/api/training/sessions", json=payload)
    assert response.status_code == 201
    assert response.headers["cache-control"] == "no-store"
    assert len(response.json()["items"]) == 1


async def test_input_answer_length_and_deleted_item(alice: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    item = await start_input(alice)
    url = f"/api/training/items/{item['id']}/answer"
    response = await alice.post(url, json={"text": "x" * 200})
    assert response.status_code == 200
    assert response.json()["submitted_text"] == "x" * 200
    assert response.json()["correct"] is False

    item = await start_input(alice)
    assert (await alice.delete(f"/api/words/{word['id']}")).status_code == 204
    response = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"})
    assert response.status_code == 200 and response.json()["reason"] == "word_deleted"


def test_migration_preserves_choice_and_refuses_loss_of_typed_items(tmp_path: Any) -> None:
    import sqlite3

    from alembic import command

    from tests.test_app import alembic_config

    file = tmp_path / "existing.db"
    config = alembic_config(f"sqlite+aiosqlite:///{file}")
    command.upgrade(config, "b24a4bb7ec9e")
    with sqlite3.connect(file) as db:
        db.execute(
            "INSERT INTO users (id, login, password_hash, is_admin, difficulty, created_at) "
            "VALUES ('u', 'alice', 'hash', 0, 'medium', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO words (id, owner_id, headword, normalized_headword, progress, "
            "content_version, created_at, updated_at) "
            "VALUES ('w', 'u', 'cat', 'cat', 0, 1, '2026-01-01', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO training_sessions (id, owner_id, mode, direction, difficulty, created_at) "
            "VALUES ('s', 'u', 'choice', 'en_ru', 'medium', '2026-01-01')"
        )
        db.execute(
            "INSERT INTO training_items (id, session_id, word_id, word_content_version, position, "
            "prompt, options, correct_option, chosen_option, is_correct, delta, answered_at) "
            "VALUES ('i', 's', 'w', 1, 0, 'cat', '[\"кот\",\"пёс\"]', 0, 0, 1, 4, '2026-01-01')"
        )
    command.upgrade(config, "head")
    with sqlite3.connect(file) as db:
        row = db.execute(
            "SELECT correct_option, chosen_option, is_correct, delta, expected_answers, "
            "submitted_text FROM training_items WHERE id = 'i'"
        ).fetchone()
        assert row == (0, 0, 1, 4, None, None)
        db.execute(
            "INSERT INTO training_items (id, session_id, word_id, word_content_version, "
            "position, prompt, options, correct_option, expected_answers) "
            "VALUES ('input', 's', 'w', 1, 1, 'cat', '[]', NULL, '[\"кот\"]')"
        )
    with pytest.raises(RuntimeError, match="Cannot downgrade"):
        command.downgrade(config, "b24a4bb7ec9e")
    with sqlite3.connect(file) as db:
        assert db.execute("SELECT count(*) FROM training_items").fetchone() == (2,)


async def test_progress_is_capped_at_100(app: FastAPI, alice: Client) -> None:
    from sqlalchemy import select

    from lexicona.infrastructure.models import Word

    word = await add_word(alice, "cat", "кот")
    await set_progress(app, word["id"], 95)
    item = await start_input(alice)
    answered = await alice.post(f"/api/training/items/{item['id']}/answer", json={"text": "кот"})
    assert answered.json()["correct"] is True
    assert answered.json()["delta"] == 8
    assert answered.json()["progress"] == 100
    async with app.state.db.sessions() as db:
        saved = await db.scalar(select(Word).where(Word.id == word["id"]))
    assert saved is not None and saved.progress == 100
