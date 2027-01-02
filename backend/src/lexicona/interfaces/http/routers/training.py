from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Header, HTTPException, status
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
)
from sqlalchemy import Select, case, func, or_, select, text, true, update
from sqlalchemy.sql.selectable import Exists

from lexicona.application import training_creation as creation
from lexicona.application import words
from lexicona.application.training_creation import SessionIn
from lexicona.application.training_sessions import (
    SessionSummaryOut,
    find_session,
    finish_active_session,
    item_unavailable,
    summarize_session,
)
from lexicona.application.words import WordIn, WordOut
from lexicona.domain import distractors, progress, srs
from lexicona.domain.normalize import hinted_steps, hinted_text, normalize, normalize_answer
from lexicona.domain.progress import AnswerKind
from lexicona.domain.srs import Grade
from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import (
    AnswerEvent,
    TrainingItem,
    TrainingSession,
    User,
    Word,
    WordProgress,
    new_id,
)
from lexicona.interfaces.http.deps import CurrentAuth, Db, WriteAuth
from lexicona.interfaces.http.preferences import public_preferences
from lexicona.interfaces.http.word_errors import word_errors

router = APIRouter(prefix="/training", tags=["training"])

VerbFormKey = Literal["past_simple", "past_participle"]
_VERB_FORM_KEYS: tuple[VerbFormKey, ...] = ("past_simple", "past_participle")
VerbFormAnswer = Annotated[str, StringConstraints(max_length=99, strict=True)]
TrainingRevision = Annotated[int, Header(alias="X-Training-Revision", ge=0)]


class PreviewOut(BaseModel):
    count: int
    selection_seed: str
    unavailable_reason: (
        Literal["no_matching_words", "no_scheduled_words", "not_enough_words"] | None
    )


class ItemOut(BaseModel):
    id: str
    prompt: str
    options: list[str]
    transcription: str | None = None
    word_id: str | None = None


class VerbFormsItemOut(ItemOut):
    asks_verb_forms: Literal[True] = True


class SessionOut(BaseModel):
    id: str
    mode: str
    direction: str
    purpose: Literal["scheduled", "free"]
    items: list[VerbFormsItemOut | ItemOut]


class AnswerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    option: int = Field(ge=0, strict=True)


class TextAnswerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(max_length=200, strict=True)

    @field_validator("text")
    @classmethod
    def valid_text(cls, value: str) -> str:
        if not normalize(value):
            raise ValueError("answer must not be blank")
        return value


class VerbFormsAnswerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    past_simple: VerbFormAnswer
    past_participle: VerbFormAnswer

    @field_validator("past_simple", "past_participle")
    @classmethod
    def valid_form(cls, value: str) -> str:
        if "\n" in value or "\r" in value or not normalize_answer(value):
            raise ValueError("answer must be a nonblank single line")
        value.encode("utf-8")
        return value


class LetterHintIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(default="", max_length=200, strict=True)


class LetterHintOut(BaseModel):
    text: str
    complete: bool


class GradeAnswerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    grade: Grade


class AnswerOut(BaseModel):
    outcome: Literal["answered"] = "answered"
    correct: bool
    correct_option: int
    chosen_option: int
    delta: int
    progress: int | None


class TextAnswerOut(BaseModel):
    outcome: Literal["answered"] = "answered"
    correct: bool
    submitted_text: str
    expected_answers: list[str]
    delta: int
    progress: int | None


class VerbFormsAnswerOut(TextAnswerOut):
    incorrect_forms: list[VerbFormKey]


class RevealOut(BaseModel):
    outcome: Literal["revealed"] = "revealed"
    expected_answers: list[str]


class GradeAnswerOut(BaseModel):
    outcome: Literal["answered"] = "answered"
    grade: Grade
    expected_answers: list[str]
    delta: int
    progress: int | None


class AssistedOut(BaseModel):
    outcome: Literal["assisted"] = "assisted"
    expected_answers: list[str]
    delta: Literal[0] = 0
    progress: int | None


class ChoiceAssistedOut(AssistedOut):
    correct_option: int


class SkippedOut(BaseModel):
    outcome: Literal["skipped"] = "skipped"
    delta: Literal[0] = 0
    progress: int | None


class SkippedWrittenOut(SkippedOut):
    expected_answers: list[str]


class SkippedAfterAnswerOut(SkippedOut):
    previous_answer: AnswerOut | VerbFormsAnswerOut | TextAnswerOut


