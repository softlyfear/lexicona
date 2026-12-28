"""Version training item snapshots independently of their words."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c69429f8340e"
down_revision: str | Sequence[str] | None = "25b7f59c3e41"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("training_items") as batch:
        batch.add_column(
            sa.Column(
                "snapshot_revision", sa.Integer(), nullable=False, server_default=sa.text("0")
            )
        )


def downgrade() -> None:
    with op.batch_alter_table("training_items") as batch:
        batch.drop_column("snapshot_revision")
