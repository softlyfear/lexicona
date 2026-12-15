import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Self

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, model_validator
from sqlalchemy import delete, select, text, update
from sqlalchemy.exc import OperationalError, SQLAlchemyError

from lexicona.application.accounts import AI_TRANSLATION_DEFAULT, AI_TRANSLATION_ENABLED
from lexicona.application.tags import owns_tags
from lexicona.domain.progress import Difficulty
from lexicona.infrastructure.models import AdminAccountAudit, ApplicationSettings, AuthSession, User
from lexicona.infrastructure.security import hash_password_limited
from lexicona.interfaces.http.account_inputs import AdminPasswordResetIn
from lexicona.interfaces.http.deps import AppSettings, Auth, CurrentAuth, Db, Vault, current_auth
from lexicona.interfaces.http.preauth import check_origin
from lexicona.interfaces.http.preferences import (
    PREFERENCE_FIELDS,
    AccountPreferences,
    PreferenceChanges,
    preference_document,
    public_preferences,
)

router = APIRouter(prefix="/admin/users", tags=["admin"])

_ACCOUNT_COLUMNS = (
    User.id,
    User.login,
    User.display_name,
    User.is_admin,
    User.is_blocked,
    AI_TRANSLATION_ENABLED,
    User.ai_translation_override,
    User.difficulty,
)


class AccountOut(BaseModel):
    id: str
    login: str
    display_name: str | None
    is_admin: bool
    is_blocked: bool
    ai_translation_enabled: bool
    ai_translation_override: bool | None
    difficulty: Difficulty


class BlockIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_blocked: StrictBool


class AiTranslationDefaultIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ai_translation_enabled: StrictBool


class AiTranslationDefaultOut(BaseModel):
    ai_translation_enabled: bool


class AiTranslationOverrideIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ai_translation_override: StrictBool | None


class ProfileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: (
        Annotated[
            str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=80)
        ]
        | None
    ) = None
    difficulty: Difficulty | None = None

    @model_validator(mode="after")
    def has_change(self) -> Self:
        if not self.model_fields_set:
            raise ValueError("nothing to update")
        if "difficulty" in self.model_fields_set and self.difficulty is None:
            raise ValueError("invalid difficulty")
        return self


class PreferencesIn(PreferenceChanges):
    revision: Annotated[int, Field(ge=0, strict=True)]

    @model_validator(mode="after")
    def has_change(self) -> Self:
        if not self.model_fields_set & PREFERENCE_FIELDS:
            raise ValueError("nothing to update")
        return self


class PreferencesOut(BaseModel):
    revision: int
    preferences: AccountPreferences


class AdminUserPasswordOut(BaseModel):
    password: str | None = Field(repr=False)


async def require_admin(auth: CurrentAuth) -> None:
    if not auth.user.is_admin:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "admin_required")


async def _account(db: Db, user_id: str) -> AccountOut:
    rows = await db.execute(select(*_ACCOUNT_COLUMNS).where(User.id == user_id))
    row = rows.mappings().one_or_none()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user_not_found")
    return AccountOut.model_validate(row)


async def _stored_preferences(db: Db, user_id: str) -> tuple[int, object]:
    rows = await db.execute(
        select(User.preferences_revision, User.preferences).where(User.id == user_id)
    )
    row = rows.one_or_none()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user_not_found")
    revision, document = row
    return revision, document


async def _require_reset_target(db: Db, user_id: str, actor_id: str) -> None:
    is_admin = await db.scalar(select(User.is_admin).where(User.id == user_id))
    if is_admin is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user_not_found")
    if user_id == actor_id or is_admin:
        raise HTTPException(status.HTTP_409_CONFLICT, "admin_protected")


