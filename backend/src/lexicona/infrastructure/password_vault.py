import contextlib
import os
import tempfile
from pathlib import Path

from cryptography.fernet import Fernet
from sqlalchemy.engine import make_url

from lexicona.config import Settings

_KEY_FILENAME = ".password-view-key"


def _key_path(database_url: str) -> Path:
    database = make_url(database_url).database
    if database and database != ":memory:":
        return Path(database).parent / _KEY_FILENAME
    return Path.cwd() / _KEY_FILENAME


def _verify_key(key: bytes | str) -> None:
    try:
        Fernet(key)
    except TypeError, ValueError:
        # Never include the configured key material in startup errors.
        raise ValueError("Invalid password view key") from None


def _read_key_file(path: Path) -> bytes:
    key = path.read_bytes().strip()
    _verify_key(key)
    with contextlib.suppress(OSError):
        path.chmod(0o600)
    return key


def _load_or_create_key(path: Path) -> bytes:
    try:
        return _read_key_file(path)
    except FileNotFoundError:
        pass

    path.parent.mkdir(parents=True, exist_ok=True)
    key = Fernet.generate_key()
    fd, temp_name = tempfile.mkstemp(prefix=".password-view-key-", dir=path.parent)
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(key)
            file.flush()
            os.fsync(file.fileno())
        with contextlib.suppress(OSError):
            temp_path.chmod(0o600)
        try:
            # Hard-linking a fully written file publishes it atomically without
            # replacing a key another process created concurrently.
            os.link(temp_path, path)
        except FileExistsError:
            pass
        except OSError:
            # Filesystems without hard links still get an exclusive create.
            try:
                exclusive = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                pass
            else:
                with os.fdopen(exclusive, "wb") as file:
                    file.write(key)
                    file.flush()
                    os.fsync(file.fileno())
    finally:
        with contextlib.suppress(FileNotFoundError):
            temp_path.unlink()
    return _read_key_file(path)


class PasswordVault:
    """Reversible password copies for the administrator-only password view."""

    def __init__(self, key: bytes | str) -> None:
        _verify_key(key)
        self._fernet = Fernet(key)

    @classmethod
    def from_settings(cls, settings: Settings) -> PasswordVault:
        if settings.password_view_key is not None:
            return cls(settings.password_view_key.get_secret_value().strip())
        return cls(_load_or_create_key(_key_path(settings.database_url)))

    def encrypt(self, password: str) -> str:
        return self._fernet.encrypt(password.encode()).decode("ascii")

    def decrypt(self, token: str | None) -> str | None:
        if not token:
            return None
        try:
            return self._fernet.decrypt(token.encode("ascii")).decode()
        except Exception:
            # Corrupt or foreign tokens are simply an unavailable copy.
            return None