class UnavailableOut(BaseModel):
    outcome: Literal["unavailable"] = "unavailable"
    reason: Literal["training_state_changed", "word_deleted"] = "training_state_changed"
    delta: Literal[0] = 0
    progress: int | None


TerminalOut = (
    AnswerOut
    | VerbFormsAnswerOut
    | TextAnswerOut
    | GradeAnswerOut
    | ChoiceAssistedOut
    | AssistedOut
    | SkippedAfterAnswerOut
    | SkippedWrittenOut
    | SkippedOut
    | UnavailableOut
)


def _prompt_transcription(word: Word | None, mode: str, direction: str) -> str | None:
    """IPA of the English prompt. Hidden when the English word is the answer."""
    if word is None or mode == "cloze" or direction == "ru_en":
        return None
    text = (word.transcription or "").strip()
    return text or None


@router.post("/sessions/preview")
async def preview_session(body: SessionIn, auth: CurrentAuth, db: Db) -> PreviewOut:
    with word_errors():
        count, seed, reason = await creation.preview(body, auth.user.id, db)
    return PreviewOut(count=count, selection_seed=seed, unavailable_reason=reason)


@router.post("/sessions", status_code=status.HTTP_201_CREATED)
async def create_session(body: SessionIn, auth: WriteAuth, db: Db) -> SessionOut:
    with word_errors():
        session, targets, reason = await creation.prepare_session(body, auth.user, db)
    if session is None:
        raise HTTPException(status.HTTP_409_CONFLICT, reason)
    shown_transcription = {
        word.id: _prompt_transcription(word, body.mode, body.direction) for word in targets
    }
    await db.commit()
    items: list[VerbFormsItemOut | ItemOut] = []
    for item in session.items:
        public = ItemOut(
            id=item.id,
            prompt=item.prompt,
            options=item.options,
            transcription=shown_transcription.get(item.word_id) if item.word_id else None,
            word_id=item.word_id,
        )
        if item.expected_verb_forms is not None:
            public = VerbFormsItemOut(**public.model_dump())
        items.append(public)
    return SessionOut(
        id=session.id,
        mode=session.mode,
        direction=session.direction,
        purpose=body.purpose,
        items=items,
    )


async def _session_words(session: TrainingSession, auth: CurrentAuth, db: Db) -> dict[str, Word]:
    return {
        word.id: word
        for word in await db.scalars(
            select(Word).where(
                Word.owner_id == auth.user.id,
                Word.id.in_([item.word_id for item in session.items if item.word_id]),
            )
        )
    }


def _item_snapshot(
    session: TrainingSession, item: TrainingItem, word: Word | None
) -> dict[str, Any]:
    result: dict[str, Any] | None = None
    if word is None and item.outcome is not None and item.outcome != "unavailable":
        state = "done"
        result = _answer_out(item, None).model_dump()
    elif word is None:
        state = "done"
        result = UnavailableOut(reason="word_deleted", progress=None).model_dump()
    elif item.outcome is not None:
        state = "done"
        result = _answer_out(item, word.progress).model_dump()
    elif item_unavailable(session, item, word):
        state = "done"
        result = UnavailableOut(progress=word.progress).model_dump()
    elif item.answered_at is not None:
        state = "retryable"
        result = {
            "outcome": "retryable",
            "correct": False,
            "delta": item.delta if item.delta is not None else 0,
            "progress": word.progress,
        }
        if item.chosen_option is not None:
            result["chosen_option"] = item.chosen_option
        if item.submitted_text is not None:
            result["submitted_text"] = item.submitted_text
            if item.expected_verb_forms is not None:
                result["incorrect_forms"] = _incorrect_forms(
                    item.expected_verb_forms, item.submitted_text
                )
    elif item.revealed_at is not None:
        state = "revealed"
        result = RevealOut(expected_answers=item.expected_answers or []).model_dump()
    else:
        state = "open"
    return {
        "id": item.id,
        "word_id": item.word_id,
        "prompt": item.prompt,
        "options": item.options,
        "transcription": _prompt_transcription(word, session.mode, session.direction),
        **({"asks_verb_forms": True} if item.expected_verb_forms is not None else {}),
        **({"snapshot_revision": item.snapshot_revision} if item.snapshot_revision else {}),
        "state": state,
        "result": result,
    }


