from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import select
from sqlalchemy.orm import raiseload

from lexicona.application.training_sessions import (
    SessionSummaryOut,
    find_session,
    finish_active_session,
    summarize_session,
)
from lexicona.infrastructure.models import AdminTrainingAudit, TrainingSession
from lexicona.interfaces.http.admin_scope import admin_owner_scope
from lexicona.interfaces.http.deps import AppSettings, Db

router = APIRouter(prefix="/admin/users/{user_id}/training/sessions", tags=["admin"])


class AdminTrainingQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    offset: Annotated[int, Field(ge=0, le=(1 << 63) - 1)] = 0
    limit: Annotated[int, Field(ge=1, le=100)] = 50


class AdminTrainingRow(BaseModel):
    id: str
    mode: str
    direction: str
    purpose: str
    status: str
    created_at: datetime
    finished_at: datetime | None
    is_offline: bool
    offline_retired: bool


class AdminTrainingPage(BaseModel):
    items: list[AdminTrainingRow]
    next_offset: int | None


class AdminTrainingDetail(BaseModel):
    session: AdminTrainingRow
    summary: SessionSummaryOut


class AdminTrainingFinishIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm: StrictBool

    @field_validator("confirm")
    @classmethod
    def require_confirmation(cls, value: bool) -> bool:
        if not value:
            raise ValueError("finish must be confirmed")
        return value


def _session_row(session: TrainingSession) -> AdminTrainingRow:
    return AdminTrainingRow(
        id=session.id,
        mode=session.mode,
        direction=session.direction,
        purpose=session.purpose,
        status=session.status,
        created_at=session.created_at.replace(tzinfo=UTC),
        finished_at=session.finished_at.replace(tzinfo=UTC) if session.finished_at else None,
        is_offline=session.is_offline,
        offline_retired=session.offline_retired_at is not None,
    )


def _require_no_query(request: Request) -> None:
    if request.query_params:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_admin_training_query")


async def _owned_session(db: Db, user_id: str, session_id: str) -> TrainingSession:
    session = await find_session(db, user_id, session_id)
    if session is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "session_not_found")
    return session


@router.get("")
async def list_sessions(
    user_id: str,
    query: Annotated[AdminTrainingQuery, Query()],
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminTrainingPage:
    async with admin_owner_scope(request, settings, db, user_id, resource="training"):
        sessions = await db.scalars(
            select(TrainingSession)
            .options(raiseload(TrainingSession.items))
            .where(TrainingSession.owner_id == user_id)
            .order_by(TrainingSession.created_at.desc(), TrainingSession.id)
            .offset(query.offset)
            .limit(query.limit + 1)
        )
        rows = sessions.all()
        return AdminTrainingPage(
            items=[_session_row(session) for session in rows[: query.limit]],
            next_offset=query.offset + query.limit if len(rows) > query.limit else None,
        )


@router.get("/{session_id}")
async def get_session(
    user_id: str, session_id: str, request: Request, settings: AppSettings, db: Db
) -> AdminTrainingDetail:
    async with admin_owner_scope(request, settings, db, user_id, resource="training"):
        _require_no_query(request)
        session = await _owned_session(db, user_id, session_id)
        return AdminTrainingDetail(
            session=_session_row(session), summary=await summarize_session(db, session)
        )


@router.post("/{session_id}/finish")
async def finish_session(
    user_id: str,
    session_id: str,
    body: AdminTrainingFinishIn,
    request: Request,
    settings: AppSettings,
    db: Db,
) -> AdminTrainingRow:
    async with admin_owner_scope(
        request, settings, db, user_id, resource="training", write=True
    ) as actor_id:
        _require_no_query(request)
        session = await _owned_session(db, user_id, session_id)
        if session.is_offline:
            raise HTTPException(status.HTTP_409_CONFLICT, "offline_session_protected")
        if session.status != "active":
            raise HTTPException(status.HTTP_409_CONFLICT, "session_not_active")
        await finish_active_session(db, user_id, session_id)
        db.add(AdminTrainingAudit(actor_id=actor_id, target_id=user_id, session_id=session_id))
        return _session_row(session)
