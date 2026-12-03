"""Track manual score changes for admin progress preconditions."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "13b2b760d06f"
down_revision: str | Sequence[str] | None = "25e8a3512afa"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "words",
        sa.Column(
            "manual_score_revision", sa.Integer(), server_default=sa.text("0"), nullable=False
        ),
    )


def downgrade() -> None:
    op.drop_column("words", "manual_score_revision")
