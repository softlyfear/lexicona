"""Add per-account AI translation access and offline retirement timestamps."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "6dd61caf5eb9"
down_revision: str | Sequence[str] | None = "13b2b760d06f"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CONSTRAINT = "admin_account_audit_action"
_TARGET_CONSTRAINT = "admin_account_audit_global_target"
_LEGACY = "'profile_update', 'password_reset', 'preferences_update'"
_OVERRIDES = "'ai_translation_grant', 'ai_translation_revoke', 'ai_translation_inherit'"
_DEFAULTS = "'ai_translation_default_on', 'ai_translation_default_off'"


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("ai_translation_override", sa.Boolean(), nullable=True),
    )
    op.create_table(
        "application_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "ai_translation_enabled", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
        sa.CheckConstraint("id = 1", name="application_settings_singleton"),
    )
    op.add_column(
        "training_sessions", sa.Column("offline_retired_at", sa.DateTime(), nullable=True)
    )
    with op.batch_alter_table("admin_account_audit") as batch:
        batch.drop_constraint(_CONSTRAINT, type_="check")
        batch.alter_column("action", existing_type=sa.String(18), type_=sa.String(26))
        batch.alter_column("target_id", existing_type=sa.String(32), nullable=True)
        batch.create_check_constraint(
            _CONSTRAINT, f"action IN ({_LEGACY}, {_OVERRIDES}, {_DEFAULTS})"
        )
        batch.create_check_constraint(
            _TARGET_CONSTRAINT, f"(target_id IS NULL) = (action IN ({_DEFAULTS}))"
        )


def downgrade() -> None:
    db = op.get_bind()
    if db.scalar(
        sa.text("SELECT 1 FROM admin_account_audit WHERE action LIKE 'ai_translation_%' LIMIT 1")
    ):
        raise RuntimeError("Cannot downgrade while AI translation audit events exist")
    if db.scalar(sa.text("SELECT 1 FROM users WHERE ai_translation_override IS NOT NULL LIMIT 1")):
        raise RuntimeError("Cannot downgrade while AI translation overrides exist")
    if db.scalar(sa.text("SELECT ai_translation_enabled FROM application_settings WHERE id = 1")):
        raise RuntimeError("Cannot downgrade while AI translations are enabled by default")
    if db.scalar(
        sa.text("SELECT 1 FROM training_sessions WHERE offline_retired_at IS NOT NULL LIMIT 1")
    ):
        raise RuntimeError("Cannot downgrade while retired offline tracks exist")
    with op.batch_alter_table("admin_account_audit") as batch:
        batch.drop_constraint(_CONSTRAINT, type_="check")
        batch.drop_constraint(_TARGET_CONSTRAINT, type_="check")
        batch.alter_column("action", existing_type=sa.String(26), type_=sa.String(18))
        batch.alter_column("target_id", existing_type=sa.String(32), nullable=False)
        batch.create_check_constraint(_CONSTRAINT, f"action IN ({_LEGACY})")
    with op.batch_alter_table("training_sessions") as batch:
        batch.drop_column("offline_retired_at")
    with op.batch_alter_table("users") as batch:
        batch.drop_column("ai_translation_override")
    op.drop_table("application_settings")
