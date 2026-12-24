import sqlite3
from typing import Annotated, Self
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StringConstraints,
    model_validator,
)
from sqlalchemy import text
from sqlalchemy.exc import OperationalError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words
from lexicona.application.bulk_words import WordBulkIn, apply_word_bulk
from lexicona.application.words import WordIn, WordOut, WordSort, WordState
from lexicona.domain.progress import MAX_PROGRESS, MIN_PROGRESS
from lexicona.infrastructure.models import Word
from lexicona.interfaces.http.deps import (
    CSRF_HEADER,
    AppSettings,
    Auth,
    CurrentAuth,
    Db,
    current_auth,
    require_csrf,
)
from lexicona.interfaces.http.preauth import check_origin
from lexicona.interfaces.http.word_errors import word_errors

router = APIRouter(prefix="/words", tags=["words"])


async def lock_write(db: AsyncSession) -> None:
    # A deferred read lets two creates both miss the row. The reserved lock makes
    # the second wait until the first commit, then see that row.
    try:
        await db.execute(text("BEGIN IMMEDIATE"))
    except OperationalError:
        await db.rollback()
        raise HTTPException(503, "database_busy") from None


@router.get("")
async def list_words(
    request: Request,
    auth: CurrentAuth,
    db: Db,
    q: Annotated[str, Query(max_length=200)] = "",
    sort: WordSort = "created_desc",
    training: WordState = "active",
    tag_id: Annotated[
        list[Annotated[str, Query(min_length=1, max_length=32)]] | None, Query(max_length=20)
    ] = None,
) -> list[WordOut]:
    # A stale tab must not display words from another account after the cookie changes.
    csrf = request.headers.get(CSRF_HEADER)
    if csrf is not None:
        require_csrf(csrf, auth.session)
    # SQLite's legacy transaction mode does not start a snapshot on SELECT.
    # Keep the word revision and the separately loaded tags in one snapshot.
    await db.execute(text("BEGIN DEFERRED"))
    with word_errors():
        rows = await words.list_words(
            db, auth.user.id, q=q, sort=sort, training=training, tag_ids=tag_id
        )
        return await words.project_words(db, auth.user.id, rows)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_word(body: WordIn, auth: CurrentAuth, db: Db) -> WordOut:
    await lock_write(db)
    with word_errors():
        word = await words.create_word(db, auth.user.id, body)
        result = await words.word_out(db, auth.user.id, word)
        await db.commit()
        return result


@router.post("/bulk", status_code=status.HTTP_204_NO_CONTENT)
async def bulk_words(
    body: WordBulkIn,
    request: Request,
    settings: AppSettings,
    db: Db,
    idempotency_key: Annotated[
        str,
        Header(
            alias="Idempotency-Key",
            pattern=r"^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$",
        ),
    ],
) -> None:
    if len(request.headers.getlist("Idempotency-Key")) != 1:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_idempotency_key")
    request_key = UUID(idempotency_key).hex
    try:
        async with db.begin():
            # Authenticate and resolve the receipt inside the same writer lock.
            await db.execute(text("BEGIN IMMEDIATE"))
            check_origin(request, settings)
            auth = await current_auth(request, db)
            with word_errors():
                await apply_word_bulk(db, auth.user.id, request_key, body)
    except SQLAlchemyError as error:
        if isinstance(error, OperationalError):
            code = getattr(error.orig, "sqlite_errorcode", 0) & 0xFF
            if code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "database_busy") from None
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "word_bulk_database_error"
        ) from None


@router.get("/{word_id}")
async def get_word(word_id: str, auth: CurrentAuth, db: Db) -> WordOut:
    await db.execute(text("BEGIN DEFERRED"))
    with word_errors():
        return await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )


ReviewToken = Annotated[
    str, StringConstraints(pattern=r"^[0-9a-fA-F]{32}$", strict=True), AfterValidator(str.lower)
]


class ReviewSnapshotIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    edit_revision: int
    is_learned: bool
    is_excluded: bool
    is_reviewed: bool
    review_token: ReviewToken | None


class ReviewStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_reviewed: StrictBool | None = None
    expected: ReviewSnapshotIn | None = None
    review_token: ReviewToken | None = None

    @model_validator(mode="after")
    def valid_review_request(self) -> Self:
        if "is_reviewed" in self.model_fields_set and self.is_reviewed is None:
            raise ValueError("is_reviewed must be boolean")
        if "review_token" in self.model_fields_set and (
            self.review_token is None or self.expected is None
        ):
            raise ValueError(
                "review_token must be a non-null operation ID with an expected snapshot"
            )
        return self


def _review_flags(word: Word | ReviewSnapshotIn) -> tuple[bool, bool, bool]:
    return word.is_learned, word.is_excluded, word.is_reviewed


