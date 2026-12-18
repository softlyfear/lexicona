"""Store optional verb forms and snapshot their expected answers."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "4e6d9f8c217a"
down_revision: str | Sequence[str] | None = "b8f1c2d4e6a7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("words", sa.Column("verb_forms", sa.JSON(), nullable=True))
    op.add_column("training_items", sa.Column("expected_verb_forms", sa.JSON(), nullable=True))


def downgrade() -> None:
    stored = op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM words WHERE verb_forms IS NOT NULL "
            "UNION ALL SELECT 1 FROM training_items WHERE expected_verb_forms IS NOT NULL LIMIT 1"
        )
    )
    if stored:
        raise RuntimeError("Cannot downgrade while saved verb forms or their snapshots exist")
    op.drop_column("training_items", "expected_verb_forms")
    op.drop_column("words", "verb_forms")
