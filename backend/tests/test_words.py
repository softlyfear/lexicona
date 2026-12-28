import asyncio
from datetime import datetime

import pytest
from fastapi import FastAPI, Request
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words as word_application
from lexicona.application.tags import TagOut, tags_for_words
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import AuthSession, Word, WordProgress, WordTranslation
from lexicona.interfaces.http import deps
from lexicona.interfaces.http.deps import Auth, Db, current_auth
from tests.conftest import Client, add_word


async def set_progress(app: FastAPI, word_id: str, value: int) -> None:
    database: Database = app.state.db
    async with database.sessions() as db:
        await db.execute(update(Word).where(Word.id == word_id).values(progress=value))
        await db.commit()


async def test_create_and_list(alice: Client) -> None:
    word = await add_word(alice, "  cat ", "кот", "кошка", transcription="kæt", note="")
    assert word["headword"] == "cat"
    assert word["translations"] == ["кот", "кошка"]
    assert word["transcription"] == "kæt"
    assert word["transcription_dialect"] is None
    assert word["note"] is None
    assert word["progress"] == 0
    listed = (await alice.get("/api/words")).json()
    assert [w["id"] for w in listed] == [word["id"]]


async def test_word_list_can_bind_to_the_expected_session(alice: Client, bob: Client) -> None:
    word = await add_word(bob, "cat", "кот")
    # A stale tab sends Alice's token after another tab has switched the cookie to Bob.
    mismatch = await bob.get("/api/words", headers={"X-CSRF-Token": alice.csrf})
    assert mismatch.status_code == 403
    assert mismatch.json() == {"detail": "csrf_failed"}
    matching = await bob.get("/api/words")
    assert [row["id"] for row in matching.json()] == [word["id"]]
    del bob.headers["X-CSRF-Token"]
    unbound = await bob.get("/api/words")
    assert [row["id"] for row in unbound.json()] == [word["id"]]


@pytest.mark.parametrize("detail", [False, True])
async def test_word_revision_and_tags_share_a_snapshot(
    alice: Client, monkeypatch: pytest.MonkeyPatch, detail: bool
) -> None:
    word = await add_word(alice, "cat", "кот", tags=["Before"])
    url = f"/api/words/{word['id']}"
    started = asyncio.Event()
    release = asyncio.Event()
    delayed = False

    async def pause_projection(
        db: AsyncSession, owner_id: str, word_ids: list[str]
    ) -> dict[str, list[TagOut]]:
        nonlocal delayed
        if not delayed:
            delayed = True
            started.set()
            await asyncio.wait_for(release.wait(), 3)
        return await tags_for_words(db, owner_id, word_ids)

    monkeypatch.setattr(word_application, "tags_for_words", pause_projection)
    reading = asyncio.create_task(alice.get(url if detail else "/api/words"))
    try:
        await asyncio.wait_for(started.wait(), 3)
        update_result = await alice.put(
            url, json={"headword": "cat", "translations": ["кот"], "tags": ["After"]}
        )
        assert (
            update_result.status_code == 200 and update_result.json()["tags"][0]["name"] == "After"
        )
    finally:
        release.set()
    result = await reading
    assert result.status_code == 200
    snapshot = result.json() if detail else result.json()[0]
    assert snapshot["edit_revision"] == word["edit_revision"]
    assert snapshot["tags"] == word["tags"]


