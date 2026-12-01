from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, StrictBool
from sqlalchemy import delete, select, text, update

from lexicona.infrastructure.models import AuthSession, User
from lexicona.interfaces.http.deps import AppSettings, CurrentAuth, Db, current_auth
from lexicona.interfaces.http.preauth import check_origin

router = APIRouter(prefix="/admin/users", tags=["admin"])

_ACCOUNT_COLUMNS = (User.id, User.login, User.display_name, User.is_admin, User.is_blocked)


class AccountOut(BaseModel):
    id: str
    login: str
    display_name: str | None
    is_admin: bool
    is_blocked: bool


class BlockIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_blocked: StrictBool


async def require_admin(auth: CurrentAuth) -> None:
    if not auth.user.is_admin:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "admin_required")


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

    row = (
        (await db.execute(select(*_ACCOUNT_COLUMNS).where(User.id == user_id)))
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "user_not_found")
    account = AccountOut.model_validate(row)
    if account.is_admin:
        raise HTTPException(status.HTTP_409_CONFLICT, "admin_protected")

    await db.execute(update(User).where(User.id == user_id).values(is_blocked=body.is_blocked))
    if body.is_blocked:
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    await db.commit()
    account.is_blocked = body.is_blocked
    return account
