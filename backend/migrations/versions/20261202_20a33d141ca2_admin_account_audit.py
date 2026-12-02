"""Add a content-free audit for admin account edits."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20a33d141ca2"
down_revision: str | Sequence[str] | None = "6efb9a31d472"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "admin_account_audit",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("actor_id", sa.String(32), nullable=False),
        sa.Column("target_id", sa.String(32), nullable=False),
        sa.Column("action", sa.String(14), nullable=False),
        sa.CheckConstraint(
            "action IN ('profile_update', 'password_reset')", name="admin_account_audit_action"
        ),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM admin_account_audit LIMIT 1")):
        raise RuntimeError("Cannot downgrade while admin account audit events exist")
    op.drop_table("admin_account_audit")