async def test_unpaired_surrogate_in_word_tag_is_invalid(alice: Client) -> None:
    response = await alice.post(
        "/api/words",
        content=b'{"headword":"cat","translations":["chat"],"tags":["\\ud800"]}',
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 422
    assert (await alice.get("/api/words")).json() == []


async def test_literal_search_includes_text_after_nul(alice: Client) -> None:
    match = await add_word(alice, "one\0two", "один\0два")
    await add_word(alice, "one\0three", "один\0три")
    for query in ("two", "one\0two", "два", "один\0два"):
        response = await alice.get("/api/words", params={"q": query})
        assert [row["id"] for row in response.json()] == [match["id"]]


async def test_validation(alice: Client) -> None:
    for payload in [
        {"headword": "", "translations": ["x"]},
        {"headword": "cat", "translations": []},
        {"headword": "cat", "translations": ["кот", " Кот "]},
        {"headword": "cat", "translations": ["x"] * 11},
        {"headword": "x" * 201, "translations": ["x"]},
        {"headword": "cat", "translations": ["кот"], "note": "x" * 4001},
        {"headword": ".", "translations": ["кот"]},
        {"headword": " . ", "translations": ["кот"]},
        {"headword": "cat", "translations": ["."]},
        {"headword": "cat", "translations": [" . "]},
        {"headword": "cat", "translations": ["кот", "кот."]},
        {"headword": "cat", "translations": ["кот дома", "кот  дома"]},
        {"headword": "cat", "translations": ["Don’t", "don't"]},
    ]:
        assert (await alice.post("/api/words", json=payload)).status_code == 422, payload
    ellipsis = await alice.post(
        "/api/words", json={"headword": "...", "translations": ["многоточие"]}
    )
    assert ellipsis.status_code == 201


async def test_search_by_headword_or_translation(alice: Client) -> None:
    await add_word(alice, "cat", "кот")
    await add_word(alice, "dog", "собака")
    await add_word(alice, "100%_sure", "уверен")

    async def search(q: str) -> list[str]:
        return [w["headword"] for w in (await alice.get("/api/words", params={"q": q})).json()]

    assert await search("CA") == ["cat"]
    assert await search("соб") == ["dog"]
    assert await search("%") == ["100%_sure"]
    assert await search("_") == ["100%_sure"]


async def test_cosmetic_edit_keeps_progress(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    await set_progress(app, word["id"], 40)
    response = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "Cat", "translations": ["Кот"], "note": "pet"},
    )
    assert response.json()["progress"] == 40
    assert response.json()["note"] == "pet"


@pytest.mark.parametrize(
    "change", [{"translations": ["кошка"]}, {"tags": ["new tag"]}, {"note": "new note"}]
)
async def test_personal_edit_rejects_stale_content_or_tags(
    alice: Client, bob: Client, change: dict[str, object]
) -> None:
    word = await add_word(alice, "cat", "кот", tags=["original"])
    path = f"/api/words/{word['id']}"
    assert (await alice.get(path)).json()["edit_revision"] == word["edit_revision"]
    assert (await alice.get("/api/words")).json()[0]["edit_revision"] == word["edit_revision"]
    original = {"headword": "cat", "translations": ["кот"], "tags": ["original"]}
    headers = {"If-Match": f'"{word["id"]}:{word["edit_revision"]}"'}
    foreign = await bob.put(path, headers=headers, json=original)
    assert foreign.status_code == 404 and foreign.json() == {"detail": "word_not_found"}
    first = await alice.put(path, headers=headers, json={**original, **change})
    assert first.status_code == 200 and first.json()["edit_revision"] > word["edit_revision"]
    stale = await alice.put(path, headers=headers, json={**original, "note": "stale note"})
    assert stale.status_code == 412 and stale.json() == {"detail": "word_changed"}
    assert stale.headers["cache-control"] == "no-store"
    assert (await alice.get(path)).json() == first.json()


async def test_word_edit_precondition_accepts_progress_only_updates_and_rejects_wrong_tokens(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, "cat", "кот", tags=["original"])
    await set_progress(app, word["id"], 51)
    path = f"/api/words/{word['id']}"
    payload = {"headword": "cat", "translations": ["кот"], "tags": ["original"]}
    token = f'"{word["id"]}:{word["edit_revision"]}"'
    for if_match in ("", "*", f"W/{token}", f"{token}, {token}", '"other:1"'):
        invalid = await alice.put(path, headers={"If-Match": if_match}, json=payload)
        assert invalid.status_code == 412
    duplicate = await alice.put(path, headers=[("If-Match", token)] * 2, json=payload)
    assert duplicate.status_code == 412
    saved = await alice.put(path, headers={"If-Match": token}, json=payload)
    assert saved.status_code == 200
    assert saved.json()["progress"] == 51 and saved.json()["tags"] == word["tags"]
    assert saved.json()["edit_revision"] > word["edit_revision"]
    async with app.state.db.sessions() as db:
        row = await db.get(Word, word["id"])
        assert row is not None and row.content_version == 1


