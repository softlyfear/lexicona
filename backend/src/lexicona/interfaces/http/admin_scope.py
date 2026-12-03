import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import HTTPException, Request, status
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError, SQLAlchemyError

from lexicona.infrastructure.models import User
from lexicona.interfaces.http.deps import AppSettings, Db, current_auth
from lexicona.interfaces.http.preauth import check_origin
from lexicona.interfaces.http.routers.admin import require_admin


@asynccontextmanager
async def admin_owner_scope(
    request: Request,
    settings: AppSettings,
    db: Db,
    user_id: str,
    *,
    resource: str,
    write: bool = False,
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
        yield auth.user.id
        if write:
            await db.commit()
    except SQLAlchemyError as error:
        if isinstance(error, OperationalError):
            code = getattr(error.orig, "sqlite_errorcode", 0) & 0xFF
            if code in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "database_busy") from None
        # SQLAlchemy errors can carry private values as bound parameters.
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, f"admin_{resource}_database_error"
        ) from None
    finally:
        if db.in_transaction():
            await db.rollback()
