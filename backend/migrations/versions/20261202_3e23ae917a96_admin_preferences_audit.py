"""Extend the account audit with preference edits."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "3e23ae917a96"
down_revision: str | Sequence[str] | None = "20a33d141ca2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CONSTRAINT = "admin_account_audit_action"
_PREVIOUS = "action IN ('profile_update', 'password_reset')"
_CURRENT = "action IN ('profile_update', 'password_reset', 'preferences_update')"


def upgrade() -> None:
    with op.batch_alter_table("admin_account_audit") as batch:
        batch.drop_constraint(_CONSTRAINT, type_="check")
        batch.alter_column("action", existing_type=sa.String(14), type_=sa.String(18))
        batch.create_check_constraint(_CONSTRAINT, _CURRENT)


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("SELECT 1 FROM admin_account_audit WHERE action = 'preferences_update' LIMIT 1")
    ):
        raise RuntimeError("Cannot downgrade while admin preferences audit events exist")
    with op.batch_alter_table("admin_account_audit") as batch:
        batch.drop_constraint(_CONSTRAINT, type_="check")
        batch.alter_column("action", existing_type=sa.String(18), type_=sa.String(14))
        batch.create_check_constraint(_CONSTRAINT, _PREVIOUS)