async def _session_snapshot(session: TrainingSession, auth: CurrentAuth, db: Db) -> dict[str, Any]:
    items = session.items
    if session.mode == "matching":
        offset = 0
        while offset < len(items):
            options = items[offset].options
            if not isinstance(options, list) or not all(isinstance(o, str) for o in options):
                raise HTTPException(409, "invalid_matching_snapshot")
            size = len(options)
            batch = items[offset : offset + size]
            if (
                not 1 <= size <= 8
                or len(batch) != size
                or len(set(options)) != size
                or len({item.correct_option for item in batch}) != size
                or any(
                    item.position != offset + index
                    or item.options != options
                    or item.correct_option is None
                    or not 0 <= item.correct_option < size
                    for index, item in enumerate(batch)
                )
            ):
                raise HTTPException(409, "invalid_matching_snapshot")
            offset += size
    session_words = await _session_words(session, auth, db)
    return {
        "id": session.id,
        "mode": session.mode,
        "direction": session.direction,
        "purpose": session.purpose,
        "status": session.status,
        "created_at": session.created_at,
        "finished_at": session.finished_at,
        "requested_size": int(session.requested_size)
        if session.requested_size and session.requested_size != "all"
        else session.requested_size,
        "items": [
            _item_snapshot(session, item, session_words.get(item.word_id) if item.word_id else None)
            for item in items
        ],
    }


@router.get("/sessions/latest")
async def latest_session(auth: CurrentAuth, db: Db) -> dict[str, Any] | None:
    # Keep the session, its select-in items, and the words on one SQLite snapshot.
    await db.execute(text("BEGIN DEFERRED"))
    session = await db.scalar(
        select(TrainingSession)
        .where(TrainingSession.owner_id == auth.user.id, TrainingSession.is_offline.is_(False))
        .order_by(TrainingSession.created_at.desc(), TrainingSession.id.desc())
        .limit(1)
    )
    if session is None:
        return None
    try:
        return await _session_snapshot(session, auth, db)
    except HTTPException as error:
        if error.detail != "invalid_matching_snapshot":
            raise
        return {
            "id": session.id,
            "mode": session.mode,
            "direction": session.direction,
            "purpose": session.purpose,
            "status": session.status,
            "created_at": session.created_at,
            "finished_at": session.finished_at,
            "requested_size": int(session.requested_size)
            if session.requested_size and session.requested_size != "all"
            else session.requested_size,
            "resume_error": "invalid_matching_snapshot",
            "items": [],
        }


@router.get("/sessions/{session_id}")
async def get_session(session_id: str, auth: CurrentAuth, db: Db) -> dict[str, Any]:
    await db.execute(text("BEGIN DEFERRED"))
    session = await db.scalar(
        select(TrainingSession).where(
            TrainingSession.id == session_id, TrainingSession.owner_id == auth.user.id
        )
    )
    if session is None:
        raise HTTPException(404, "session_not_found")
    return await _session_snapshot(session, auth, db)


@router.post("/sessions/{session_id}/finish")
async def finish_session(session_id: str, auth: CurrentAuth, db: Db) -> dict[str, Any]:
    await finish_active_session(db, auth.user.id, session_id)
    await db.commit()
    session = await find_session(db, auth.user.id, session_id)
    if session is None:
        raise HTTPException(404, "session_not_found")
    return {"id": session.id, "status": session.status, "finished_at": session.finished_at}


@router.get("/sessions/{session_id}/summary")
async def session_summary(session_id: str, auth: CurrentAuth, db: Db) -> SessionSummaryOut:
    session = await find_session(db, auth.user.id, session_id)
    if session is None:
        raise HTTPException(404, "session_not_found")
    return await summarize_session(db, session)


def _display_answers(item: TrainingItem) -> list[str]:
    if item.expected_verb_forms is not None:
        return [" / ".join(item.expected_verb_forms[key]) for key in _VERB_FORM_KEYS]
    assert item.expected_answers is not None
    return item.expected_answers


def _incorrect_forms(forms: dict[str, list[str]], submitted: str) -> list[VerbFormKey]:
    return [
        key
        for key, value in zip(_VERB_FORM_KEYS, submitted.split("\n", 1), strict=True)
        if normalize_answer(value) not in {normalize_answer(answer) for answer in forms[key]}
    ]


