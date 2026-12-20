import asyncio
from typing import Any

import pytest
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words
from lexicona.infrastructure.models import Word
from tests.conftest import Client, add_word
from tests.test_admin_words import ACTIVE_FLAGS, CAT, account, audit, check, selected
from tests.test_admin_words import operator as operator
from tests.test_srs import get_progress, progress_tuple, set_progress_state, start
from tests.test_words import set_progress


async def test_state_strict_body_and_required_current_content_token(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = f"{await selected(alice)}/words/{word_id}"
    original = (await operator.get(path)).json()
    token = original["edit_token"]
    body = {"expected": ACTIVE_FLAGS, "state": {**ACTIVE_FLAGS, "is_excluded": True}}
    headers = {"If-Match": token}
    for bad in ({}, {"expected": ACTIVE_FLAGS}, {"state": ACTIVE_FLAGS}, {**body, "progress": 0}):
        check(await operator.patch(path + "/state", json=bad, headers=headers), 422)
    invalid_flags: tuple[object, ...] = (
        None,
        [],
        {"is_learned": False},
        {"is_excluded": False},
        {**ACTIVE_FLAGS, "owner_id": "other"},
        *(
            {**ACTIVE_FLAGS, flag: value}
            for flag in ACTIVE_FLAGS
            for value in (0, 1, "false", None)
        ),
    )
    for section in ("expected", "state"):
        for bad_section in invalid_flags:
            check(
                await operator.patch(
                    path + "/state", json={**body, section: bad_section}, headers=headers
                ),
                422,
            )
    check(
        await operator.patch(path + "/state?anything=1", json=body, headers=headers),
        422,
        "invalid_admin_word_query",
    )
    check(await operator.patch(path + "/state", json=body), 428, "word_precondition_required")
    for invalid_headers in (
        {"If-Match": "*"},
        {"If-Match": f"W/{token}"},
        {"If-Match": f"{token}, {token}"},
        [("If-Match", token), ("If-Match", token)],
    ):
        check(
            await operator.patch(path + "/state", json=body, headers=invalid_headers),
            422,
            "invalid_word_precondition",
        )
    personal = await alice.put(f"/api/words/{word_id}", json={**CAT, "note": "new"})
    check(personal, 200)
    check(await operator.patch(path + "/state", json=body, headers=headers), 412, "word_changed")
    current = (await operator.get(path)).json()
    assert current == {**personal.json(), "edit_token": f'"{word_id}:2"'}
    assert await audit(app.state.db) == []


@pytest.mark.parametrize("flag", ["is_learned", "is_excluded"])
@pytest.mark.parametrize("noop", [True, False])
async def test_state_checks_both_flags_after_personal_writer_commits(
    app: FastAPI,
    operator: Client,
    alice: Client,
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    noop: bool,
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = f"{await selected(alice)}/words/{word_id}"
    before = (await operator.get(path)).json()
    other_flag = next(key for key in ACTIVE_FLAGS if key != flag)
    body = {"expected": ACTIVE_FLAGS, "state": {**ACTIVE_FLAGS, other_flag: not noop}}
    wrote, release, attempted = asyncio.Event(), asyncio.Event(), asyncio.Event()
    transition_name = {"is_learned": "set_learned", "is_excluded": "set_excluded"}[flag]
    transition = getattr(words, transition_name)
    execute = AsyncSession.execute

    async def hold_personal_write(*args: Any, **kwargs: Any) -> None:
        await transition(*args, **kwargs)
        wrote.set()
        await release.wait()

    async def observe_lock(db: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        if str(statement) == "BEGIN IMMEDIATE":
            attempted.set()
        return await execute(db, statement, *args, **kwargs)

    monkeypatch.setattr(words, transition_name, hold_personal_write)
    monkeypatch.setattr(AsyncSession, "execute", observe_lock)
    personal = "learned" if flag == "is_learned" else "training"
    prior = asyncio.create_task(alice.patch(f"/api/words/{word_id}/{personal}", json={flag: True}))
    try:
        await asyncio.wait_for(wrote.wait(), timeout=3)
        admin = asyncio.create_task(
            operator.patch(path + "/state", json=body, headers={"If-Match": before["edit_token"]})
        )
        try:
            await asyncio.wait_for(attempted.wait(), timeout=3)
        finally:
            release.set()
            result = await asyncio.wait_for(admin, timeout=5)
    finally:
        release.set()
        personal_result = await asyncio.wait_for(prior, timeout=5)
    check(personal_result, 200)
    check(result, 412, "word_changed")
    assert (await operator.get(path)).json() == {
        **before,
        flag: True,
        "review_token": personal_result.json()["review_token"],
        "updated_at": personal_result.json()["updated_at"],
    }
    assert await audit(app.state.db) == []


async def test_only_one_concurrent_admin_state_change_uses_same_flags(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = f"{await selected(alice)}/words/{word_id}"
    before = (await operator.get(path)).json()
    results = await asyncio.gather(
        *(
            operator.patch(
                path + "/state",
                json={"expected": ACTIVE_FLAGS, "state": {**ACTIVE_FLAGS, flag: True}},
                headers={"If-Match": before["edit_token"]},
            )
            for flag in ACTIVE_FLAGS
        )
    )
    success, stale = sorted(results, key=lambda response: response.status_code)
    check(success, 200)
    check(stale, 412, "word_changed")
    assert (await operator.get(path)).json() == success.json()
    assert success.json()["is_learned"] != success.json()["is_excluded"]
    assert success.json()["edit_token"] == before["edit_token"]
    assert await audit(app.state.db) == [
        (await account(operator), await account(alice), word_id, "update")
    ]


@pytest.mark.parametrize("failure", ["ignored_update", "audit", "commit"])
async def test_state_rolls_back_both_flags_if_write_is_not_confirmed(
    app: FastAPI, operator: Client, alice: Client, failure: str
) -> None:
    word_id = (await add_word(alice, "cat", "кот"))["id"]
    path = f"{await selected(alice)}/words/{word_id}"
    before = (await operator.get(path)).json()
    async with app.state.db.sessions() as db:
        if failure == "ignored_update":
            await db.execute(
                text(
                    "CREATE TRIGGER ignore_exclusion BEFORE UPDATE OF is_excluded ON words "
                    "BEGIN SELECT RAISE(IGNORE); END"
                )
            )
        elif failure == "audit":
            await db.execute(
                text(
                    "CREATE TRIGGER reject_state_audit BEFORE INSERT ON admin_word_audit "
                    "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
                )
            )
        else:
            await db.execute(text("CREATE TABLE state_parent (id INTEGER PRIMARY KEY)"))
            await db.execute(
                text(
                    "CREATE TABLE state_child (id INTEGER REFERENCES state_parent(id) "
                    "DEFERRABLE INITIALLY DEFERRED)"
                )
            )
            await db.execute(
                text(
                    "CREATE TRIGGER reject_state_commit AFTER INSERT ON admin_word_audit "
                    "BEGIN INSERT INTO state_child VALUES (1); END"
                )
            )
        await db.commit()
    result = await operator.patch(
        path + "/state",
        headers={"If-Match": before["edit_token"]},
        json={"expected": ACTIVE_FLAGS, "state": dict.fromkeys(ACTIVE_FLAGS, True)},
    )
    check(result, 500, "admin_word_database_error")
    assert (await operator.get(path)).json() == before
    assert await audit(app.state.db) == []


async def test_state_transitions_preserve_progress_schedule_content_and_training_semantics(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    word_id = (await add_word(alice, "cat", "кот", note="pet", tags=["pets"]))["id"]
    path = f"{await selected(alice)}/words/{word_id}"
    await set_progress(app, word_id, 37)
    await set_progress_state(app, word_id, stage=2, has_review=True, progress_version=7)
    before = (await operator.get(path)).json()
    schedule = progress_tuple(await get_progress(app, word_id))
    expected = ACTIVE_FLAGS
    updated_at = before["updated_at"]
    review_token = before["review_token"]
    updates: list[tuple[str, str, str, str]] = []
    event = (await account(operator), await account(alice), word_id, "update")

    async def change(state: dict[str, bool], training_version: int) -> None:
        nonlocal expected, updated_at, review_token
        response = await operator.patch(
            path + "/state",
            headers={"If-Match": before["edit_token"]},
            json={"expected": expected, "state": state},
        )
        check(response, 200)
        after = response.json()
        assert after == (await operator.get(path)).json()
        assert after == {
            **before,
            **state,
            "review_token": after["review_token"],
            "updated_at": after["updated_at"],
        }
        if expected != state:
            assert after["review_token"] is not None and after["review_token"] != review_token
            updates.append(event)
        else:
            assert after["updated_at"] == updated_at
            assert after["review_token"] == review_token
        expected = state
        updated_at = after["updated_at"]
        review_token = after["review_token"]
        assert await audit(app.state.db) == updates
        assert progress_tuple(await get_progress(app, word_id)) == schedule
        async with app.state.db.sessions() as db:
            word = await db.get(Word, word_id)
            assert word is not None
            assert (word.content_version, word.edit_revision, word.training_version) == (
                1,
                1,
                training_version,
            )

    async def unavailable(item_id: str, answer: str = "кот") -> None:
        response = await alice.post(f"/api/training/items/{item_id}/answer", json={"text": answer})
        check(response, 200)
        assert response.json() == {
            "outcome": "unavailable",
            "reason": "training_state_changed",
            "delta": 0,
            "progress": 37,
        }

    await change(ACTIVE_FLAGS, 1)  # A current no-op is a successful, unaudited read.
    learned_item = (await start(alice, mode="input", size=1))["items"][0]["id"]
    await change({**ACTIVE_FLAGS, "is_learned": True}, 1)
    await unavailable(learned_item)
    training = "/api/training/sessions"
    check(await alice.post(training, json={"mode": "input", "size": 1}), 409)
    await change(ACTIVE_FLAGS, 1)
    excluded_item = (await start(alice, mode="input", size=1))["items"][0]["id"]
    pack = await alice.post("/api/training/offline-pack", json={"key": "a" * 32, "version": 3})
    check(pack, 200)
    offline_track = next(track for track in pack.json()["exercises"] if track["mode"] == "input")
    offline_item = offline_track["items"][0]["id"]
    excluded = {**ACTIVE_FLAGS, "is_excluded": True}
    await change(excluded, 2)
    await change(excluded, 2)
    check(
        await alice.post(training, json={"mode": "input", "size": 1, "include_learned": True}),
        409,
    )
    await change({**ACTIVE_FLAGS, "is_learned": True}, 3)  # Both flags change in one save.
    await change(ACTIVE_FLAGS, 3)
    await unavailable(excluded_item)
    await unavailable(offline_item, "cat")
    assert (await start(alice, mode="input", size=1))["items"][0]["prompt"] == "cat"
    assert progress_tuple(await get_progress(app, word_id)) == schedule
