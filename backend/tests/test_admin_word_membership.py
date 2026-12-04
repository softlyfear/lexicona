import asyncio

import pytest
from fastapi import FastAPI
from sqlalchemy import text

from lexicona.infrastructure.models import Word
from tests.conftest import Client, add_word
from tests.test_admin_words import account, audit, check, selected
from tests.test_admin_words import operator as operator
from tests.test_srs import get_progress, progress_tuple, set_progress_state
from tests.test_words import set_progress


async def test_tag_search_filters_all_states_before_paging_and_scopes_tag(
    app: FastAPI, operator: Client, alice: Client, bob: Client
) -> None:
    target = await selected(alice)
    path = f"{target}/words/search"
    linked_excluded = await add_word(alice, "tree", "дерево", tags=["nature"])
    linked_learned = await add_word(alice, "flower", "деревянный цветок", tags=["nature"])
    unlinked_excluded = await add_word(alice, "chair", "деревянный стул")
    unlinked_learned = await add_word(alice, "table", "деревянный стол", tags=["furniture"])
    await add_word(alice, "cat", "кот", tags=["nature"])
    await add_word(alice, "cup", "чашка")
    foreign = await add_word(bob, "forest", "деревья", tags=["nature"])
    for word in (linked_excluded, unlinked_excluded):
        response = await alice.patch(
            f"/api/words/{word['id']}/training", json={"is_excluded": True}
        )
        check(response, 200)
    for word in (linked_learned, unlinked_learned):
        response = await alice.patch(f"/api/words/{word['id']}/learned", json={"is_learned": True})
        check(response, 200)
    tag_id = linked_excluded["tags"][0]["id"]
    for linked, newest, oldest in (
        (True, linked_learned, linked_excluded),
        (False, unlinked_learned, unlinked_excluded),
    ):
        body = {"q": " ДЕРЕВ ", "tag": {"id": tag_id, "linked": linked}, "limit": 1}
        first = await operator.post(path, json=body)
        second = await operator.post(path, json={**body, "offset": 1})
        check(first, 200)
        check(second, 200)
        assert first.json()["next_offset"] == 1
        assert second.json()["next_offset"] is None
        assert [(item["id"], item["is_learned"]) for item in first.json()["items"]] == [
            (newest["id"], True)
        ]
        assert [(item["id"], item["is_excluded"]) for item in second.json()["items"]] == [
            (oldest["id"], True)
        ]
        for invalid_id in ("missing", foreign["tags"][0]["id"]):
            check(
                await operator.post(path, json={"tag": {"id": invalid_id, "linked": linked}}),
                404,
                "tag_not_found",
            )
    for invalid in (
        {},
        {"id": tag_id},
        {"id": "", "linked": True},
        {"id": 123, "linked": True},
        {"id": tag_id, "linked": "false"},
        {"id": tag_id, "linked": False, "owner_id": "other"},
    ):
        check(await operator.post(path, json={"tag": invalid}), 422)
    assert await audit(app.state.db) == []


async def test_membership_authorization_validation_and_stale_preconditions(
    app: FastAPI, operator: Client, alice: Client, bob: Client, anon: Client
) -> None:
    target = await selected(alice)
    original = await add_word(alice, "cat", "кот", tags=["pets"])
    foreign = await add_word(bob, "fox", "лиса", tags=["animals"])
    tag = (await operator.post(f"{target}/tags", json={"name": "new"})).json()
    word_path = f"{target}/words/{original['id']}"
    before = (await operator.get(word_path)).json()
    path = f"{word_path}/tags/{tag['id']}"
    body = {"expected_name": tag["name"], "linked": True}
    headers = {"If-Match": before["edit_token"]}
    check(await anon.patch(path, json=body, headers=headers), 401, "not_authenticated")
    check(await bob.patch(path, json=body, headers=headers), 403, "admin_required")
    foreign_word_path = path.replace(original["id"], foreign["id"])
    check(
        await operator.patch(foreign_word_path, json=body, headers=headers),
        404,
        "word_not_found",
    )
    for tag_id in ("missing", foreign["tags"][0]["id"]):
        check(
            await operator.patch(f"{word_path}/tags/{tag_id}", json=body, headers=headers),
            404,
            "tag_not_found",
        )
    del operator.headers["X-CSRF-Token"]
    check(await operator.patch(path, json=body, headers=headers), 403, "csrf_failed")
    operator.headers["X-CSRF-Token"] = operator.csrf
    check(
        await operator.patch(path, json=body, headers={**headers, "Origin": "https://example.com"}),
        403,
        "csrf_failed",
    )
    for invalid in (
        {"linked": True},
        {"expected_name": tag["name"]},
        *({**body, "expected_name": name} for name in ("", "x" * 81, 123)),
        *({**body, "linked": linked} for linked in (None, 1, "true")),
        {**body, "tags": []},
    ):
        check(await operator.patch(path, json=invalid, headers=headers), 422)
    check(await operator.patch(path, json=body), 428, "word_precondition_required")
    check(
        await operator.patch(path, json=body, headers={"If-Match": "*"}),
        422,
        "invalid_word_precondition",
    )
    renamed = await operator.put(
        f"{target}/tags/{tag['id']}", json={"name": "New", "expected_name": tag["name"]}
    )
    check(renamed, 200)
    check(await operator.patch(path, json=body, headers=headers), 412, "tag_changed")
    edited = await alice.put(
        f"/api/words/{original['id']}",
        json={"headword": "cat", "translations": ["кот"], "note": "recent edit"},
    )
    check(edited, 200)
    check(
        await operator.patch(path, json={**body, "expected_name": "New"}, headers=headers),
        412,
        "word_changed",
    )
    assert (await operator.get(word_path)).json()["tags"] == original["tags"]
    assert (await bob.get(f"/api/words/{foreign['id']}")).json() == foreign
    assert await audit(app.state.db) == []