def _answer_out(item: TrainingItem, word_progress: int | None) -> TerminalOut:
    if item.outcome == "unavailable":
        if word_progress is None:
            return UnavailableOut(reason="word_deleted", progress=None)
        return UnavailableOut(progress=word_progress)
    if item.outcome == "skipped":
        if (
            not item.session.is_offline
            and item.is_correct is False
            and (
                (item.session.mode == "choice" and item.chosen_option is not None)
                or (item.session.mode in ("input", "cloze") and item.submitted_text is not None)
            )
        ):
            return SkippedAfterAnswerOut(
                previous_answer=_submitted_answer_out(item, word_progress), progress=word_progress
            )
        if (
            item.session.mode in ("input", "cloze")
            and (item.expected_answers is not None or item.expected_verb_forms is not None)
            and item.is_correct is None
        ):
            return SkippedWrittenOut(
                progress=word_progress, expected_answers=_display_answers(item)
            )
        return SkippedOut(progress=word_progress)
    if item.outcome == "assisted":
        if item.session.mode in ("choice", "matching"):
            assert item.correct_option is not None
            return ChoiceAssistedOut(
                expected_answers=[item.options[item.correct_option]],
                correct_option=item.correct_option,
                progress=word_progress,
            )
        return AssistedOut(expected_answers=_display_answers(item), progress=word_progress)
    assert item.outcome in (None, "answered") and item.answered_at is not None
    if item.session.mode == "cards":
        assert item.grade is not None
        assert item.expected_answers is not None
        return GradeAnswerOut(
            grade=cast(Grade, item.grade),
            expected_answers=item.expected_answers,
            delta=item.delta if item.delta is not None else 0,
            progress=word_progress,
        )
    return _submitted_answer_out(item, word_progress)


def _submitted_answer_out(
    item: TrainingItem, word_progress: int | None
) -> AnswerOut | VerbFormsAnswerOut | TextAnswerOut:
    delta = item.delta if item.delta is not None else 0
    assert item.is_correct is not None
    if item.session.mode in ("input", "cloze"):
        assert item.submitted_text is not None
        if item.expected_verb_forms is not None:
            return VerbFormsAnswerOut(
                correct=item.is_correct,
                submitted_text=item.submitted_text,
                expected_answers=(
                    _display_answers(item) if item.is_correct or item.outcome == "skipped" else []
                ),
                incorrect_forms=_incorrect_forms(item.expected_verb_forms, item.submitted_text),
                delta=delta,
                progress=word_progress,
            )
        return TextAnswerOut(
            correct=item.is_correct,
            submitted_text=item.submitted_text,
            expected_answers=_display_answers(item),
            delta=delta,
            progress=word_progress,
        )
    assert item.correct_option is not None
    assert item.chosen_option is not None
    return AnswerOut(
        correct=item.is_correct,
        correct_option=item.correct_option,
        chosen_option=item.chosen_option,
        delta=delta,
        progress=word_progress,
    )


async def _owned_item_and_word(
    item_id: str, auth: CurrentAuth, db: Db
) -> tuple[TrainingItem, Word | None]:
    item = await db.scalar(
        select(TrainingItem)
        .join(TrainingSession)
        .where(TrainingItem.id == item_id, TrainingSession.owner_id == auth.user.id)
    )
    if item is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "item_not_found")
    word = await db.scalar(
        select(Word).where(Word.id == item.word_id, Word.owner_id == auth.user.id)
    )
    return item, word


def _require_item_revision(item: TrainingItem, revision: int) -> None:
    if item.snapshot_revision != revision:
        raise HTTPException(409, "training_item_changed")


def _owned_sessions(auth: CurrentAuth) -> Select[str]:
    return select(TrainingSession.id).where(
        TrainingSession.owner_id == auth.user.id, TrainingSession.status == "active"
    )


def _eligible(
    auth: CurrentAuth, *, include_learned: bool = False, current_content: bool = False
) -> Exists:
    filters = [
        Word.id == TrainingItem.word_id,
        Word.owner_id == auth.user.id,
        Word.is_excluded.is_(False),
        Word.training_version == TrainingItem.word_training_version,
    ]
    if not include_learned:
        filters.append(Word.is_learned.is_(False))
    if current_content:
        filters.append(Word.content_version == TrainingItem.word_content_version)
    return select(Word.id).where(*filters).exists()


async def _updated_item_state(
    item: TrainingItem, auth: CurrentAuth, db: Db, revision: int
) -> tuple[int | None, str | None]:
    # Read the outcome while the write transaction still holds the SQLite lock.
    # The word may already be deleted if deletion won before the item update.
    await db.refresh(item)
    _require_item_revision(item, revision)
    word_progress = await db.scalar(
        select(Word.progress).where(Word.id == item.word_id, Word.owner_id == auth.user.id)
    )
    session_status = await db.scalar(
        select(TrainingSession.status).where(
            TrainingSession.id == item.session_id, TrainingSession.owner_id == auth.user.id
        )
    )
    await db.commit()
    return word_progress, session_status


class ItemWordOut(BaseModel):
    word: WordOut
    item: dict[str, Any]