def _review_is_replay(
    word: Word,
    expected: ReviewSnapshotIn,
    token: str | None,
    resulting_flags: tuple[bool, bool, bool],
) -> bool:
    if word.edit_revision == expected.edit_revision:
        flags = _review_flags(word)
        expected_flags = _review_flags(expected)
        if token is not None and word.review_token == token:
            # Only the last real transition is replayable, never a new write using its ID.
            if expected.review_token != token and flags == resulting_flags != expected_flags:
                return True
        elif word.review_token == expected.review_token and flags == expected_flags:
            return False
    raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "word_changed")


async def _set_review_state(
    db: AsyncSession,
    request: Request,
    auth: Auth,
    word_id: str,
    body: ReviewStateIn,
    *,
    is_learned: bool | None = None,
    is_excluded: bool | None = None,
) -> WordOut:
    expected = body.expected
    token = body.review_token
    if expected is not None:
        # Check and apply the decision under one writer lock with live authentication.
        await db.rollback()
        await lock_write(db)
        auth = await current_auth(request, db)
    owner_id = auth.user.id
    with word_errors():
        if expected is not None:
            word = await words.owned_word(db, owner_id, word_id)
            resulting_flags = (
                expected.is_learned if is_learned is None else is_learned,
                expected.is_excluded if is_excluded is None else is_excluded,
                expected.is_reviewed if body.is_reviewed is None else body.is_reviewed,
            )
            if _review_is_replay(word, expected, token, resulting_flags):
                result = await words.word_out(db, owner_id, word)
                await db.commit()
                return result
        if is_excluded is not None:
            await words.set_excluded(db, owner_id, [word_id], is_excluded, review_token=token)
        if is_learned is not None:
            await words.set_learned(db, owner_id, [word_id], is_learned, review_token=token)
        if body.is_reviewed is not None:
            await words.set_reviewed(db, owner_id, [word_id], body.is_reviewed, review_token=token)
        result = await words.word_out(db, owner_id, await words.owned_word(db, owner_id, word_id))
    await db.commit()
    return result


class TrainingStateIn(ReviewStateIn):
    is_excluded: StrictBool


@router.patch("/{word_id}/training")
async def set_training_state(
    word_id: str, body: TrainingStateIn, request: Request, auth: CurrentAuth, db: Db
) -> WordOut:
    return await _set_review_state(db, request, auth, word_id, body, is_excluded=body.is_excluded)


class LearnedStateIn(ReviewStateIn):
    is_learned: StrictBool


@router.patch("/{word_id}/learned")
async def set_learned_state(
    word_id: str, body: LearnedStateIn, request: Request, auth: CurrentAuth, db: Db
) -> WordOut:
    return await _set_review_state(db, request, auth, word_id, body, is_learned=body.is_learned)


class ReviewedStateIn(ReviewStateIn):
    is_reviewed: StrictBool


@router.patch("/{word_id}/reviewed")
async def set_reviewed_state(
    word_id: str, body: ReviewedStateIn, request: Request, auth: CurrentAuth, db: Db
) -> WordOut:
    return await _set_review_state(db, request, auth, word_id, body)


class WordProgressIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    progress: Annotated[int, Field(ge=MIN_PROGRESS, le=MAX_PROGRESS)]


@router.put("/{word_id}", dependencies=[Depends(current_auth)])
async def update_word(
    word_id: str,
    body: WordIn,
    request: Request,
    db: Db,
    if_match: Annotated[list[str] | None, Header(alias="If-Match")] = None,
) -> WordOut:
    await db.rollback()
    await lock_write(db)
    auth = await current_auth(request, db)
    with word_errors():
        word = await words.owned_word(db, auth.user.id, word_id)
        if if_match is not None and (
            len(if_match) != 1 or if_match[0].strip(" \t") != f'"{word.id}:{word.edit_revision}"'
        ):
            raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "word_changed")
        await words.replace_word(db, word, body, confirm_reset=True)
        result = await words.word_out(db, auth.user.id, word)
        await db.commit()
        return result


@router.post("/{word_id}/reset-progress")
async def reset_word_progress(
    word_id: str, body: WordProgressIn, request: Request, db: Db
) -> WordOut:
    await db.rollback()
    await lock_write(db)
    auth = await current_auth(request, db)
    with word_errors():
        word = await words.owned_word(db, auth.user.id, word_id)
        words.reset_word_progress_to(
            db, word, await words.word_schedule(db, word), target_progress=body.progress
        )
        result = await words.word_out(db, auth.user.id, word)
        await db.commit()
        return result


@router.delete("/{word_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_word(word_id: str, auth: CurrentAuth, db: Db) -> None:
    with word_errors():
        await words.delete_word(db, await words.owned_word(db, auth.user.id, word_id))
    await db.commit()
