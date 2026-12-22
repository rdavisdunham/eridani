"""Add remotea machine-bound devices, pairings, and wanted devices tables."""

import sqlalchemy as sa
from alembic import op

revision = "0068_remotea_devices"
down_revision = "0067_retire_glass_message_keys"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "remotea_devices",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(100), nullable=False),
        sa.Column("account_id", sa.String(100), sa.ForeignKey("user_accounts.id"), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("machine_id", sa.String(120), nullable=True),
        sa.Column("tailscale_node_id", sa.String(120), nullable=True),
        sa.Column("tailscale_dns_name", sa.String(255), nullable=True),
        sa.Column("port", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_remotea_devices_owner_id", "remotea_devices", ["owner_id"])
    op.create_index("ix_remotea_devices_account_id", "remotea_devices", ["account_id"])
    op.create_index("ix_remotea_devices_owner_tailscale", "remotea_devices", ["owner_id", "tailscale_node_id"])

    op.create_table(
        "remotea_pairings",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("device_code_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("user_code", sa.String(16), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("machine_id", sa.String(120), nullable=True),
        sa.Column("tailscale_node_id", sa.String(120), nullable=True),
        sa.Column("tailscale_dns_name", sa.String(255), nullable=True),
        sa.Column("port", sa.Integer(), nullable=True),
        sa.Column("client_ip", sa.String(64), nullable=True),
        sa.Column("status", sa.String(20), nullable=False, server_default="pending"),
        sa.Column("owner_id", sa.String(100), nullable=True),
        sa.Column("account_id", sa.String(100), nullable=True),
        sa.Column("device_id", sa.String(36), sa.ForeignKey("remotea_devices.id", ondelete="SET NULL"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("approved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("collected_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_remotea_pairings_user_code", "remotea_pairings", ["user_code"])

    op.create_table(
        "remotea_wanted_devices",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(100), nullable=False),
        sa.Column("host_id", sa.String(36), sa.ForeignKey("agent_hosts.id", ondelete="SET NULL"), nullable=True),
        sa.Column("tailscale_node_id", sa.String(120), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("tailscale_dns_name", sa.String(255), nullable=True),
        sa.Column("first_seen_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("dismissed_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("owner_id", "tailscale_node_id", name="uq_remotea_wanted_owner_node"),
    )
    op.create_index("ix_remotea_wanted_devices_owner_id", "remotea_wanted_devices", ["owner_id"])

    op.add_column(
        "bot_credentials",
        sa.Column("device_id", sa.String(36), sa.ForeignKey("remotea_devices.id", ondelete="SET NULL"), nullable=True),
    )
    op.create_index("ix_bot_credentials_device_id", "bot_credentials", ["device_id"])


def downgrade():
    op.drop_index("ix_bot_credentials_device_id", table_name="bot_credentials")
    op.drop_column("bot_credentials", "device_id")
    op.drop_index("ix_remotea_wanted_devices_owner_id", table_name="remotea_wanted_devices")
    op.drop_table("remotea_wanted_devices")
    op.drop_index("ix_remotea_pairings_user_code", table_name="remotea_pairings")
    op.drop_table("remotea_pairings")
    op.drop_index("ix_remotea_devices_owner_tailscale", table_name="remotea_devices")
    op.drop_index("ix_remotea_devices_account_id", table_name="remotea_devices")
    op.drop_index("ix_remotea_devices_owner_id", table_name="remotea_devices")
    op.drop_table("remotea_devices")
