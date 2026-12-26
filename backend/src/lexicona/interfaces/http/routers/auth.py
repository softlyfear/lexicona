import time
from collections import deque
from collections.abc import Awaitable, Callable
from datetime import timedelta
from typing import Annotated, Self

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import delete, insert, literal, select, text, update
from sqlalchemy.exc import OperationalError

from lexicona.application.accounts import ai_translation_enabled, create_account, lookup_login
from lexicona.application.tags import owns_tags
from lexicona.domain.progress import Difficulty
from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import AuthSession, User, new_id
from lexicona.infrastructure.security import (
    LoginThrottle,
    hash_password_limited,
    new_token,
    token_hash,
    verify_password_limited,
)
from lexicona.interfaces.http.account_inputs import ChangePasswordIn
from lexicona.interfaces.http.deps import (
    SESSION_COOKIE,
    AppSettings,
    CurrentAuth,
    Db,
    Vault,
    current_auth,
)
from lexicona.interfaces.http.preauth import (
    check_origin,
    clear_token,
    issue_token,
    require_registration_csrf,
)
from lexicona.interfaces.http.preferences import (
    PREFERENCE_FIELDS,
    AccountPreferences,
    PreferenceChanges,
    public_preferences,
    writable_document,
)

router = APIRouter(prefix="/auth", tags=["auth"])
throttle = LoginThrottle()
password_throttle = LoginThrottle()
# Tests hold this after a settings read and before the conditional write.
preference_write_gate: Callable[[], Awaitable[None]] | None = None
_PREFERENCE_ATTEMPTS = 8
_REGISTRATION_LIMIT = 12
_REGISTRATION_WINDOW = 60


class LoginIn(BaseModel):
    login: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class RegistrationIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    login: Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z0-9_]{3,32}$")]
    display_name: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)
    ]
    password: str = Field(min_length=12, max_length=128)


class RegistrationCsrfOut(BaseModel):
    csrf_token: str


class UserOut(BaseModel):
    id: str
    login: str
    is_admin: bool
    ai_translation_enabled: bool
    difficulty: Difficulty
    preferences: AccountPreferences


class SessionOut(BaseModel):
    user: UserOut
    csrf_token: str


class SettingsIn(PreferenceChanges):
    difficulty: Difficulty | None = None

    @model_validator(mode="after")
    def has_change(self) -> Self:
        if not self.model_fields_set:
            raise ValueError("nothing to update")
        if "difficulty" in self.model_fields_set and self.difficulty is None:
            raise ValueError("invalid difficulty")
        return self


async def _user_out(db: Db, user: User) -> UserOut:
    return UserOut(
        id=user.id,
        login=user.login,
        is_admin=user.is_admin,
        ai_translation_enabled=await ai_translation_enabled(db, user.id),
        difficulty=user.difficulty,
        preferences=public_preferences(user.preferences),
    )


async def _session_out(db: Db, user: User, csrf_token: str) -> SessionOut:
    return SessionOut(user=await _user_out(db, user), csrf_token=csrf_token)


def _set_session_cookie(response: Response, token: str, settings: AppSettings) -> None:
    lifetime = timedelta(days=settings.session_days)
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=int(lifetime.total_seconds()),
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )


def _clear_session_cookie(response: Response, settings: AppSettings) -> None:
    # Browsers ignore a deletion whose Secure/HttpOnly/SameSite/Path do not match
    # the cookie that login set. A leftover Secure cookie would keep being sent.
    response.delete_cookie(
        SESSION_COOKIE,
        path="/",
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
    )


@router.post("/login")
async def login(
    body: LoginIn, response: Response, db: Db, settings: AppSettings, vault: Vault
) -> SessionOut:
    user = await lookup_login(db, body.login)
    key = user.login if user is not None and user.login_case_insensitive else body.login
    if throttle.blocked(key):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too_many_attempts")
    active_user = user if user is not None and not user.is_blocked else None
    user_id = active_user.id if active_user else None
    verified_hash = active_user.password_hash if active_user else None
    # Do not hold a DB transaction or the event loop while Argon2 runs.
    await db.rollback()
    valid = await verify_password_limited(verified_hash, body.password)
    if not valid or user_id is None:
        throttle.fail(key)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid_credentials")

    token, csrf_token = new_token(), new_token()
    now = utcnow()
    await db.execute(
        delete(AuthSession).where(AuthSession.user_id == user_id, AuthSession.expires_at <= now)
    )
    inserted = await db.execute(
        insert(AuthSession).from_select(
            ["id", "user_id", "token_hash", "csrf_token", "created_at", "expires_at"],
            select(
                literal(new_id()),
                User.id,
                literal(token_hash(token)),
                literal(csrf_token),
                literal(now),
                literal(now + timedelta(days=settings.session_days)),
            ).where(User.id == user_id, User.password_hash == verified_hash, ~User.is_blocked),
        )
    )
    if inserted.rowcount != 1:  # type: ignore[attr-defined]
        await db.rollback()
        throttle.fail(key)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid_credentials")
    refreshed = await db.execute(
        update(User)
        .where(User.id == user_id, User.password_hash == verified_hash, ~User.is_blocked)
        .values(password_cipher=vault.encrypt(body.password))
    )
    if refreshed.rowcount != 1:  # type: ignore[attr-defined]
        await db.rollback()
        throttle.fail(key)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid_credentials")
    await db.commit()
    user = await db.scalar(select(User).where(User.id == user_id, ~User.is_blocked))
    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid_credentials")
    throttle.reset(key)
    _set_session_cookie(response, token, settings)
    return await _session_out(db, user, csrf_token)