async def _rebuild_item_snapshot(
    db: Db, auth: CurrentAuth, item: TrainingItem, word: Word
) -> dict[str, Any] | None:
    session = item.session
    same_version = item.word_content_version == word.content_version
    if session.mode == "choice":
        if (
            same_version
            and creation.prompt_text(word, session.direction) == item.prompt
            and item.correct_option is not None
            and 0 <= item.correct_option < len(item.options)
            and creation.answer_side(word, session.direction)[0]
            == item.options[item.correct_option]
        ):
            return None
        pool_filters = [Word.owner_id == auth.user.id, Word.is_excluded.is_(False)]
        if not session.include_learned:
            pool_filters.append(Word.is_learned.is_(False))
        pool = list(await db.scalars(select(Word).where(*pool_filters)))
        built = creation.build_item(
            word, [*pool, *distractors.choice_candidates()], session.direction
        )
        if built is None:
            raise HTTPException(409, "not_enough_words")
        prompt, options, correct_option = built
        expected_answers = expected_verb_forms = None
    else:
        rebuilt = creation.input_item(
            word,
            session.direction,
            item.position,
            item.word_progress_version,
            verb_forms=item.expected_verb_forms is not None,
        )
        prompt, options, correct_option = rebuilt.prompt, rebuilt.options, None
        expected_answers, expected_verb_forms = (
            rebuilt.expected_answers,
            rebuilt.expected_verb_forms,
        )
        if (
            same_version
            and prompt == item.prompt
            and options == item.options
            and expected_answers == item.expected_answers
            and expected_verb_forms == item.expected_verb_forms
        ):
            return None

    letter_hints = item.letter_hints
    if letter_hints and {
        normalize_answer(answer) for answer in item.expected_answers or []
    }.isdisjoint(normalize_answer(answer) for answer in expected_answers or []):
        letter_hints = 0
    return {
        "prompt": prompt,
        "options": options,
        "correct_option": correct_option,
        "expected_answers": expected_answers,
        "expected_verb_forms": expected_verb_forms,
        "chosen_option": None,
        "submitted_text": None,
        "letter_hints": letter_hints,
        "word_content_version": word.content_version,
        "snapshot_revision": item.snapshot_revision + 1,
    }


@router.patch("/items/{item_id}/word")
async def refresh_item_word(
    item_id: str,
    body: WordIn,
    auth: WriteAuth,
    db: Db,
    if_match: Annotated[list[str] | None, Header(alias="If-Match")] = None,
    revision: TrainingRevision = 0,
) -> ItemWordOut:
    item, word = await _owned_item_and_word(item_id, auth, db)
    _require_item_revision(item, revision)
    session = item.session
    if session.is_offline or session.mode not in ("choice", "input"):
        raise HTTPException(422, "invalid_edit_for_mode")
    if session.status != "active":
        raise HTTPException(409, "session_finished")
    if (
        word is None
        or item.outcome is not None
        or item.revealed_at is not None
        or item_unavailable(session, item, word)
    ):
        raise HTTPException(409, "item_closed")
    if if_match is not None and (
        len(if_match) != 1 or if_match[0].strip(" \t") != f'"{word.id}:{word.edit_revision}"'
    ):
        raise HTTPException(412, "word_changed")

    with word_errors():
        await words.replace_word(db, word, body)
        snapshot_values = await _rebuild_item_snapshot(db, auth, item, word)
        if snapshot_values is not None:
            # The word and snapshot commit together. Retain the first-attempt
            # markers and versions that protect score/schedule from double credit.
            claimed = await db.execute(
                update(TrainingItem)
                .where(
                    TrainingItem.id == item.id,
                    TrainingItem.session_id.in_(_owned_sessions(auth)),
                    TrainingItem.snapshot_revision == revision,
                    TrainingItem.outcome.is_(None),
                    TrainingItem.revealed_at.is_(None),
                )
                .values(**snapshot_values)
            )
            if claimed.rowcount != 1:  # type: ignore[attr-defined]
                raise HTTPException(409, "training_item_changed")
            await db.refresh(item)
        result = ItemWordOut(
            word=await words.word_out(db, auth.user.id, word),
            item=_item_snapshot(session, item, word),
        )
        await db.commit()
        return result


