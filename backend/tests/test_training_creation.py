from itertools import permutations, product
from typing import Any

import pytest
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from lexicona.application import training_creation as training
from lexicona.application import words
from lexicona.domain import distractors
from lexicona.infrastructure.db import Database
from tests.conftest import Client, add_word


def test_each_draw_sequence_produces_a_distinct_permutation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pool: list[training.ChoiceCandidate] = list(distractors.choice_candidates()[:4])
    expected = set(permutations(word.headword for word in pool))
    for sequence in product(range(4), range(3), range(2), range(1)):
        draws = iter(sequence)
        monkeypatch.setattr(training._rng, "randrange", lambda stop, draws=draws: next(draws))
        expected.remove(tuple(word.headword for word in training._random_candidates(pool)))
    assert not expected


async def test_choice_all_draws_only_needed_options_once(
    alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    for i in range(10):
        await add_word(alice, f"target{i}", f"цель{i}")
    draws: list[int] = []

    def first(stop: int) -> int:
        draws.append(stop)
        return 0

    def no_full_shuffle(*args: Any) -> None:
        pytest.fail("Ordered choice sessions should not shuffle the entire pool")

    monkeypatch.setattr(training._rng, "randrange", first)
    monkeypatch.setattr(training._rng, "sample", no_full_shuffle)
    response = await alice.post(
        "/api/training/sessions", json={"size": "all", "order": "created_asc"}
    )
    assert response.status_code == 201
    items = response.json()["items"]
    assert [item["prompt"] for item in items] == [f"target{i}" for i in range(10)]
    for i, item in enumerate(items):
        assert item["options"][0] == f"цель{i}"
        assert len(set(item["options"])) == 6
    # Five fillers and one correct position per item, plus one self-skip.
    assert len(draws) == 61


async def test_word_cannot_disappear_between_selection_and_insert(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word = await add_word(alice, "target", "цель")
    database: Database = app.state.db
    select_targets = training._select_targets
    blocked = False

    async def select_then_delete(*args: Any) -> Any:
        nonlocal blocked
        selected = await select_targets(*args)
        owner_id = selected[0][0].owner_id
        async with database.sessions() as writer:
            await writer.execute(text("PRAGMA busy_timeout=1"))
            await words.delete_word(writer, await words.owned_word(writer, owner_id, word["id"]))
            try:
                await writer.commit()
            except OperationalError as error:
                assert "database is locked" in str(error.orig)
                blocked = True
        return selected

    monkeypatch.setattr(training, "_select_targets", select_then_delete)
    response = await alice.post("/api/training/sessions", json={"mode": "input"})
    assert response.status_code == 201
    assert blocked
    assert response.json()["items"][0]["word_id"] == word["id"]
    assert (await alice.delete(f"/api/words/{word['id']}")).status_code == 204
