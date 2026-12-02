import re
import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError, SQLAlchemyError

from lexicona.application import words
from lexicona.application.tags import TagOut, list_tags
from lexicona.application.words import WordIn, WordOut
from lexicona.infrastructure.models import AdminWordAction, AdminWordAudit, User, Word
from lexicona.interfaces.http.deps import AppSettings, Db, current_auth
from lexicona.interfaces.http.preauth import check_origin
from lexicona.interfaces.http.routers.admin import require_admin
from lexicona.interfaces.http.word_errors import word_errors

# These fixed routes are the console's word action allowlist; they accept no
# resource names, column names or dynamically selected operations.
router = APIRouter(prefix="/admin/users/{user_id}", tags=["admin"])

_EDIT_TOKEN = re.compile(r'"[!#-\x39\x3b-\x7e]+:[1-9][0-9]*"')
_SQLITE_MAX_INT = (1 << 63) - 1


class AdminWordIn(WordIn):
    model_config = ConfigDict(extra="forbid", strict=True)


class AdminWordReplaceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    word: AdminWordIn
    confirm_reset: StrictBool = False


class AdminWordSearchIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    q: Annotated[str, Field(max_length=200)] = ""
    offset: Annotated[int, Field(ge=0, le=_SQLITE_MAX_INT)] = 0
    limit: Annotated[int, Field(ge=1, le=100)] = 50


class AdminWordOut(WordOut):
    edit_token: str


class AdminWordPage(BaseModel):
    items: list[AdminWordOut]
    next_offset: int | None


@asynccontextmanager
async def _scope(
    request: Request, settings: AppSettings, db: Db, user_id: str, *, write: bool = False
) -> AsyncIterator[str]:
    if request.method != "GET":
        check_origin(request, settings)
    try:
        # A fresh request session must not authenticate before taking the
        # snapshot/write lock. SELECT alone does not start a SQLite transaction.
        await db.execute(text("BEGIN IMMEDIATE" if write else "BEGIN DEFERRED"))
        auth = await current_auth(request, db)
        await require_admin(auth)
        if await db.scalar(select(User.id).where(User.id == user_id)) is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "user_not_found")
        if request.query_params:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_admin_word_query")
        with word_errors():
            yield auth.user.id
        if write:
            await db.commit()
    except SQLAlchemyError as error:
        if isinstance(error, OperationalError):
            code = getattr(error.orig, "sqlite_errorcode", 0) & 0xFF
            if code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "database_busy") from None
        # SQLAlchemy errors can carry dictionary values as bound parameters.
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "admin_word_database_error"
        ) from None
    finally:
        if db.in_transaction():
            await db.rollback()


def _edit_token(word: Word) -> str:
    return f'"{word.id}:{word.edit_revision}"'


def _require_edit_token(request: Request, word: Word) -> None:
    values = request.headers.getlist("if-match")
    if not values:
        raise HTTPException(status.HTTP_428_PRECONDITION_REQUIRED, "word_precondition_required")
    if len(values) != 1 or _EDIT_TOKEN.fullmatch(values[0]) is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_word_precondition")
    if values[0] != _edit_token(word):
        raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "word_changed")


def _project(word: Word, projected: WordOut) -> AdminWordOut:
    return AdminWordOut(**projected.model_dump(), edit_token=_edit_token(word))


async def _word_out(db: Db, word: Word) -> AdminWordOut:
    return _project(word, await words.word_out(db, word.owner_id, word))


def _append_audit(db: Db, actor_id: str, word: Word, action: AdminWordAction) -> None:
    db.add(
        AdminWordAudit(actor_id=actor_id, target_id=word.owner_id, word_id=word.id, action=action)
    )


@router.post("/words/search")
async def search_words(
    user_id: str, body: AdminWordSearchIn, request: Request, settings: AppSettings, db: Db
) -> AdminWordPage:
    async with _scope(request, settings, db, user_id):
        rows = await words.list_words(
            db, user_id, q=body.q, training="all", offset=body.offset, limit=body.limit + 1
        )
        next_offset = body.offset + body.limit if len(rows) > body.limit else None
        page = rows[: body.limit]
        projected = await words.project_words(db, user_id, page)
        return AdminWordPage(
            items=[_project(word, item) for word, item in zip(page, projected, strict=True)],
            next_offset=next_offset,
        )


@router.get("/tags")
async def get_tags(user_id: str, request: Request, settings: AppSettings, db: Db) -> list[TagOut]:
    async with _scope(request, settings, db, user_id):
        return await list_tags(db, user_id)


@router.get("/words/{word_id}")
async def get_word(
    user_id: str, word_id: str, request: Request, settings: AppSettings, db: Db
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id):
        return await _word_out(db, await words.owned_word(db, user_id, word_id))


@router.post("/words", status_code=status.HTTP_201_CREATED)
async def create_word(
    user_id: str, body: AdminWordIn, request: Request, settings: AppSettings, db: Db
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.create_word(db, user_id, body)
        await db.flush()
        result = await _word_out(db, word)
        _append_audit(db, actor_id, word, "create")
        return result


@router.put("/words/{word_id}")
async def update_word(
    user_id: str,
    word_id: str,
    body: AdminWordReplaceIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        _require_edit_token(request, word)
        await words.replace_word(db, word, body.word, confirm_reset=body.confirm_reset)
        await db.flush()
        result = await _word_out(db, word)
        _append_audit(db, actor_id, word, "update")
        return result


@router.delete("/words/{word_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_word(
    user_id: str, word_id: str, request: Request, settings: AppSettings, db: Db
) -> None:
    # Check before the transaction, without buffering an unsupported body.
    has_body = False
    async for chunk in request.stream():
        if chunk:
            has_body = True
            break
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        _require_edit_token(request, word)
        if has_body:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_admin_word_body")
        await words.delete_word(db, word)
        await db.flush()
        _append_audit(db, actor_id, word, "delete")