@asynccontextmanager
async def _account_write(request: Request, db: Db) -> AsyncIterator[Auth]:
    try:
        # Drop the preflight read and re-authorize under the actual write lock.
        await db.rollback()
        await db.execute(text("BEGIN IMMEDIATE"))
        auth = await current_auth(request, db)
        await require_admin(auth)
        yield auth
        await db.commit()
    except SQLAlchemyError as error:
        if isinstance(error, OperationalError):
            code = getattr(error.orig, "sqlite_errorcode", 0) & 0xFF
            if code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "database_busy") from None
        # SQLAlchemy errors can contain private values in bound parameters.
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "admin_account_database_error"
        ) from None
    finally:
        if db.in_transaction():
            await db.rollback()


@router.get("")
async def list_accounts(request: Request, db: Db) -> list[AccountOut]:
    # SQLite's legacy transaction mode does not start a transaction for SELECTs.
    # Authorize and project accounts from one snapshot without locking writers.
    await db.execute(text("BEGIN DEFERRED"))
    await require_admin(await current_auth(request, db))
    rows = await db.execute(select(*_ACCOUNT_COLUMNS).order_by(User.login))
    return [AccountOut.model_validate(row) for row in rows.mappings()]


@router.patch("/{user_id}", dependencies=[Depends(require_admin)])
async def set_blocked(
    user_id: str, body: BlockIn, request: Request, settings: AppSettings, db: Db
) -> AccountOut:
    check_origin(request, settings)
    # Discard the authorization read before taking the write lock. Recheck while
    # holding it so revocation or role changes cannot slip in before the write.
    await db.rollback()
    await db.execute(text("BEGIN IMMEDIATE"))
    await require_admin(await current_auth(request, db))

    account = await _account(db, user_id)
    if account.is_admin:
        raise HTTPException(status.HTTP_409_CONFLICT, "admin_protected")

    await db.execute(update(User).where(User.id == user_id).values(is_blocked=body.is_blocked))
    if body.is_blocked:
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    await db.commit()
    account.is_blocked = body.is_blocked
    return account


@router.patch("/{user_id}/profile", dependencies=[Depends(require_admin)])
async def update_profile(
    user_id: str, body: ProfileIn, request: Request, settings: AppSettings, db: Db
) -> AccountOut:
    check_origin(request, settings)
    async with _account_write(request, db) as auth:
        account = await _account(db, user_id)
        values: dict[str, object] = {}
        if "display_name" in body.model_fields_set:
            account.display_name = body.display_name
            values["display_name"] = body.display_name
        if body.difficulty is not None:
            account.difficulty = body.difficulty
            values["difficulty"] = body.difficulty
        await db.execute(update(User).where(User.id == user_id).values(**values))
        db.add(AdminAccountAudit(actor_id=auth.user.id, target_id=user_id, action="profile_update"))
    return account


@router.get("/defaults/ai-translation")
async def read_ai_translation_default(request: Request, db: Db) -> AiTranslationDefaultOut:
    await db.execute(text("BEGIN DEFERRED"))
    await require_admin(await current_auth(request, db))
    return AiTranslationDefaultOut(
        ai_translation_enabled=bool(await db.scalar(AI_TRANSLATION_DEFAULT))
    )


@router.patch("/defaults/ai-translation", dependencies=[Depends(require_admin)])
async def set_ai_translation_default(
    body: AiTranslationDefaultIn, request: Request, settings: AppSettings, db: Db
) -> AiTranslationDefaultOut:
    check_origin(request, settings)
    async with _account_write(request, db) as auth:
        defaults = await db.get(ApplicationSettings, 1)
        enabled = body.ai_translation_enabled
        current = defaults.ai_translation_enabled if defaults is not None else False
        if current != enabled:
            if defaults is None:
                db.add(ApplicationSettings(id=1, ai_translation_enabled=enabled))
            else:
                defaults.ai_translation_enabled = enabled
            db.add(
                AdminAccountAudit(
                    actor_id=auth.user.id,
                    target_id=None,
                    action="ai_translation_default_on" if enabled else "ai_translation_default_off",
                )
            )
    return AiTranslationDefaultOut(ai_translation_enabled=enabled)


