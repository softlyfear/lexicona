import sqlite3
from typing import Annotated, Self
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from pydantic import BaseModel, ConfigDict, StrictBool, model_validator
from sqlalchemy import text
from sqlalchemy.exc import OperationalError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words
from lexicona.application.bulk_words import WordBulkIn, apply_word_bulk
from lexicona.application.words import WordIn, WordOut, WordSort, WordState
from lexicona.interfaces.http.deps import (
    CSRF_HEADER,
    AppSettings,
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


class OptionalReviewedIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_reviewed: StrictBool | None = None

    @model_validator(mode="after")
    def reviewed_flag_is_boolean(self) -> Self:
        if "is_reviewed" in self.model_fields_set and self.is_reviewed is None:
            raise ValueError("is_reviewed must be boolean")
        return self


class TrainingStateIn(OptionalReviewedIn):
    is_excluded: StrictBool


@router.patch("/{word_id}/training")
async def set_training_state(
    word_id: str, body: TrainingStateIn, auth: CurrentAuth, db: Db
) -> WordOut:
    await words.set_excluded(db, auth.user.id, [word_id], body.is_excluded)
    if body.is_reviewed is not None:
        await words.set_reviewed(db, auth.user.id, [word_id], body.is_reviewed)
    with word_errors():
        result = await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )
    await db.commit()
    return result


class LearnedStateIn(OptionalReviewedIn):
    is_learned: StrictBool


@router.patch("/{word_id}/learned")
async def set_learned_state(
    word_id: str, body: LearnedStateIn, auth: CurrentAuth, db: Db
) -> WordOut:
    await words.set_learned(db, auth.user.id, [word_id], body.is_learned)
    if body.is_reviewed is not None:
        await words.set_reviewed(db, auth.user.id, [word_id], body.is_reviewed)
    with word_errors():
        result = await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )
    await db.commit()
    return result


class ReviewedStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_reviewed: StrictBool


@router.patch("/{word_id}/reviewed")
async def set_reviewed_state(
    word_id: str, body: ReviewedStateIn, auth: CurrentAuth, db: Db
) -> WordOut:
    await words.set_reviewed(db, auth.user.id, [word_id], body.is_reviewed)
    with word_errors():
        result = await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )
    await db.commit()
    return result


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


@router.delete("/{word_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_word(word_id: str, auth: CurrentAuth, db: Db) -> None:
    with word_errors():
        await words.delete_word(db, await words.owned_word(db, auth.user.id, word_id))
    await db.commit()
