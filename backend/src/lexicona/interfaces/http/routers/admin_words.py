import json
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import select, update

from lexicona.application import words
from lexicona.application.tags import TagOut, list_tags, tag_key, tag_name
from lexicona.application.words import WordIn, WordOut
from lexicona.domain.progress import MAX_PROGRESS, MIN_PROGRESS
from lexicona.infrastructure.models import (
    AdminTagAction,
    AdminTagAudit,
    AdminWordAction,
    AdminWordAudit,
    AdminWordProgressAudit,
    Tag,
    User,
    Word,
    WordProgress,
    WordTag,
)
from lexicona.interfaces.http.admin_scope import admin_owner_scope
from lexicona.interfaces.http.deps import AppSettings, Db
from lexicona.interfaces.http.preferences import preference_document
from lexicona.interfaces.http.word_errors import word_errors

# These fixed routes are the console's dictionary action allowlist; they accept no
# resource names, column names or dynamically selected operations.
router = APIRouter(prefix="/admin/users/{user_id}", tags=["admin"])

_EDIT_TOKEN = re.compile(r'"[!#-\x39\x3b-\x7e]+:[1-9][0-9]*"')
_SQLITE_MAX_INT = (1 << 63) - 1


class AdminWordIn(WordIn):
    model_config = ConfigDict(extra="forbid", strict=True)


class AdminWordReplaceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    word: AdminWordIn
    # Accepted for older clients; editing never resets learning.
    confirm_reset: StrictBool = False


class AdminWordFlags(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_learned: StrictBool
    is_excluded: StrictBool

    def matches(self, word: Word | WordOut) -> bool:
        return self.is_learned == word.is_learned and self.is_excluded == word.is_excluded


class AdminWordStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected: AdminWordFlags
    state: AdminWordFlags


class AdminWordSearchTag(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: Annotated[str, Field(min_length=1, max_length=32)]
    linked: StrictBool


class AdminWordSearchIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    q: Annotated[str, Field(max_length=200)] = ""
    offset: Annotated[int, Field(ge=0, le=_SQLITE_MAX_INT)] = 0
    limit: Annotated[int, Field(ge=1, le=100)] = 50
    tag: AdminWordSearchTag | None = None


class AdminWordOut(WordOut):
    edit_token: str


class AdminWordPage(BaseModel):
    items: list[AdminWordOut]
    next_offset: int | None


class AdminWordScheduleOut(BaseModel):
    stage: int
    has_review: bool
    due_at: datetime | None
    last_review_at: datetime | None
    success_streak: int
    review_count: int
    lapse_count: int


class AdminWordProgressOut(BaseModel):
    progress: int
    schedule: AdminWordScheduleOut | None
    reset_token: str


class AdminWordProgressPrecondition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    reset_token: Annotated[str, Field(min_length=1, max_length=128)]


class AdminWordProgressUpdateIn(AdminWordProgressPrecondition):
    progress: Annotated[int, Field(ge=MIN_PROGRESS, le=MAX_PROGRESS)]


class AdminWordProgressResetIn(AdminWordProgressPrecondition):
    confirm: StrictBool

    @field_validator("confirm")
    @classmethod
    def require_confirmation(cls, value: bool) -> bool:
        if not value:
            raise ValueError("reset must be confirmed")
        return value


class AdminTagIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        name = tag_name(value)
        if not 1 <= len(name) <= 80:
            raise ValueError("tag names must contain 1..80 characters")
        # JSON may carry isolated UTF-16 surrogates, which SQLite cannot store.
        name.encode("utf-8")
        return name


class AdminTagPrecondition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_name: Annotated[str, Field(min_length=1, max_length=80)]


class AdminTagRenameIn(AdminTagIn, AdminTagPrecondition):
    pass


class AdminWordTagIn(AdminTagPrecondition):
    linked: StrictBool


@asynccontextmanager
async def _scope(
    request: Request,
    settings: AppSettings,
    db: Db,
    user_id: str,
    *,
    write: bool = False,
    resource: Literal["word", "tag"] = "word",
) -> AsyncIterator[str]:
    async with admin_owner_scope(
        request, settings, db, user_id, resource=resource, write=write
    ) as actor_id:
        if request.query_params:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT, f"invalid_admin_{resource}_query"
            )
        with word_errors():
            yield actor_id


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
            db,
            user_id,
            q=body.q,
            training="all",
            tag_ids=[body.tag.id] if body.tag is not None else None,
            tag_linked=body.tag.linked if body.tag is not None else True,
            offset=body.offset,
            limit=body.limit + 1,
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


async def _tag_to_change(db: Db, owner_id: str, tag_id: str, expected_name: str) -> Tag:
    tag = await db.scalar(select(Tag).where(Tag.owner_id == owner_id, Tag.id == tag_id))
    if tag is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "tag_not_found")
    if tag.name != expected_name:
        raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "tag_changed")
    return tag