@router.patch("/{user_id}/ai-translation", dependencies=[Depends(require_admin)])
async def set_ai_translation_override(
    user_id: str, body: AiTranslationOverrideIn, request: Request, settings: AppSettings, db: Db
) -> AccountOut:
    check_origin(request, settings)
    async with _account_write(request, db) as auth:
        account = await _account(db, user_id)
        override = body.ai_translation_override
        if account.ai_translation_override != override:
            await db.execute(
                update(User).where(User.id == user_id).values(ai_translation_override=override)
            )
            if override is None:
                action = "ai_translation_inherit"
            else:
                action = "ai_translation_grant" if override else "ai_translation_revoke"
            db.add(
                AdminAccountAudit(
                    actor_id=auth.user.id,
                    target_id=user_id,
                    action=action,
                )
            )
            account = await _account(db, user_id)
    return account


@router.get("/{user_id}/preferences")
async def read_preferences(user_id: str, request: Request, db: Db) -> PreferencesOut:
    await db.execute(text("BEGIN DEFERRED"))
    await require_admin(await current_auth(request, db))
    revision, stored = await _stored_preferences(db, user_id)
    return PreferencesOut(revision=revision, preferences=public_preferences(stored))


@router.patch("/{user_id}/preferences", dependencies=[Depends(require_admin)])
async def update_preferences(
    user_id: str, body: PreferencesIn, request: Request, settings: AppSettings, db: Db
) -> PreferencesOut:
    async with _account_write(request, db) as auth:
        check_origin(request, settings)
        revision, stored = await _stored_preferences(db, user_id)
        if revision != body.revision:
            raise HTTPException(status.HTTP_412_PRECONDITION_FAILED, "preferences_changed")
        if (
            body.training is not None
            and body.training.tag_ids
            and not await owns_tags(db, user_id, body.training.tag_ids)
        ):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "tag_not_found")

        document = body.apply_to(preference_document(stored))
        revision += 1
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(preferences=document or None, preferences_revision=revision)
        )
        db.add(
            AdminAccountAudit(actor_id=auth.user.id, target_id=user_id, action="preferences_update")
        )
        result = PreferencesOut(revision=revision, preferences=public_preferences(document))
    return result


@router.get("/{user_id}/password")
async def read_password(
    user_id: str, request: Request, db: Db, vault: Vault
) -> AdminUserPasswordOut:
    # Authorize and read the stored copy from one snapshot without locking writers.
    await db.execute(text("BEGIN DEFERRED"))
    auth = await current_auth(request, db)
    await require_admin(auth)
    await _require_reset_target(db, user_id, auth.user.id)
    cipher = await db.scalar(select(User.password_cipher).where(User.id == user_id))
    return AdminUserPasswordOut(password=vault.decrypt(cipher))


@router.post(
    "/{user_id}/password",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    dependencies=[Depends(require_admin)],
)
async def reset_password(
    user_id: str,
    body: AdminPasswordResetIn,
    request: Request,
    settings: AppSettings,
    auth: CurrentAuth,
    db: Db,
    vault: Vault,
) -> Response:
    check_origin(request, settings)
    actor_id = auth.user.id
    old_hash = auth.user.password_hash
    await _require_reset_target(db, user_id, actor_id)
    await db.rollback()

    new_hash = await hash_password_limited(body.new_password)
    new_cipher = vault.encrypt(body.new_password)

    async with _account_write(request, db) as live:
        if live.user.id != actor_id or live.user.password_hash != old_hash:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not_authenticated")
        await _require_reset_target(db, user_id, actor_id)
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(password_hash=new_hash, password_cipher=new_cipher)
        )
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
        db.add(AdminAccountAudit(actor_id=actor_id, target_id=user_id, action="password_reset"))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
