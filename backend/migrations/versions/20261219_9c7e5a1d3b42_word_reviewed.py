"""Track words decided in the dictionary review mode."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "9c7e5a1d3b42"
down_revision: str | Sequence[str] | None = "4e6d9f8c217a"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("words") as batch:
        batch.add_column(
            sa.Column("is_reviewed", sa.Boolean(), nullable=False, server_default=sa.false())
        )


def downgrade() -> None:
    marked = op.get_bind().scalar(sa.text("SELECT count(*) FROM words WHERE is_reviewed"))
    if marked:
        raise RuntimeError("Cannot downgrade while reviewed words exist")
    with op.batch_alter_table("words") as batch:
        batch.drop_column("is_reviewed")
