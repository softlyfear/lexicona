from sqlalchemy import false, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.infrastructure.models import ApplicationSettings, User

AI_TRANSLATION_DEFAULT = select(ApplicationSettings.ai_translation_enabled).where(
    ApplicationSettings.id == 1
)
AI_TRANSLATION_ENABLED = func.coalesce(
    User.ai_translation_override, AI_TRANSLATION_DEFAULT.scalar_subquery(), false()
).label("ai_translation_enabled")


async def ai_translation_enabled(db: AsyncSession, user_id: str) -> bool:
    return bool(await db.scalar(select(AI_TRANSLATION_ENABLED).where(User.id == user_id)))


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
    password_cipher: str | None = None,
    display_name: str | None = None,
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
            password_cipher=password_cipher,
            display_name=display_name,
            login_case_insensitive=case_insensitive,
        )
    )
    await db.commit()
    return True