async def _require_unique_tag(db: Db, owner_id: str, key: str) -> None:
    taken = await db.scalar(
        select(Tag.id).where(Tag.owner_id == owner_id, Tag.normalized_name == key)
    )
    if taken is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "tag_exists")


def _append_tag_audit(db: Db, actor_id: str, tag: Tag, action: AdminTagAction) -> None:
    db.add(AdminTagAudit(actor_id=actor_id, target_id=tag.owner_id, tag_id=tag.id, action=action))


@router.post("/tags", status_code=status.HTTP_201_CREATED)
async def create_tag(
    user_id: str, body: AdminTagIn, request: Request, settings: AppSettings, db: Db
) -> TagOut:
    async with _scope(request, settings, db, user_id, write=True, resource="tag") as actor_id:
        key = tag_key(body.name)
        await _require_unique_tag(db, user_id, key)
        tag = Tag(owner_id=user_id, name=body.name, normalized_name=key)
        db.add(tag)
        await db.flush()
        _append_tag_audit(db, actor_id, tag, "create")
        return TagOut(id=tag.id, name=tag.name)


@router.put("/tags/{tag_id}")
async def rename_tag(
    user_id: str,
    tag_id: str,
    body: AdminTagRenameIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> TagOut:
    async with _scope(request, settings, db, user_id, write=True, resource="tag") as actor_id:
        tag = await _tag_to_change(db, user_id, tag_id, body.expected_name)
        if tag.name != body.name:
            key = tag_key(body.name)
            if key != tag.normalized_name:
                await _require_unique_tag(db, user_id, key)
            tag.name = body.name
            tag.normalized_name = key
            links = select(WordTag.word_id).where(
                WordTag.owner_id == user_id, WordTag.tag_id == tag_id
            )
            await db.execute(
                update(Word)
                .where(Word.owner_id == user_id, Word.id.in_(links))
                .values(edit_revision=Word.edit_revision + 1, updated_at=Word.updated_at)
            )
        _append_tag_audit(db, actor_id, tag, "rename")
        return TagOut(id=tag.id, name=tag.name)


@router.post("/tags/{tag_id}/delete", status_code=status.HTTP_204_NO_CONTENT)
async def delete_tag(
    user_id: str,
    tag_id: str,
    body: AdminTagPrecondition,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> None:
    async with _scope(request, settings, db, user_id, write=True, resource="tag") as actor_id:
        tag = await _tag_to_change(db, user_id, tag_id, body.expected_name)
        linked_word = await db.scalar(
            select(WordTag.word_id)
            .where(WordTag.owner_id == user_id, WordTag.tag_id == tag_id)
            .limit(1)
        )
        if linked_word is not None:
            raise HTTPException(status.HTTP_409_CONFLICT, "tag_in_use")

        # A stored reference counts even if other fields in that section are invalid.
        stored = await db.scalar(select(User.preferences).where(User.id == user_id))
        training = preference_document(stored).get("training")
        saved_ids = training.get("tag_ids") if isinstance(training, dict) else None
        if isinstance(saved_ids, list) and tag_id in saved_ids:
            raise HTTPException(status.HTTP_409_CONFLICT, "tag_in_use")
        await db.delete(tag)
        _append_tag_audit(db, actor_id, tag, "delete")


@router.get("/words/{word_id}")
async def get_word(
    user_id: str, word_id: str, request: Request, settings: AppSettings, db: Db
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id):
        return await _word_out(db, await words.owned_word(db, user_id, word_id))


def _progress_out(word: Word, schedule: WordProgress | None) -> AdminWordProgressOut:
    # This is an opaque precondition, not an authorization credential.
    snapshot = (
        word.owner_id,
        word.id,
        word.content_version,
        word.training_version,
        word.progress,
        word.manual_score_revision,
        schedule.progress_version if schedule is not None else None,
    )
    return AdminWordProgressOut(
        progress=word.progress,
        schedule=(
            AdminWordScheduleOut(
                stage=schedule.stage,
                has_review=schedule.has_review,
                due_at=schedule.due_at.replace(tzinfo=UTC) if schedule.due_at else None,
                last_review_at=(
                    schedule.last_review_at.replace(tzinfo=UTC) if schedule.last_review_at else None
                ),
                success_streak=schedule.success_streak,
                review_count=schedule.review_count,
                lapse_count=schedule.lapse_count,
            )
            if schedule is not None
            else None
        ),
        reset_token=sha256(json.dumps(snapshot, separators=(",", ":")).encode()).hexdigest(),
    )


def _require_progress_token(
    word: Word, schedule: WordProgress | None, reset_token: str
) -> AdminWordProgressOut:
    snapshot = _progress_out(word, schedule)
    if reset_token != snapshot.reset_token:
        raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "progress_changed")
    return snapshot


@router.get("/words/{word_id}/progress")
async def get_word_progress(
    user_id: str, word_id: str, request: Request, settings: AppSettings, db: Db
) -> AdminWordProgressOut:
    async with _scope(request, settings, db, user_id):
        word = await words.owned_word(db, user_id, word_id)
        return _progress_out(word, await words.word_schedule(db, word))


@router.patch("/words/{word_id}/progress")
async def update_word_progress(
    user_id: str,
    word_id: str,
    body: AdminWordProgressUpdateIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminWordProgressOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        schedule = await words.word_schedule(db, word)
        snapshot = _require_progress_token(word, schedule, body.reset_token)
        if word.progress == body.progress:
            return snapshot
        word.progress = body.progress
        word.manual_score_revision += 1
        _append_audit(db, actor_id, word, "update")
        await db.flush()
        return _progress_out(word, schedule)


@router.post("/words/{word_id}/progress/reset")
async def reset_word_progress(
    user_id: str,
    word_id: str,
    body: AdminWordProgressResetIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminWordProgressOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        schedule = await words.word_schedule(db, word)
        _require_progress_token(word, schedule, body.reset_token)
        word.training_version += 1
        schedule = words.reset_word_learning(
            db, word, schedule, missing_schedule_version=word.training_version
        )
        await db.flush()
        db.add(AdminWordProgressAudit(actor_id=actor_id, target_id=user_id, word_id=word.id))
        return _progress_out(word, schedule)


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
        await words.replace_word(db, word, body.word)
        await db.flush()
        result = await _word_out(db, word)
        _append_audit(db, actor_id, word, "update")
        return result


@router.patch("/words/{word_id}/tags/{tag_id}")
async def update_word_tag(
    user_id: str,
    word_id: str,
    tag_id: str,
    body: AdminWordTagIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        tag = await _tag_to_change(db, user_id, tag_id, body.expected_name)
        _require_edit_token(request, word)
        if await words.set_tag_membership(db, word, tag.id, body.linked):
            _append_audit(db, actor_id, word, "update")
            await db.flush()
        return await _word_out(db, word)


@router.patch("/words/{word_id}/state")
async def update_word_state(
    user_id: str,
    word_id: str,
    body: AdminWordStateIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminWordOut:
    async with _scope(request, settings, db, user_id, write=True) as actor_id:
        word = await words.owned_word(db, user_id, word_id)
        _require_edit_token(request, word)
        if not body.expected.matches(word):
            raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "word_changed")
        if body.state.is_learned != body.expected.is_learned:
            await words.set_learned(db, user_id, [word_id], body.state.is_learned)
        if body.state.is_excluded != body.expected.is_excluded:
            await words.set_excluded(db, user_id, [word_id], body.state.is_excluded)
        if body.state != body.expected:
            _append_audit(db, actor_id, word, "update")
            await db.flush()
        # Check persisted flags, not SQLAlchemy's synchronized identity-map values.
        result = await _word_out(db, await words.owned_word(db, user_id, word_id, fresh=True))
        if not body.state.matches(result):
            raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "admin_word_database_error")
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
