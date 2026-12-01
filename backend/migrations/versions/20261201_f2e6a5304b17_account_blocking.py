"""Add account blocking without changing existing roles or sessions."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f2e6a5304b17"
down_revision: str | Sequence[str] | None = "2c63977b0e12"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users", sa.Column("is_blocked", sa.Boolean(), server_default=sa.false(), nullable=False)
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM users WHERE is_blocked LIMIT 1")):
        raise RuntimeError("Cannot downgrade while blocked accounts exist")
    op.drop_column("users", "is_blocked")
