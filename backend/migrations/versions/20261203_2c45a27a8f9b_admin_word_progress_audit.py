"""Add a content-free admin word progress reset audit."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "2c45a27a8f9b"
down_revision: str | Sequence[str] | None = "597a69e52db7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "admin_word_progress_audit",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("actor_id", sa.String(32), nullable=False),
        sa.Column("target_id", sa.String(32), nullable=False),
        sa.Column("word_id", sa.String(32), nullable=False),
        sa.Column("action", sa.String(5), nullable=False),
        sa.CheckConstraint("action = 'reset'", name="admin_word_progress_audit_action"),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM admin_word_progress_audit LIMIT 1")):
        raise RuntimeError("Cannot downgrade while admin word progress audit events exist")
    op.drop_table("admin_word_progress_audit")