@router.post("/items/{item_id}/reveal")
async def reveal_item(
    item_id: str, auth: CurrentAuth, db: Db, revision: TrainingRevision = 0
) -> RevealOut | TerminalOut:
    item, word = await _owned_item_and_word(item_id, auth, db)
    _require_item_revision(item, revision)
    if item.session.is_offline:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_answer_for_mode")

    if word is None:
        if item.outcome is not None and item.outcome != "unavailable":
            return _answer_out(item, None)
        if item.session.status != "active" and item.outcome is None:
            raise HTTPException(409, "session_finished")
        return UnavailableOut(reason="word_deleted", progress=None)

    if item.outcome is not None:
        return _answer_out(item, word.progress)

    eligible = _eligible(
        auth,
        include_learned=item.session.include_learned,
        current_content=item.expected_verb_forms is not None,
    )
    now = utcnow()
    if item.session.mode == "cards":
        await db.execute(
            update(TrainingItem)
            .where(
                TrainingItem.id == item.id,
                TrainingItem.session_id.in_(_owned_sessions(auth)),
                TrainingItem.snapshot_revision == revision,
                TrainingItem.outcome.is_(None),
            )
            .values(
                revealed_at=case(
                    (eligible, func.coalesce(TrainingItem.revealed_at, now)),
                    else_=TrainingItem.revealed_at,
                ),
                outcome=case((eligible, None), else_="unavailable"),
                delta=case((eligible, None), else_=0),
                answered_at=case((eligible, None), else_=now),
            )
        )
    else:
        await db.execute(
            update(TrainingItem)
            .where(
                TrainingItem.id == item.id,
                TrainingItem.session_id.in_(_owned_sessions(auth)),
                TrainingItem.snapshot_revision == revision,
                TrainingItem.outcome.is_(None),
            )
            .values(
                outcome=case((eligible, "assisted"), else_="unavailable"), delta=0, answered_at=now
            )
        )
    word_progress, session_status = await _updated_item_state(item, auth, db, revision)
    if session_status != "active" and item.outcome is None:
        raise HTTPException(409, "session_finished")

    if item.outcome is not None:
        return _answer_out(item, word_progress)
    assert item.expected_answers is not None
    return RevealOut(expected_answers=item.expected_answers)


@router.post("/items/{item_id}/skip")
async def skip_item(
    item_id: str, auth: CurrentAuth, db: Db, revision: TrainingRevision = 0
) -> TerminalOut:
    item, word = await _owned_item_and_word(item_id, auth, db)
    _require_item_revision(item, revision)
    if word is None:
        if item.outcome is not None and item.outcome != "unavailable":
            return _answer_out(item, None)
        if item.session.status != "active" and item.outcome is None:
            raise HTTPException(409, "session_finished")
        return UnavailableOut(reason="word_deleted", progress=None)
    if item.outcome is None:
        eligible = _eligible(
            auth,
            include_learned=item.session.include_learned,
            current_content=item.session.is_offline or item.expected_verb_forms is not None,
        )
        delta = (
            case(
                (
                    eligible & TrainingItem.is_correct.is_(False),
                    func.coalesce(TrainingItem.delta, 0),
                ),
                else_=0,
            )
            if not item.session.is_offline and item.session.mode in ("choice", "input", "cloze")
            else 0
        )
        await db.execute(
            update(TrainingItem)
            .where(
                TrainingItem.id == item.id,
                TrainingItem.session_id.in_(_owned_sessions(auth)),
                TrainingItem.snapshot_revision == revision,
                TrainingItem.outcome.is_(None),
            )
            .values(
                outcome=case((eligible, "skipped"), else_="unavailable"),
                delta=delta,
                answered_at=utcnow(),
            )
        )
        word_progress, session_status = await _updated_item_state(item, auth, db, revision)
    else:
        word_progress = word.progress
        session_status = item.session.status
    if session_status != "active" and item.outcome is None:
        raise HTTPException(409, "session_finished")
    return _answer_out(item, word_progress)


@router.post("/items/{item_id}/hint")
async def hint_item(
    item_id: str, body: LetterHintIn, auth: CurrentAuth, db: Db, revision: TrainingRevision = 0
) -> LetterHintOut:
    item, word = await _owned_item_and_word(item_id, auth, db)
    _require_item_revision(item, revision)
    if (
        item.session.is_offline
        or item.session.mode not in ("input", "cloze")
        or not item.expected_answers
    ):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_answer_for_mode")
    if (
        item_unavailable(item.session, item, word)
        or item.outcome is not None
        or item.session.status != "active"
    ):
        raise HTTPException(409, "item_closed")
    shown, complete = hinted_text(body.text, item.expected_answers)
    normalized_text = normalize_answer(body.text)
    already_correct = bool(normalized_text) and normalized_text in {
        normalize_answer(answer) for answer in item.expected_answers
    }
    claimed = await db.execute(
        update(TrainingItem)
        .where(
            TrainingItem.id == item.id,
            TrainingItem.session_id.in_(_owned_sessions(auth)),
            TrainingItem.snapshot_revision == revision,
            TrainingItem.outcome.is_(None),
            _eligible(auth, include_learned=item.session.include_learned),
        )
        .values(letter_hints=TrainingItem.letter_hints + int(not already_correct))
    )
    if claimed.rowcount != 1:  # type: ignore[attr-defined]
        await db.refresh(item)
        _require_item_revision(item, revision)
        raise HTTPException(409, "item_closed")
    await db.commit()
    return (
        LetterHintOut(text=body.text, complete=True)
        if already_correct
        else LetterHintOut(text=shown, complete=complete)
    )


