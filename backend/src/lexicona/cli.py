import argparse
import asyncio
import getpass
import sys

from sqlalchemy import delete, select, text, update
from sqlalchemy.exc import OperationalError

from lexicona.application.accounts import create_account
from lexicona.config import Settings
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.models import AuthSession, User
from lexicona.infrastructure.password_vault import PasswordVault
from lexicona.infrastructure.security import hash_password

MIN_PASSWORD_LENGTH = 12
MAX_PASSWORD_LENGTH = 128
MAX_LOGIN_LENGTH = 64


def _read_password() -> str:
    password = getpass.getpass("Password: ")
    if len(password) < MIN_PASSWORD_LENGTH:
        sys.exit(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.")
    if len(password) > MAX_PASSWORD_LENGTH:
        sys.exit(f"Password must be at most {MAX_PASSWORD_LENGTH} characters.")
    if getpass.getpass("Repeat: ") != password:
        sys.exit("Passwords do not match.")
    return password


async def _run(args: argparse.Namespace, database: Database) -> str:
    async with database.sessions() as db:
        if args.command == "list-users":
            users = await db.scalars(select(User).order_by(User.login))
            return "\n".join(f"{u.login}{' (admin)' if u.is_admin else ''}" for u in users)

        if args.command == "create-user":
            if not await create_account(
                db,
                login=args.login,
                password_hash=args.password_hash,
                password_cipher=getattr(args, "password_cipher", None),
            ):
                sys.exit(f"User {args.login!r} already exists.")
            return f"Created {args.login!r}."

        if args.command == "set-admin":
            await db.execute(text("BEGIN IMMEDIATE"))
            target = (
                await db.execute(select(User.id, User.is_blocked).where(User.login == args.login))
            ).one_or_none()
            if target is None:
                sys.exit(f"User {args.login!r} not found.")
            if target.is_blocked:
                sys.exit(f"User {args.login!r} is blocked.")
            await db.execute(update(User).where(User.is_admin).values(is_admin=False))
            await db.execute(update(User).where(User.id == target.id).values(is_admin=True))
            await db.commit()
            return f"Set {args.login!r} as the only administrator."

        user = await db.scalar(select(User).where(User.login == args.login))
        if user is None:
            sys.exit(f"User {args.login!r} not found.")
        user.password_hash = args.password_hash
        user.password_cipher = getattr(args, "password_cipher", None)
        # A new password logs the user out everywhere.
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
        await db.commit()
        return f"Password updated for {args.login!r}."


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="lexicona-admin")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("create-user").add_argument("login")
    commands.add_parser("set-password").add_argument("login")
    commands.add_parser("set-admin").add_argument("login")
    commands.add_parser("list-users")
    args = parser.parse_args(argv)

    if args.command != "list-users" and not 1 <= len(args.login) <= MAX_LOGIN_LENGTH:
        sys.exit(f"Login must be 1 to {MAX_LOGIN_LENGTH} characters.")
    settings = Settings()
    if args.command in {"create-user", "set-password"}:
        password = _read_password()
        args.password_hash = hash_password(password)
        args.password_cipher = PasswordVault.from_settings(settings).encrypt(password)

    async def run() -> str:
        database = Database(settings.database_url)
        try:
            return await _run(args, database)
        except OperationalError:
            print(
                "Database schema is missing or outdated. Run `uv run alembic upgrade head` first.",
                file=sys.stderr,
            )
            raise SystemExit(1) from None
        finally:
            await database.dispose()

    print(asyncio.run(run()))
