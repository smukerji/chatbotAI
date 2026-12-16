"""conversation summaries and open items

Revision ID: 0004_summaries
Revises: 0003_customers
Create Date: 2026-12-16 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0004_summaries'
down_revision: Union[str, Sequence[str], None] = '0003_customers'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('customer_sessions', sa.Column('summary', sa.Text(), nullable=False, server_default=''))
    op.add_column('customer_sessions', sa.Column('summary_at', sa.DateTime(), nullable=True))
    op.add_column('customer_sessions', sa.Column('summarized_upto', sa.DateTime(), nullable=True))
    op.add_column('customer_notes', sa.Column('resolved_at', sa.DateTime(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('customer_notes', 'resolved_at')
    op.drop_column('customer_sessions', 'summarized_upto')
    op.drop_column('customer_sessions', 'summary_at')
    op.drop_column('customer_sessions', 'summary')