@pytest.mark.parametrize("operation", ["create", "delete", "learned", "training", "reviewed"])
async def test_word_write_rechecks_session_after_logout(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    word = await add_word(alice, "cat", "кот")
    path = f"/api/words/{word['id']}"

    async def logout_after_initial_check(request: Request, db: Db) -> Auth:
        auth = await current_auth(request, db)
        async with app.state.db.sessions() as other:
            await other.execute(delete(AuthSession).where(AuthSession.id == auth.session.id))
            await other.commit()
        return auth

    monkeypatch.setitem(app.dependency_overrides, current_auth, logout_after_initial_check)
    if operation == "create":
        response = await alice.post("/api/words", json={"headword": "dog", "translations": ["пёс"]})
    elif operation == "delete":
        response = await alice.delete(path)
    else:
        field = "is_excluded" if operation == "training" else f"is_{operation}"
        response = await alice.patch(f"{path}/{operation}", json={field: True})
    assert response.status_code == 401
    async with app.state.db.sessions() as db:
        saved = (await db.scalars(select(Word))).one()
        assert saved.id == word["id"]
        assert not (saved.is_learned or saved.is_excluded or saved.is_reviewed)


async def test_personal_edit_rechecks_live_session_under_lock(
    app: FastAPI, alice: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    word = await add_word(alice, "cat", "кот")
    owner_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    original_lock = deps.lock_write

    async def lock_after_logout(db: AsyncSession) -> None:
        async with app.state.db.sessions() as other:
            await other.execute(delete(AuthSession).where(AuthSession.user_id == owner_id))
            await other.commit()
        await original_lock(db)

    monkeypatch.setattr(deps, "lock_write", lock_after_logout)
    result = await alice.put(
        f"/api/words/{word['id']}",
        headers={"If-Match": f'"{word["id"]}:{word["edit_revision"]}"'},
        json={"headword": "cat", "translations": ["кошка"]},
    )
    assert result.status_code == 401
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.edit_revision == word["edit_revision"]
        assert saved.translations[0].text == "кот"


@pytest.mark.parametrize("dialect", ["US", "UK"])
async def test_saved_transcription_dialect_keeps_progress_and_is_private(
    app: FastAPI, alice: Client, bob: Client, dialect: str
) -> None:
    word = await add_word(alice, "cat", "кот", transcription="/kæt/", transcription_dialect=dialect)
    assert word["transcription_dialect"] == dialect
    await set_progress(app, word["id"], 40)
    path = f"/api/words/{word['id']}"
    assert (await alice.get("/api/words")).json()[0]["transcription_dialect"] == dialect
    assert (await bob.get(path)).status_code == 404

    payload = {"headword": "Cat", "translations": ["кот"], "transcription": " /kæt/ "}
    legacy = await alice.put(path, json=payload)
    assert legacy.status_code == 200
    assert legacy.json()["transcription_dialect"] == dialect

    edited = await alice.put(path, json={**payload, "transcription": "/kætʰ/"})
    assert edited.status_code == 200
    assert edited.json()["transcription_dialect"] is None
    assert edited.json()["progress"] == 40

    marked = await alice.put(path, json={**payload, "transcription_dialect": dialect})
    assert marked.status_code == 200
    assert marked.json()["transcription_dialect"] == dialect
    cleared = await alice.put(path, json={**payload, "transcription_dialect": None})
    assert cleared.status_code == 200
    assert cleared.json()["transcription_dialect"] is None
    database: Database = app.state.db
    async with database.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None
        assert (saved.progress, saved.content_version, saved.training_version) == (40, 1, 1)


async def test_legacy_headword_change_clears_transcription_dialect(alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", transcription="/kæt/", transcription_dialect="US")
    edited = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "catkin", "translations": ["кот"], "transcription": "/kæt/"},
    )
    assert edited.status_code == 200
    assert edited.json()["transcription_dialect"] is None


async def test_verb_forms_edits_preserve_learning_and_version_substantive_changes(
    app: FastAPI, alice: Client, bob: Client
) -> None:
    forms = {"past_simple": [" got "], "past_participle": ["got", "gotten"]}
    word = await add_word(alice, "get", "получать", verb_forms=forms)
    forms["past_simple"] = ["got"]
    assert word["verb_forms"] == forms
    path = f"/api/words/{word['id']}"
    assert (await alice.get("/api/words")).json()[0]["verb_forms"] == forms
    assert (await bob.get(path)).status_code == 404
    assert (await bob.get("/api/words")).json() == []
    legacy = {"headword": " Get. ", "translations": ["получать"]}
    assert (await bob.put(path, json={**legacy, "verb_forms": None})).status_code == 404
    await set_progress(app, word["id"], 40)
    async with app.state.db.sessions() as db:
        await db.execute(
            update(WordProgress)
            .where(WordProgress.word_id == word["id"])
            .values(stage=3, has_review=True, success_streak=3, review_count=4)
        )
        await db.commit()
    kept = await alice.put(path, json=legacy)
    assert kept.status_code == 200
    assert (kept.json()["verb_forms"], kept.json()["progress"]) == (forms, 40)

    cosmetic = {"past_simple": ["Got."], "past_participle": ["GOTTEN", "got"]}
    kept = await alice.put(path, json={**legacy, "verb_forms": cosmetic})
    assert kept.status_code == 200
    assert (kept.json()["verb_forms"], kept.json()["progress"]) == (cosmetic, 40)
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.content_version == 1

    changed = {**forms, "past_participle": ["gotten"]}
    response = await alice.put(path, json={**legacy, "verb_forms": changed})
    assert response.status_code == 200
    assert (response.json()["verb_forms"], response.json()["progress"]) == (changed, 40)
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and (saved.content_version, saved.training_version) == (2, 1)
        schedule = await db.get(WordProgress, {"owner_id": saved.owner_id, "word_id": saved.id})
        assert schedule is not None and schedule.progress_version == 1
        assert (
            schedule.stage,
            schedule.has_review,
            schedule.success_streak,
            schedule.review_count,
        ) == (3, True, 3, 4)
    cleared = await alice.put(path, json={**legacy, "verb_forms": None})
    assert cleared.status_code == 200 and cleared.json()["verb_forms"] is None
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.content_version == 3
        assert await db.scalar(select(Word.verb_forms.is_(None)).where(Word.id == saved.id))


async def test_omitted_verb_forms_are_auto_saved_on_create_or_rename(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, " CatchES ", "ловит")
    assert word["headword"] == "CatchES"
    assert word["verb_base"] == "catch"
    assert word["verb_forms"] == {"past_simple": ["caught"], "past_participle": ["caught"]}
    path = f"/api/words/{word['id']}"
    assert (await alice.get(path)).json()["verb_base"] == "catch"
    assert (await alice.get("/api/words")).json()[0]["verb_forms"] == word["verb_forms"]
    await set_progress(app, word["id"], 40)
    cosmetic = await alice.put(path, json={"headword": "catches", "translations": ["ловит"]})
    assert cosmetic.status_code == 200
    assert cosmetic.json()["verb_forms"] == word["verb_forms"]
    assert cosmetic.json()["progress"] == 40

    changed = await alice.put(path, json={"headword": "flies", "translations": ["летает"]})
    assert changed.status_code == 200
    assert changed.json()["verb_forms"] == {"past_simple": ["flew"], "past_participle": ["flown"]}
    assert changed.json()["verb_base"] == "fly"
    assert changed.json()["progress"] == 40
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.content_version == 2
        schedule = await db.get(WordProgress, {"owner_id": saved.owner_id, "word_id": saved.id})
        assert schedule is not None and schedule.progress_version == 1

    unknown = await alice.put(path, json={"headword": "walks", "translations": ["гуляет"]})
    assert unknown.status_code == 200
    assert unknown.json()["verb_forms"] is None and unknown.json()["verb_base"] is None


async def test_verb_forms_explicit_null_opts_out_and_omission_preserves_it(
    app: FastAPI, alice: Client
) -> None:
    word = await add_word(alice, "writes", "пишет", verb_forms=None)
    assert word["verb_forms"] is None and word["verb_base"] is None
    path = f"/api/words/{word['id']}"
    await set_progress(app, word["id"], 40)
    unchanged = await alice.put(path, json={"headword": "Writes.", "translations": ["пишет"]})
    assert unchanged.status_code == 200
    assert unchanged.json()["verb_forms"] is None and unchanged.json()["verb_base"] is None
    assert unchanged.json()["progress"] == 40
    async with app.state.db.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.content_version == 1

    changed = await alice.put(
        path, json={"headword": "runs", "translations": ["бежит"], "verb_forms": None}
    )
    assert changed.status_code == 200
    assert changed.json()["verb_forms"] is None and changed.json()["verb_base"] is None
    assert changed.json()["progress"] == 40

    forms = {"past_simple": ["custom"], "past_participle": ["custom"]}
    changed = await alice.put(
        path, json={"headword": "reruns", "translations": ["повторяет"], "verb_forms": forms}
    )
    assert changed.status_code == 200
    assert changed.json()["verb_forms"] == forms and changed.json()["verb_base"] == "rerun"


async def test_rejects_invalid_verb_forms(alice: Client) -> None:
    head = {"headword": "go", "translations": ["идти"]}
    fields = {"past_simple": ["went"], "past_participle": ["gone"]}
    for forms in (
        {"past_simple": ["went"]},
        {**fields, "past_simple": []},
        {**fields, "past_simple": ["Went.", "went"]},
        {**fields, "past_simple": [" . "]},
        {**fields, "past_simple": [12]},
        {**fields, "past_simple": [str(i) for i in range(11)]},
        {**fields, "past_simple": ["x" * 100]},
        {**fields, "past_simple": ["went\nsomewhere"]},
        {**fields, "past_simple": ["went\r"]},
        {**fields, "past_simple": ["went\u2028somewhere"]},
        {**fields, "other": ["go"]},
    ):
        response = await alice.post("/api/words", json={**head, "verb_forms": forms})
        assert response.status_code == 422, (forms, response.text)
    fields["past_simple"] = [" " + "x" * 99 + " "]
    saved = await alice.post("/api/words", json={**head, "verb_forms": fields})
    assert saved.status_code == 201
    assert saved.json()["verb_forms"]["past_simple"] == ["x" * 99]


@pytest.mark.parametrize(
    "extra",
    [
        {"transcription_dialect": "US"},
        {"transcription_dialect": "US", "transcription": "  "},
        {"transcription_dialect": "UK"},
        {"transcription_dialect": "AU", "transcription": "/kæt/"},
    ],
)
async def test_rejects_invalid_transcription_dialect(alice: Client, extra: dict[str, str]) -> None:
    response = await alice.post(
        "/api/words", json={"headword": "cat", "translations": ["кот"], **extra}
    )
    assert response.status_code == 422


async def test_meaning_edit_preserves_progress(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 40)
    response = await alice.put(
        f"/api/words/{word['id']}", json={"headword": "cat", "translations": ["кошка"]}
    )
    assert response.json()["translations"] == ["кошка"]
    assert response.json()["progress"] == 40


async def test_translations_can_be_reordered_and_extended(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 40)
    response = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "cat", "translations": ["кошка", "кот", "котик"]},
    )
    assert response.status_code == 200
    assert response.json()["translations"] == ["кошка", "кот", "котик"]
    assert response.json()["progress"] == 40


