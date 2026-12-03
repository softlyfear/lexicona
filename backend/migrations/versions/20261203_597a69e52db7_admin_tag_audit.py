"""Add an admin tag audit without storing tag names."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "597a69e52db7"
down_revision: str | Sequence[str] | None = "3e23ae917a96"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "admin_tag_audit",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("actor_id", sa.String(32), nullable=False),
        sa.Column("target_id", sa.String(32), nullable=False),
        sa.Column("tag_id", sa.String(32), nullable=False),
        sa.Column("action", sa.String(6), nullable=False),
        sa.CheckConstraint(
            "action IN ('create', 'rename', 'delete')", name="admin_tag_audit_action"
        ),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM admin_tag_audit LIMIT 1")):
        raise RuntimeError("Cannot downgrade while admin tag audit events exist")
    op.drop_table("admin_tag_audit")
