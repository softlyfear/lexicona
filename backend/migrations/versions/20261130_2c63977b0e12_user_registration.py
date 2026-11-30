"""Add display names and opt-in case-insensitive login for registered accounts."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "2c63977b0e12"
down_revision: str | Sequence[str] | None = "965bd6296312"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("users", sa.Column("display_name", sa.String(80), nullable=True))
    op.add_column(
        "users",
        sa.Column(
            "login_case_insensitive", sa.Boolean(), server_default=sa.false(), nullable=False
        ),
    )


def downgrade() -> None:
    registered = op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM users WHERE login_case_insensitive OR display_name IS NOT NULL LIMIT 1"
        )
    )
    if registered:
        raise RuntimeError("Cannot downgrade while registered users exist")
    op.drop_column("users", "login_case_insensitive")
    op.drop_column("users", "display_name")