@router.post("/items/{item_id}/answer")
async def answer_item(
    item_id: str,
    body: AnswerIn | TextAnswerIn | VerbFormsAnswerIn | GradeAnswerIn,
    auth: CurrentAuth,
    db: Db,
    revision: TrainingRevision = 0,
) -> TerminalOut:
    item, word = await _owned_item_and_word(item_id, auth, db)
    _require_item_revision(item, revision)

    if word is None:
        if item.outcome is not None and item.outcome != "unavailable":
            return _answer_out(item, None)
        if item.session.status != "active" and item.outcome is None:
            raise HTTPException(409, "session_finished")
        return UnavailableOut(reason="word_deleted", progress=None)

    asks_verb_forms = item.expected_verb_forms is not None
    if (
        (item.session.mode in ("choice", "matching") and not isinstance(body, AnswerIn))
        or (
            item.session.mode in ("input", "cloze")
            and not isinstance(body, VerbFormsAnswerIn if asks_verb_forms else TextAnswerIn)
        )
        or (item.session.mode == "cards" and not isinstance(body, GradeAnswerIn))
    ):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_answer_for_mode")
    if isinstance(body, AnswerIn) and body.option >= len(item.options):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_option")
    if item.outcome is not None:
        return _answer_out(item, word.progress)

    first_attempt = item.answered_at is None
    if isinstance(body, AnswerIn):
        correct = body.option == item.correct_option
        kind = AnswerKind.CHOICE
        chosen_option = body.option
        submitted_text = None
        grade = "good" if correct else "again"
    elif isinstance(body, (TextAnswerIn, VerbFormsAnswerIn)):
        if isinstance(body, VerbFormsAnswerIn):
            forms = item.expected_verb_forms
            assert forms is not None
            submitted_text = f"{body.past_simple}\n{body.past_participle}"
            correct = not _incorrect_forms(forms, submitted_text)
        else:
            assert item.expected_answers is not None
            correct = normalize_answer(body.text) in {
                normalize_answer(answer) for answer in item.expected_answers
            }
            submitted_text = body.text
        kind = AnswerKind.TYPED
        chosen_option = None
        grade = "good" if correct else "again"
    else:
        correct = None  # Card ratings are self-assessment, not objective answers.
        kind = AnswerKind.CHOICE
        chosen_option = None
        submitted_text = None
        grade = body.grade
    fully_revealed = (
        correct is True
        and isinstance(body, TextAnswerIn)
        and any(
            normalize_answer(answer) == normalize_answer(body.text)
            and item.letter_hints >= hinted_steps(answer)
            for answer in item.expected_answers or []
        )
    )
    change = progress.with_letter_hint(
        0
        if not first_attempt or grade == "hard"
        else progress.delta(
            item.session.difficulty,
            kind,
            correct if correct is not None else grade != "again",
            matching=item.session.mode == "matching",
        ),
        item.letter_hints > 0,
        fully_revealed,
    )
    now = utcnow()
    current_version = (
        select(Word.content_version)
        .where(Word.id == item.word_id, Word.owner_id == auth.user.id)
        .scalar_subquery()
    )
    eligible = _eligible(
        auth,
        include_learned=item.session.include_learned,
        current_content=item.session.is_offline or asks_verb_forms,
    )
    card_ready = (
        or_(~eligible, TrainingItem.revealed_at.is_not(None))
        if item.session.mode == "cards"
        else true()
    )
    attempt_guard = (
        (TrainingItem.answered_at.is_(None),)
        if first_attempt
        else (TrainingItem.answered_at.is_not(None), TrainingItem.is_correct.is_(False))
    )
    claimed = await db.execute(
        update(TrainingItem)
        .where(
            TrainingItem.id == item.id,
            TrainingItem.session_id.in_(_owned_sessions(auth)),
            TrainingItem.snapshot_revision == revision,
            TrainingItem.outcome.is_(None),
            card_ready,
            *attempt_guard,
        )
        .values(
            chosen_option=case((eligible, chosen_option), else_=None),
            submitted_text=case((eligible, submitted_text), else_=None),
            grade=case((eligible, grade), else_=None),
            is_correct=case((eligible, correct), else_=None),
            delta=case(
                (eligible & (current_version == item.word_content_version), change), else_=0
            ),
            outcome=case(
                (
                    eligible,
                    None if correct is False and not item.session.is_offline else "answered",
                ),
                else_="unavailable",
            ),
            answered_at=func.coalesce(TrainingItem.answered_at, now),
        )
    )
    if claimed.rowcount == 1 and first_attempt:  # type: ignore[attr-defined]
        state = (
            await db.execute(
                select(
                    Word.content_version,
                    Word.training_version,
                    Word.is_excluded,
                    Word.is_learned,
                    WordProgress.stage,
                    WordProgress.success_streak,
                    WordProgress.review_count,
                    WordProgress.lapse_count,
                    Word.progress,
                )
                .join(WordProgress, WordProgress.word_id == Word.id)
                .where(
                    Word.id == item.word_id,
                    Word.owner_id == auth.user.id,
                    WordProgress.owner_id == auth.user.id,
                )
            )
        ).one_or_none()
        current = (
            state is not None
            and not state[2]
            and (item.session.include_learned or not state[3])
            and state[0] == item.word_content_version
            and state[1] == item.word_training_version
        )
        if current:
            assert state is not None
            schedule_update = update(WordProgress).where(
                WordProgress.owner_id == auth.user.id,
                WordProgress.word_id == item.word_id,
                WordProgress.progress_version == item.word_progress_version,
            )
            if item.session.purpose == "scheduled" and not fully_revealed:
                transition = srs.review(state[4], state[5], cast(Grade, grade), now)
                changed = await db.execute(
                    schedule_update.values(
                        stage=transition.stage,
                        has_review=True,
                        due_at=transition.due_at,
                        last_review_at=now,
                        success_streak=transition.success_streak,
                        review_count=state[6] + 1,
                        lapse_count=state[7] + int(transition.is_lapse),
                        progress_version=item.word_progress_version + 1,
                    )
                )
            else:
                changed = await db.execute(
                    schedule_update.values(progress_version=item.word_progress_version + 1)
                )
            if changed.rowcount != 1:  # type: ignore[attr-defined]
                await db.rollback()
                raise HTTPException(status.HTTP_409_CONFLICT, "PROGRESS_CHANGED")
            progress_filters = [
                Word.id == word.id,
                Word.owner_id == auth.user.id,
                Word.is_excluded.is_(False),
                Word.training_version == item.word_training_version,
                Word.content_version == item.word_content_version,
            ]
            if not item.session.include_learned:
                progress_filters.append(Word.is_learned.is_(False))
            updated_progress = func.min(
                progress.MAX_PROGRESS, func.max(progress.MIN_PROGRESS, Word.progress + change)
            )
            word_update = update(Word).where(*progress_filters).values(progress=updated_progress)
            if (
                not state.is_learned
                and state.progress < progress.MAX_PROGRESS <= state.progress + change
            ):
                # Read under the write lock, not from the earlier authentication snapshot.
                preferences = await db.scalar(
                    select(User.preferences).where(User.id == auth.user.id)
                )
                if public_preferences(preferences).training_auto_mark_learned:
                    word_update = word_update.values(is_learned=True, review_token=new_id())
            applied = await db.execute(word_update)
            if applied.rowcount != 1:  # type: ignore[attr-defined]
                await db.rollback()
                raise HTTPException(status.HTTP_409_CONFLICT, "PROGRESS_CHANGED")
            if correct is not None:
                db.add(
                    AnswerEvent(
                        owner_id=auth.user.id,
                        item_id=item.id,
                        session_id=item.session_id,
                        word_id=word.id,
                        created_at=now,
                        mode=item.session.mode,
                        direction=item.session.direction,
                        purpose=item.session.purpose,
                        correct=correct,
                        delta=change,
                    )
                )
    word_progress, session_status = await _updated_item_state(item, auth, db, revision)
    if session_status != "active" and claimed.rowcount != 1 and item.outcome is None:  # type: ignore[attr-defined]
        raise HTTPException(409, "session_finished")

    if item.outcome is None and item.answered_at is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "card_not_revealed")
    return _answer_out(item, word_progress)
