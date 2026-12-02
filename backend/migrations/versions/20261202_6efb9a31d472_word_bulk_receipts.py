"""Persist expiring idempotency receipts for personal bulk word actions."""

from collections.abc import Sequence
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

revision: str = "6efb9a31d472"
down_revision: str | Sequence[str] | None = "9ec7284a1bf0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "word_bulk_receipts",
        sa.Column(
            "owner_id",
            sa.String(32),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("request_key", sa.String(32), primary_key=True),
        sa.Column("intent_digest", sa.String(64), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_word_bulk_receipts_expires_at", "word_bulk_receipts", ["expires_at"])


def downgrade() -> None:
    receipts = sa.table("word_bulk_receipts", sa.column("expires_at", sa.DateTime()))
    now = datetime.now(UTC).replace(tzinfo=None)
    if op.get_bind().scalar(sa.select(1).where(receipts.c.expires_at > now).limit(1)):
        raise RuntimeError("Cannot downgrade while unexpired word bulk receipts exist")
    op.drop_table("word_bulk_receipts")
