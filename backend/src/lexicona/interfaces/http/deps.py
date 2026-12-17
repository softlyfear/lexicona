import secrets
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.config import Settings
from lexicona.infrastructure.db import Database, utcnow
from lexicona.infrastructure.models import AuthSession, User
from lexicona.infrastructure.password_vault import PasswordVault
from lexicona.infrastructure.security import token_hash

SESSION_COOKIE = "lexicona_session"
CSRF_HEADER = "X-CSRF-Token"
_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def get_settings(request: Request) -> Settings:
    settings: Settings = request.app.state.settings
    return settings


async def get_db(request: Request) -> AsyncIterator[AsyncSession]:
    database: Database = request.app.state.db
    async for session in database.session():
        yield session


def get_password_vault(request: Request) -> PasswordVault:
    vault: PasswordVault = request.app.state.password_vault
    return vault


Db = Annotated[AsyncSession, Depends(get_db)]
AppSettings = Annotated[Settings, Depends(get_settings)]
Vault = Annotated[PasswordVault, Depends(get_password_vault)]


@dataclass(frozen=True, slots=True)
class Auth:
    user: User
    session: AuthSession


def require_csrf(csrf: str, session: AuthSession) -> None:
    if not csrf.isascii() or not secrets.compare_digest(csrf, session.csrf_token):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "csrf_failed")


async def current_auth(request: Request, db: Db) -> Auth:
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        session = await db.scalar(
            select(AuthSession).where(
                AuthSession.token_hash == token_hash(token),
                AuthSession.expires_at > utcnow(),
            )
        )
        if session is not None and not session.user.is_blocked:
            if request.method not in _SAFE_METHODS:
                require_csrf(request.headers.get(CSRF_HEADER, ""), session)
            return Auth(user=session.user, session=session)
    raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not_authenticated")


CurrentAuth = Annotated[Auth, Depends(current_auth)]
