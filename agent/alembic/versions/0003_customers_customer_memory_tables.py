"""customer memory tables

Revision ID: 0003_customers
Revises: 0002_takeover
Create Date: 2026-12-14 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0003_customers'
down_revision: Union[str, Sequence[str], None] = '0002_takeover'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        'customers',
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('domain_id', sa.String(), nullable=False),
        sa.Column('display_name', sa.String(length=255), nullable=False, server_default=''),
        sa.Column('tags', sa.JSON(), nullable=False),
        sa.Column('summary', sa.Text(), nullable=False, server_default=''),
        sa.Column('merged_into_id', sa.String(length=36), nullable=True),
        sa.Column('first_seen_at', sa.DateTime(), nullable=False),
        sa.Column('last_seen_at', sa.DateTime(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(['domain_id'], ['domains.id'], name=op.f('fk_customers_domain_id_domains'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['merged_into_id'], ['customers.id'], name=op.f('fk_customers_merged_into_id_customers'), ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_customers')),
    )
    op.create_index(op.f('ix_customers_domain_id'), 'customers', ['domain_id'], unique=False)
    op.create_index(op.f('ix_customers_merged_into_id'), 'customers', ['merged_into_id'], unique=False)
    op.create_index(op.f('ix_customers_last_seen_at'), 'customers', ['last_seen_at'], unique=False)

    op.create_table(
        'customer_identities',
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('domain_id', sa.String(), nullable=False),
        sa.Column('customer_id', sa.String(length=36), nullable=False),
        sa.Column('kind', sa.String(length=16), nullable=False),
        sa.Column('value', sa.String(length=320), nullable=False),
        sa.Column('source', sa.String(length=64), nullable=False, server_default=''),
        sa.Column('verified', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(['customer_id'], ['customers.id'], name=op.f('fk_customer_identities_customer_id_customers'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['domain_id'], ['domains.id'], name=op.f('fk_customer_identities_domain_id_domains'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_customer_identities')),
        sa.UniqueConstraint('domain_id', 'kind', 'value', name='uq_customer_identity'),
    )
    op.create_index(op.f('ix_customer_identities_customer_id'), 'customer_identities', ['customer_id'], unique=False)
    op.create_index(op.f('ix_customer_identities_domain_id'), 'customer_identities', ['domain_id'], unique=False)

    op.create_table(
        'customer_merge_log',
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('domain_id', sa.String(), nullable=False),
        sa.Column('kept_id', sa.String(length=36), nullable=False),
        sa.Column('merged_id', sa.String(length=36), nullable=False),
        sa.Column('moved_identity_ids', sa.JSON(), nullable=False),
        sa.Column('merged_snapshot', sa.JSON(), nullable=False),
        sa.Column('reason', sa.String(length=255), nullable=False, server_default=''),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('undone_at', sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(['domain_id'], ['domains.id'], name=op.f('fk_customer_merge_log_domain_id_domains'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['kept_id'], ['customers.id'], name=op.f('fk_customer_merge_log_kept_id_customers'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['merged_id'], ['customers.id'], name=op.f('fk_customer_merge_log_merged_id_customers'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_customer_merge_log')),
    )
    op.create_index(op.f('ix_customer_merge_log_domain_id'), 'customer_merge_log', ['domain_id'], unique=False)
    op.create_index(op.f('ix_customer_merge_log_kept_id'), 'customer_merge_log', ['kept_id'], unique=False)
    op.create_index(op.f('ix_customer_merge_log_merged_id'), 'customer_merge_log', ['merged_id'], unique=False)

    op.create_table(
        'customer_sessions',
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('domain_id', sa.String(), nullable=False),
        sa.Column('customer_id', sa.String(length=36), nullable=False),
        sa.Column('session_id', sa.String(length=64), nullable=False),
        sa.Column('channel', sa.String(length=32), nullable=False, server_default=''),
        sa.Column('trusted', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('first_at', sa.DateTime(), nullable=False),
        sa.Column('last_at', sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(['customer_id'], ['customers.id'], name=op.f('fk_customer_sessions_customer_id_customers'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['domain_id'], ['domains.id'], name=op.f('fk_customer_sessions_domain_id_domains'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_customer_sessions')),
        sa.UniqueConstraint('session_id', name='uq_customer_session'),
    )
    op.create_index(op.f('ix_customer_sessions_customer_id'), 'customer_sessions', ['customer_id'], unique=False)
    op.create_index(op.f('ix_customer_sessions_domain_id'), 'customer_sessions', ['domain_id'], unique=False)

    op.create_table(
        'customer_notes',
        sa.Column('id', sa.String(length=36), nullable=False),
        sa.Column('domain_id', sa.String(), nullable=False),
        sa.Column('customer_id', sa.String(length=36), nullable=False),
        sa.Column('kind', sa.String(length=16), nullable=False),
        sa.Column('text', sa.String(length=500), nullable=False),
        sa.Column('source', sa.String(length=16), nullable=False, server_default='agent'),
        sa.Column('verified', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('session_id', sa.String(length=64), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(['customer_id'], ['customers.id'], name=op.f('fk_customer_notes_customer_id_customers'), ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['domain_id'], ['domains.id'], name=op.f('fk_customer_notes_domain_id_domains'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_customer_notes')),
    )
    op.create_index(op.f('ix_customer_notes_created_at'), 'customer_notes', ['created_at'], unique=False)
    op.create_index(op.f('ix_customer_notes_customer_id'), 'customer_notes', ['customer_id'], unique=False)
    op.create_index(op.f('ix_customer_notes_domain_id'), 'customer_notes', ['domain_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_customer_notes_domain_id'), table_name='customer_notes')
    op.drop_index(op.f('ix_customer_notes_customer_id'), table_name='customer_notes')
    op.drop_index(op.f('ix_customer_notes_created_at'), table_name='customer_notes')
    op.drop_table('customer_notes')
    op.drop_index(op.f('ix_customer_sessions_domain_id'), table_name='customer_sessions')
    op.drop_index(op.f('ix_customer_sessions_customer_id'), table_name='customer_sessions')
    op.drop_table('customer_sessions')
    op.drop_index(op.f('ix_customer_merge_log_merged_id'), table_name='customer_merge_log')
    op.drop_index(op.f('ix_customer_merge_log_kept_id'), table_name='customer_merge_log')
    op.drop_index(op.f('ix_customer_merge_log_domain_id'), table_name='customer_merge_log')
    op.drop_table('customer_merge_log')
    op.drop_index(op.f('ix_customer_identities_domain_id'), table_name='customer_identities')
    op.drop_index(op.f('ix_customer_identities_customer_id'), table_name='customer_identities')
    op.drop_table('customer_identities')
    op.drop_index(op.f('ix_customers_last_seen_at'), table_name='customers')
    op.drop_index(op.f('ix_customers_merged_into_id'), table_name='customers')
    op.drop_index(op.f('ix_customers_domain_id'), table_name='customers')
    op.drop_table('customers')