async def test_reordering_the_same_translations_keeps_progress(app: FastAPI, alice: Client) -> None:
    word = await add_word(alice, "cat", "кот", "кошка")
    await set_progress(app, word["id"], 40)
    reordered = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "cat", "translations": ["кошка", "кот"]},
    )
    assert reordered.status_code == 200
    assert reordered.json()["translations"] == ["кошка", "кот"]
    assert reordered.json()["progress"] == 40
    cosmetic = await alice.put(
        f"/api/words/{word['id']}",
        json={"headword": "cat", "translations": ["Кот.", "КОШКА"]},
    )
    assert cosmetic.status_code == 200
    assert cosmetic.json()["translations"] == ["Кот.", "КОШКА"]
    assert cosmetic.json()["progress"] == 40
    database: Database = app.state.db
    async with database.sessions() as db:
        saved = await db.get(Word, word["id"])
        assert saved is not None and saved.content_version == 1


async def test_delete(alice: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    assert (await alice.delete(f"/api/words/{word['id']}")).status_code == 204
    assert (await alice.get(f"/api/words/{word['id']}")).status_code == 404


async def test_duplicate_headword_is_rejected(alice: Client, bob: Client) -> None:
    await add_word(alice, "until", "до тех пор")
    for headword in ("until", "Until", " until ", "until."):
        response = await alice.post(
            "/api/words", json={"headword": headword, "translations": ["другой перевод"]}
        )
        assert response.status_code == 409, headword
        assert response.json()["detail"] == "word_exists"
    await add_word(alice, "ёж", "животное")
    yo = await alice.post("/api/words", json={"headword": "еж", "translations": ["зверь"]})
    assert yo.status_code == 409
    await add_word(alice, "don’t", "не")
    apostrophe = await alice.post("/api/words", json={"headword": "don't", "translations": ["нет"]})
    assert apostrophe.status_code == 409
    created = await bob.post(
        "/api/words", json={"headword": "until", "translations": ["до тех пор"]}
    )
    assert created.status_code == 201
    excluded = await add_word(alice, "sleigh", "сани")
    assert (
        await alice.patch(f"/api/words/{excluded['id']}/training", json={"is_excluded": True})
    ).status_code == 200
    learned = await add_word(alice, "validate", "проверять")
    assert (
        await alice.patch(f"/api/words/{learned['id']}/learned", json={"is_learned": True})
    ).status_code == 200
    for headword in ("Sleigh", "Validate"):
        again = await alice.post("/api/words", json={"headword": headword, "translations": ["ещё"]})
        assert again.status_code == 409
    visible = [word["headword"] for word in (await alice.get("/api/words?training=all")).json()]
    assert visible.count("until") == 1
    assert "еж" not in visible
    assert "ёж" in visible


async def test_duplicate_phrase_is_rejected_like_a_word(alice: Client) -> None:
    await add_word(alice, "fake it till you make it", "притворяйся, пока это не станет правдой")
    for headword in (
        "fake it till you make it",
        "Fake It Till You Make It",
        "  fake   it till you make it ",
        "fake it till you make it.",
        "FAKE IT TILL YOU MAKE IT.",
    ):
        response = await alice.post(
            "/api/words", json={"headword": headword, "translations": ["другой перевод"]}
        )
        assert response.status_code == 409, headword
        assert response.json()["detail"] == "word_exists"
    shorter = await add_word(alice, "fake", "подделка")
    assert shorter["headword"] == "fake"
    contained = await add_word(alice, "make it", "добьёмся")
    assert contained["headword"] == "make it"
    await add_word(alice, "don’t look back", "не оглядывайся")
    apostrophe = await alice.post(
        "/api/words", json={"headword": "don't look back", "translations": ["не смотри назад"]}
    )
    assert apostrophe.status_code == 409
    learned = await add_word(alice, "cut to the chase", "перейти к делу")
    assert (
        await alice.patch(f"/api/words/{learned['id']}/learned", json={"is_learned": True})
    ).status_code == 200
    again = await alice.post(
        "/api/words", json={"headword": "Cut to the chase.", "translations": ["к сути"]}
    )
    assert again.status_code == 409
    renamed = await alice.put(
        f"/api/words/{shorter['id']}",
        json={"headword": "fake it till you make it", "translations": ["подделка"]},
    )
    assert renamed.status_code == 409
    kept = (await alice.get(f"/api/words/{shorter['id']}")).json()
    assert kept["headword"] == "fake"
    assert kept["translations"] == ["подделка"]
    saved = [word["headword"] for word in (await alice.get("/api/words?training=all")).json()]
    assert saved.count("fake it till you make it") == 1
    assert saved.count("fake") == 1
    assert saved.count("cut to the chase") == 1


async def test_rename_onto_existing_headword_is_rejected(app: FastAPI, alice: Client) -> None:
    original = await add_word(alice, "until", "до")
    other = await add_word(alice, "till", "пока")
    await set_progress(app, other["id"], 15)
    response = await alice.put(
        f"/api/words/{other['id']}",
        json={"headword": "Until.", "translations": ["до тех пор"]},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == "word_exists"
    kept = (await alice.get(f"/api/words/{other['id']}")).json()
    assert kept["headword"] == "till"
    assert kept["translations"] == ["пока"]
    assert kept["progress"] == 15
    same = await alice.put(
        f"/api/words/{original['id']}",
        json={"headword": "UNTIL", "translations": ["до тех пор, пока не"]},
    )
    assert same.status_code == 200
    assert same.json()["headword"] == "UNTIL"
    assert same.json()["progress"] == 0


async def test_reset_progress_to_50_restarts_schedule_and_is_owner_scoped(
    app: FastAPI, alice: Client, bob: Client
) -> None:
    word = await add_word(alice, "cat", "кот", note="keep")
    await set_progress(app, word["id"], 87)
    database: Database = app.state.db
    async with database.sessions() as db:
        await db.execute(
            update(WordProgress)
            .where(WordProgress.word_id == word["id"])
            .values(
                stage=4,
                has_review=True,
                due_at=datetime(2026, 1, 2, 3, 4, 5),
                last_review_at=datetime(2026, 1, 1, 3, 4, 5),
                success_streak=3,
                review_count=5,
                lapse_count=2,
            )
        )
        await db.commit()
        before_word = await db.get(Word, word["id"])
        assert before_word is not None
        before_schedule = await db.get(
            WordProgress, {"owner_id": before_word.owner_id, "word_id": word["id"]}
        )
        assert before_schedule is not None
        content_version = before_word.content_version
        training_version = before_word.training_version
        schedule_version = before_schedule.progress_version

    url = f"/api/words/{word['id']}/reset-progress"
    assert (
        await alice.post(url, json={"progress": 50}, headers={"X-CSRF-Token": "bad"})
    ).status_code == 403
    for invalid in (-1, 101, "50", True):
        response = await alice.post(url, json={"progress": invalid})
        assert response.status_code == 422, invalid
    assert (await bob.post(url, json={"progress": 50})).status_code == 404
    kept = (await alice.get(f"/api/words/{word['id']}")).json()
    assert kept["progress"] == 87

    response = await alice.post(url, json={"progress": 50})
    assert response.status_code == 200
    saved = response.json()
    assert saved["progress"] == 50
    assert saved["note"] == "keep"
    async with database.sessions() as db:
        saved_word = await db.get(Word, word["id"])
        assert saved_word is not None
        saved_schedule = await db.get(
            WordProgress, {"owner_id": saved_word.owner_id, "word_id": word["id"]}
        )
        assert saved_schedule is not None
        assert saved_word.progress == 50
        assert saved_word.content_version == content_version
        assert saved_word.training_version == training_version + 1
        assert saved_word.manual_score_revision == 1
        assert saved_schedule.progress_version == schedule_version + 1
        assert (
            saved_schedule.stage,
            saved_schedule.has_review,
            saved_schedule.due_at,
            saved_schedule.last_review_at,
            saved_schedule.success_streak,
            saved_schedule.review_count,
            saved_schedule.lapse_count,
        ) == (0, False, None, None, 0, 0, 0)


async def test_existing_duplicate_stays_editable(app: FastAPI, alice: Client) -> None:
    await add_word(alice, "until", "до")
    owner_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    database: Database = app.state.db
    async with database.sessions() as db:
        extra = Word(owner_id=owner_id, headword="until", normalized_headword="until")
        extra.translations.append(WordTranslation(position=0, text="пока", normalized_text="пока"))
        db.add(extra)
        await db.commit()
        extra_id = extra.id
    edited = await alice.put(
        f"/api/words/{extra_id}", json={"headword": "until", "translations": ["пока не"]}
    )
    assert edited.status_code == 200
    assert edited.json()["translations"] == ["пока не"]
    blocked = await alice.post(
        "/api/words", json={"headword": "until", "translations": ["ещё одно"]}
    )
    assert blocked.status_code == 409


async def test_duplicate_create_waits_for_the_open_write(app: FastAPI, alice: Client) -> None:
    owner_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    database: Database = app.state.db
    async with database.sessions() as holder:
        pending = Word(owner_id=owner_id, headword="until", normalized_headword="until")
        pending.translations.append(WordTranslation(position=0, text="до", normalized_text="до"))
        holder.add(pending)
        await holder.flush()
        task = asyncio.create_task(
            alice.post("/api/words", json={"headword": "Until.", "translations": ["пока"]})
        )
        # A reader still proceeds and must not observe the uncommitted row.
        # The create stays blocked on the reserved lock instead of inserting a second copy.
        visible = await asyncio.wait_for(alice.get("/api/words?training=all"), timeout=2)
        assert visible.status_code == 200
        assert [word["headword"] for word in visible.json()].count("until") == 0
        await asyncio.sleep(0.4)
        blocked = not task.done()
        await holder.commit()
    response = await asyncio.wait_for(task, timeout=3)
    assert blocked, response.text
    assert response.status_code == 409
    assert response.json()["detail"] == "word_exists"
    saved = [word["headword"] for word in (await alice.get("/api/words?training=all")).json()]
    assert saved.count("until") == 1


async def test_rename_waits_for_the_open_write(app: FastAPI, alice: Client) -> None:
    original = await add_word(alice, "till", "пока")
    owner_id = (await alice.get("/api/auth/me")).json()["user"]["id"]
    database: Database = app.state.db
    async with database.sessions() as holder:
        pending = Word(owner_id=owner_id, headword="until", normalized_headword="until")
        pending.translations.append(WordTranslation(position=0, text="до", normalized_text="до"))
        holder.add(pending)
        await holder.flush()
        task = asyncio.create_task(
            alice.put(
                f"/api/words/{original['id']}",
                json={"headword": "until", "translations": ["пока"]},
            )
        )
        await asyncio.sleep(0.4)
        blocked = not task.done()
        await holder.commit()
    response = await asyncio.wait_for(task, timeout=3)
    assert blocked, response.text
    assert response.status_code == 409
    assert response.json()["detail"] == "word_exists"
    kept = (await alice.get(f"/api/words/{original['id']}")).json()
    assert kept["headword"] == "till"
    assert kept["translations"] == ["пока"]


async def test_other_users_words_are_invisible(alice: Client, bob: Client) -> None:
    word = await add_word(alice, "cat", "кот")
    url = f"/api/words/{word['id']}"
    assert (await bob.get("/api/words")).json() == []
    assert (await bob.get(url)).status_code == 404
    put = await bob.put(url, json={"headword": "x", "translations": ["y"]})
    assert put.status_code == 404
    assert (await bob.delete(url)).status_code == 404
    assert (await alice.get(url)).json()["headword"] == "cat"


async def test_write_lock_timeout_returns_service_unavailable() -> None:
    from fastapi import HTTPException
    from sqlalchemy.exc import OperationalError

    class LockedSession:
        async def execute(self, _statement: object) -> None:
            raise OperationalError("BEGIN IMMEDIATE", {}, Exception("database is locked"))

        async def rollback(self) -> None:
            return None

    with pytest.raises(HTTPException) as error:
        await deps.lock_write(LockedSession())  # type: ignore[arg-type]
    assert error.value.status_code == 503
    assert error.value.detail == "database_busy"
