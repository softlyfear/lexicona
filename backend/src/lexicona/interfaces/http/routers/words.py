from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, StrictBool
from sqlalchemy import text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application import words
from lexicona.application.words import WordIn, WordOut, WordSort, WordState
from lexicona.infrastructure.models import Word
from lexicona.interfaces.http.deps import CurrentAuth, Db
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
    auth: CurrentAuth,
    db: Db,
    q: Annotated[str, Query(max_length=200)] = "",
    sort: WordSort = "created_desc",
    training: WordState = "active",
    tag_id: Annotated[
        list[Annotated[str, Query(min_length=1, max_length=32)]] | None, Query(max_length=20)
    ] = None,
) -> list[WordOut]:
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
        await db.commit()
        return await words.word_out(db, auth.user.id, word)


@router.get("/{word_id}")
async def get_word(word_id: str, auth: CurrentAuth, db: Db) -> WordOut:
    with word_errors():
        return await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )


class TrainingStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_excluded: StrictBool


@router.patch("/{word_id}/training")
async def set_training_state(
    word_id: str, body: TrainingStateIn, auth: CurrentAuth, db: Db
) -> WordOut:
    await db.execute(
        update(Word)
        .where(
            Word.id == word_id,
            Word.owner_id == auth.user.id,
            Word.is_excluded.is_not(body.is_excluded),
        )
        .values(is_excluded=body.is_excluded, training_version=Word.training_version + 1)
    )
    with word_errors():
        result = await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )
    await db.commit()
    return result


class LearnedStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_learned: StrictBool


@router.patch("/{word_id}/learned")
async def set_learned_state(
    word_id: str, body: LearnedStateIn, auth: CurrentAuth, db: Db
) -> WordOut:
    # Reversible and independent of progress and meaning.
    # Learned words leave new sessions. An open item stops scoring while the mark is set.
    await db.execute(
        update(Word)
        .where(
            Word.id == word_id,
            Word.owner_id == auth.user.id,
            Word.is_learned.is_not(body.is_learned),
        )
        .values(is_learned=body.is_learned)
    )
    with word_errors():
        result = await words.word_out(
            db, auth.user.id, await words.owned_word(db, auth.user.id, word_id)
        )
    await db.commit()
    return result


@router.put("/{word_id}")
async def update_word(word_id: str, body: WordIn, auth: CurrentAuth, db: Db) -> WordOut:
    await lock_write(db)
    with word_errors():
        word = await words.owned_word(db, auth.user.id, word_id)
        await words.replace_word(db, word, body, confirm_reset=True)
        await db.commit()
        return await words.word_out(db, auth.user.id, word)


@router.delete("/{word_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_word(word_id: str, auth: CurrentAuth, db: Db) -> None:
    with word_errors():
        await words.delete_word(db, await words.owned_word(db, auth.user.id, word_id))
    await db.commit()