async def test_membership_mutates_only_one_link_and_keeps_learning_state(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    original = await add_word(alice, "cat", "кот", "кошка", tags=["pets"], note="a note")
    word_id = original["id"]
    tag = (await add_word(alice, "dog", "пёс", tags=["canine"]))["tags"][0]
    word_path = f"{target}/words/{word_id}"
    path = f"{word_path}/tags/{tag['id']}"
    personal = f"/api/words/{word_id}"
    check(await alice.patch(f"{personal}/training", json={"is_excluded": True}), 200)
    check(await alice.patch(f"{personal}/learned", json={"is_learned": True}), 200)
    await set_progress(app, word_id, 42)
    await set_progress_state(app, word_id, stage=1, review_count=1, progress_version=7)
    before = (await operator.get(word_path)).json()
    schedule = progress_tuple(await get_progress(app, word_id))
    body = {"expected_name": tag["name"], "linked": True}
    results = await asyncio.gather(
        *(
            operator.patch(path, json=body, headers={"If-Match": before["edit_token"]})
            for _ in range(2)
        )
    )
    added, stale = sorted(results, key=lambda response: response.status_code)
    check(added, 200)
    check(stale, 412, "word_changed")
    with_link = added.json()
    assert with_link == {
        **before,
        "tags": [tag, *original["tags"]],
        "edit_revision": 2,
        "edit_token": f'"{word_id}:2"',
        "updated_at": with_link["updated_at"],
    }
    headers = {"If-Match": with_link["edit_token"]}
    noop = await operator.patch(path, json=body, headers=headers)
    check(noop, 200)
    assert noop.json() == with_link
    removed = await operator.patch(path, json={**body, "linked": False}, headers=headers)
    check(removed, 200)
    without_link = removed.json()
    assert without_link == {
        **before,
        "edit_revision": 3,
        "edit_token": f'"{word_id}:3"',
        "updated_at": without_link["updated_at"],
    }
    assert (await operator.get(word_path)).json() == without_link
    assert progress_tuple(await get_progress(app, word_id)) == schedule
    async with app.state.db.sessions() as db:
        word = await db.get(Word, word_id)
        assert word is not None
        assert (word.content_version, word.training_version) == (1, 2)
    event = (await account(operator), await account(alice), word_id, "update")
    assert await audit(app.state.db) == [event, event]


async def test_membership_cannot_exceed_existing_word_tag_limit(
    app: FastAPI, operator: Client, alice: Client
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", tags=[f"tag-{i}" for i in range(20)])
    tag = (await add_word(alice, "dog", "пёс", tags=["extra"]))["tags"][0]
    word_path = f"{target}/words/{word['id']}"
    before = (await operator.get(word_path)).json()
    response = await operator.patch(
        f"{word_path}/tags/{tag['id']}",
        json={"expected_name": tag["name"], "linked": True},
        headers={"If-Match": before["edit_token"]},
    )
    check(response, 409, "word_tag_limit")
    assert (await operator.get(word_path)).json() == before
    assert await audit(app.state.db) == []


@pytest.mark.parametrize("action", ["membership", "score"])
async def test_admin_word_mutation_rolls_back_if_audit_fails(
    app: FastAPI, operator: Client, alice: Client, action: str
) -> None:
    target = await selected(alice)
    word = await add_word(alice, "cat", "кот", tags=["pets"])
    tag = word["tags"][0]
    path = f"{target}/words/{word['id']}"
    before = (await operator.get(path)).json()
    score = (await operator.get(f"{path}/progress")).json()
    async with app.state.db.sessions() as db:
        await db.execute(
            text(
                "CREATE TRIGGER reject_audit BEFORE INSERT ON admin_word_audit "
                "BEGIN SELECT RAISE(ABORT, 'audit failure'); END"
            )
        )
        await db.commit()
    if action == "membership":
        result = await operator.patch(
            f"{path}/tags/{tag['id']}",
            json={"expected_name": tag["name"], "linked": False},
            headers={"If-Match": before["edit_token"]},
        )
    else:
        result = await operator.patch(
            f"{path}/progress", json={"progress": 41, "reset_token": score["reset_token"]}
        )
    check(result, 500, "admin_word_database_error")
    assert (await operator.get(path)).json() == before
    assert (await operator.get(f"{path}/progress")).json() == score
    assert await audit(app.state.db) == []
