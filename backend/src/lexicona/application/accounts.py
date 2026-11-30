from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.infrastructure.models import User


async def lookup_login(db: AsyncSession, login: str) -> User | None:
    user = await db.scalar(select(User).where(User.login == login))
    if user is not None or not login.isascii() or login == login.lower():
        return user
    return await db.scalar(
        select(User).where(User.login == login.lower(), User.login_case_insensitive)
    )


async def _login_taken(db: AsyncSession, login: str, *, case_insensitive: bool) -> bool:
    # Both account-creation paths call this inside an IMMEDIATE transaction, so
    # concurrent HTTP and CLI writers cannot each claim the other account's login.
    # SQLite lower()/NOCASE only handle ASCII, unlike legacy usernames.
    folded = login.casefold()
    existing = await db.execute(select(User.login, User.login_case_insensitive))
    return any(
        name == login or ((case_insensitive or insensitive) and name.casefold() == folded)
        for name, insensitive in existing
    )


async def create_account(
    db: AsyncSession,
    *,
    login: str,
    password_hash: str,
    display_name: str | None = None,
    is_admin: bool = False,
) -> bool:
    case_insensitive = display_name is not None
    await db.execute(text("BEGIN IMMEDIATE"))
    if await _login_taken(db, login, case_insensitive=case_insensitive):
        await db.rollback()
        return False
    db.add(
        User(
            login=login,
            password_hash=password_hash,
            display_name=display_name,
            login_case_insensitive=case_insensitive,
            is_admin=is_admin,
        )
    )
    await db.commit()
    return True
