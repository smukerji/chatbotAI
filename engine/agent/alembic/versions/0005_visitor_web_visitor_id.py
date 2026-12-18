"""website visitor id on customer sessions

Revision ID: 0005_visitor
Revises: 0004_summaries
Create Date: 2026-12-17 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0005_visitor'
down_revision: Union[str, Sequence[str], None] = '0004_summaries'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column(
        'customer_sessions', sa.Column('visitor', sa.String(length=64), nullable=False, server_default='')
    )
    op.create_index('ix_customer_sessions_visitor', 'customer_sessions', ['visitor'])


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index('ix_customer_sessions_visitor', table_name='customer_sessions')
    op.drop_column('customer_sessions', 'visitor')
