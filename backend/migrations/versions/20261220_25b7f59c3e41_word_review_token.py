"""Track the latest review flag transition on each word."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "25b7f59c3e41"
down_revision: str | Sequence[str] | None = "9c7e5a1d3b42"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("words") as batch:
        batch.add_column(sa.Column("review_token", sa.String(32), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("words") as batch:
        batch.drop_column("review_token")
