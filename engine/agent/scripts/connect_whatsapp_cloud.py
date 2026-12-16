"""Create (or refresh) the official Meta WhatsApp Cloud API connection for one domain.

Reads from the environment / agent/.env (never pass secrets on the command line):
  WHATSAPP_CLOUD_PHONE_NUMBER_ID   from Meta > WhatsApp > API Setup
  WHATSAPP_CLOUD_ACCESS_TOKEN      temporary (24h) or system-user token
  WHATSAPP_CLOUD_APP_SECRET        App settings > Basic (used by the API to check signatures)
  CHANNEL_WEBHOOK_BASE_URL         optional, the public https tunnel URL

Usage (cwd = agent/):
  python scripts/connect_whatsapp_cloud.py <domain>            create, or refresh the token
  python scripts/connect_whatsapp_cloud.py <domain> --show     print webhook URL + verify token

Prints the webhook path and the verify token to paste into Meta > WhatsApp > Configuration.
Never prints the access token or app secret.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import secrets
import selectors
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

from sqlalchemy import select  # noqa: E402

from src.channels.whatsapp.transport import WhatsAppCredential  # noqa: E402
from src.core.crypto import encrypt_credential  # noqa: E402
from src.core.db import get_sessionmaker  # noqa: E402
from src.models import ChannelConnection, Domain  # noqa: E402

WELCOME = "Hi! You're chatting with our assistant. Ask me anything."


def _required(name: str) -> str:
    value = os.environ.get(name, "").strip().strip('"').strip("'")
    if not value:
        raise SystemExit(f"{name} is not set. Add it to agent/.env (do not paste it in chat).")
    return value


async def main(domain: str, show_only: bool) -> None:
    async with get_sessionmaker()() as session:
        if (
            await session.execute(select(Domain).where(Domain.name == domain))
        ).scalar_one_or_none() is None:
            raise SystemExit(f"domain {domain!r} not found")
        connection = (
            await session.execute(
                select(ChannelConnection).where(
                    ChannelConnection.domain == domain,
                    ChannelConnection.provider == "whatsapp",
                    ChannelConnection.status != "disconnected",
                )
            )
        ).scalar_one_or_none()

        if not show_only:
            _required("WHATSAPP_CLOUD_APP_SECRET")  # the API needs it for signatures
            credential = WhatsAppCredential(
                transport="cloud",
                phone_number_id=_required("WHATSAPP_CLOUD_PHONE_NUMBER_ID"),
                access_token=_required("WHATSAPP_CLOUD_ACCESS_TOKEN"),
            ).to_token()
            phone_number_id = WhatsAppCredential.from_token(credential).phone_number_id
            owner = (
                await session.execute(
                    select(ChannelConnection).where(
                        ChannelConnection.provider_account_id == phone_number_id
                    )
                )
            ).scalar_one_or_none()
            if owner is not None and (connection is None or owner.id != connection.id):
                raise SystemExit(
                    f"this WhatsApp number is already connected to domain {owner.domain!r}; "
                    "disconnect it there first (one number = one business)"
                )
            config = {"display_name": "WhatsApp assistant", "welcome_message": WELCOME}
            if connection is None:
                connection = ChannelConnection(
                    domain=domain,
                    provider="whatsapp",
                    display_name="WhatsApp (Meta Cloud API)",
                    webhook_secret_encrypted=encrypt_credential(secrets.token_urlsafe(24)),
                    draft_config=config,
                    live_config=config,
                )
                session.add(connection)
                action = "created"
            else:
                action = "refreshed token for"
            connection.credential_encrypted = encrypt_credential(credential)
            connection.provider_account_id = phone_number_id
            connection.provider_identity = {
                "transport": "cloud",
                "phone_number_id": phone_number_id,
                "session_status": "connected",
            }
            connection.status = "verified"
            connection.enabled = True
            connection.draft_enabled = True
            connection.last_verified_at = datetime.utcnow()
            connection.last_error = ""
            await session.commit()
            print(f"{action} WhatsApp Cloud connection for domain {domain!r}")
        elif connection is None:
            raise SystemExit("no WhatsApp connection yet; run without --show first")

        path = "/api/v1/channel-webhooks/whatsapp-cloud"
        base = os.environ.get("CHANNEL_WEBHOOK_BASE_URL", "").rstrip("/")
        print("App-wide Callback URL :", (base + path) if base else f"<your https tunnel>{path}")
        print("Verify token          : WHATSAPP_CLOUD_VERIFY_TOKEN from agent/.env")
        print("(One URL serves every business; set it once per Meta app.)")
        print("Then in Meta: WhatsApp > Configuration > Webhook > Edit, paste both, Verify,")
        print("and subscribe to the 'messages' field.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("domain")
    parser.add_argument("--show", action="store_true")
    args = parser.parse_args()
    asyncio.run(
        main(args.domain, args.show),
        loop_factory=(
            (lambda: asyncio.SelectorEventLoop(selectors.SelectSelector()))
            if sys.platform == "win32"
            else None
        ),
    )
