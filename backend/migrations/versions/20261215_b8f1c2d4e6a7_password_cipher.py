"""Store encrypted recoverable password copies for administrators."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "b8f1c2d4e6a7"
down_revision: str | Sequence[str] | None = "6dd61caf5eb9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("users", sa.Column("password_cipher", sa.Text(), nullable=True))


def downgrade() -> None:
    stored = op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM users "
            "WHERE password_cipher IS NOT NULL AND password_cipher <> '' LIMIT 1"
        )
    )
    if stored:
        raise RuntimeError("Cannot downgrade while password copies (users.password_cipher) exist")
    op.drop_column("users", "password_cipher")