@router.get("/csrf")
async def registration_csrf(
    request: Request, response: Response, settings: AppSettings
) -> RegistrationCsrfOut:
    check_origin(request, settings)
    return RegistrationCsrfOut(csrf_token=issue_token(response, settings))


@router.post(
    "/register",
    status_code=status.HTTP_201_CREATED,
    response_class=Response,
    dependencies=[Depends(require_registration_csrf)],
)
async def register(
    body: RegistrationIn, request: Request, db: Db, settings: AppSettings, vault: Vault
) -> Response:
    # One FIFO for the app, independent of login and proxy source addresses.
    # Check and append without awaiting, before Argon2 or a database write.
    attempts: deque[float] = request.app.state.registration_attempts
    now = time.monotonic()
    while attempts and attempts[0] <= now - _REGISTRATION_WINDOW:
        attempts.popleft()
    if len(attempts) >= _REGISTRATION_LIMIT:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too_many_attempts")
    attempts.append(now)

    password_hash = await hash_password_limited(body.password)
    password_cipher = vault.encrypt(body.password)
    if not await create_account(
        db,
        login=body.login.lower(),
        password_hash=password_hash,
        password_cipher=password_cipher,
        display_name=body.display_name,
    ):
        raise HTTPException(status.HTTP_409_CONFLICT, "login_taken")
    response = Response(status_code=status.HTTP_201_CREATED)
    clear_token(response, settings)
    return response


@router.post("/change-password")
async def change_password(
    body: ChangePasswordIn,
    response: Response,
    auth: CurrentAuth,
    db: Db,
    settings: AppSettings,
    vault: Vault,
) -> SessionOut:
    user_id = auth.user.id
    session_id = auth.session.id
    old_hash = auth.user.password_hash
    if password_throttle.blocked(user_id):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too_many_attempts")
    await db.rollback()
    if not await verify_password_limited(old_hash, body.current_password):
        password_throttle.fail(user_id)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid_current_password")
    new_hash = await hash_password_limited(body.new_password)
    new_cipher = vault.encrypt(body.new_password)
    valid_session = (
        select(AuthSession.id)
        .where(
            AuthSession.id == session_id,
            AuthSession.user_id == user_id,
            AuthSession.expires_at > utcnow(),
        )
        .exists()
    )
    changed = await db.execute(
        update(User)
        .where(User.id == user_id, User.password_hash == old_hash, valid_session)
        .values(password_hash=new_hash, password_cipher=new_cipher)
    )
    if changed.rowcount != 1:  # type: ignore[attr-defined]
        await db.rollback()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not_authenticated")
    await db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    token, csrf_token = new_token(), new_token()
    db.add(
        AuthSession(
            user_id=user_id,
            token_hash=token_hash(token),
            csrf_token=csrf_token,
            expires_at=utcnow() + timedelta(days=settings.session_days),
        )
    )
    await db.commit()
    user = await db.scalar(select(User).where(User.id == user_id))
    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not_authenticated")
    password_throttle.reset(user_id)
    _set_session_cookie(response, token, settings)
    return await _session_out(db, user, csrf_token)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(auth: CurrentAuth, response: Response, db: Db, settings: AppSettings) -> None:
    await db.execute(delete(AuthSession).where(AuthSession.id == auth.session.id))
    await db.commit()
    _clear_session_cookie(response, settings)


@router.get("/me")
async def me(auth: CurrentAuth, db: Db) -> SessionOut:
    return await _session_out(db, auth.user, auth.session.csrf_token)


@router.put("/settings")
async def update_settings(body: SettingsIn, request: Request, auth: CurrentAuth, db: Db) -> UserOut:
    fields = body.model_fields_set
    preference_write = bool(fields & PREFERENCE_FIELDS)
    tag_ids = body.training.tag_ids if body.training is not None else []
    for _attempt in range(_PREFERENCE_ATTEMPTS):
        await db.rollback()
        await db.refresh(auth.user)
        user_id = auth.user.id
        revision = auth.user.preferences_revision
        document = body.apply_to(writable_document(auth.user.preferences))
        # Release the read snapshot before waiting, then write only if it is unchanged.
        await db.rollback()
        gate = preference_write_gate
        if gate is not None:
            await gate()
        # A preference write must not store the difficulty it happened to read.
        # Difficulty-only saves do not bump preferences_revision.
        values: dict[str, object] = {}
        conditions = [User.id == user_id]
        if "difficulty" in fields and body.difficulty is not None:
            values["difficulty"] = body.difficulty
        if preference_write:
            values["preferences"] = document or None
            values["preferences_revision"] = revision + 1
            conditions.append(User.preferences_revision == revision)
        try:
            # Serialize each attempt with session revocation and tag deletion.
            await db.execute(text("BEGIN IMMEDIATE"))
            await current_auth(request, db)
            if tag_ids and not await owns_tags(db, user_id, tag_ids):
                raise HTTPException(status.HTTP_404_NOT_FOUND, "tag_not_found")
            result = await db.execute(update(User).where(*conditions).values(**values))
        except OperationalError:
            await db.rollback()
            continue
        if result.rowcount == 1:  # type: ignore[attr-defined]
            await db.commit()
            await db.refresh(auth.user)
            return await _user_out(db, auth.user)
        await db.rollback()
    raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "preference_conflict")
