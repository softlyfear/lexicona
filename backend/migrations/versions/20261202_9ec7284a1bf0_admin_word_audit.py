"""Add word edit revisions and an admin dictionary audit."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "9ec7284a1bf0"
down_revision: str | Sequence[str] | None = "f2e6a5304b17"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "words",
        sa.Column("edit_revision", sa.Integer(), server_default=sa.text("1"), nullable=False),
    )
    op.create_table(
        "admin_word_audit",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("actor_id", sa.String(32), nullable=False),
        sa.Column("target_id", sa.String(32), nullable=False),
        sa.Column("word_id", sa.String(32), nullable=False),
        sa.Column("action", sa.String(6), nullable=False),
        sa.CheckConstraint(
            "action IN ('create', 'update', 'delete')", name="admin_word_audit_action"
        ),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM admin_word_audit LIMIT 1")):
        raise RuntimeError("Cannot downgrade while admin word audit events exist")
    op.drop_table("admin_word_audit")
    op.drop_column("words", "edit_revision")
