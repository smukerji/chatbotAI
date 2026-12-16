#!/usr/bin/env python3
"""One-time bootstrap: creates the first super_admin user directly against
the database, bypassing the API (POST /admin/users requires an existing
super_admin, so there's no way to create the first one through the API
itself). Run once per environment, from apps/agent-harness:

    uv run python scripts/create_super_admin.py you@example.com

Prompts for a password (or pass --password, mainly for scripted/CI use).
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sqlalchemy import select

from src.core.db import get_sessionmaker
from src.core.security import hash_password
from src.models.user import User, UserRole


async def create_super_admin(email: str, password: str) -> None:
    async with get_sessionmaker()() as session:
        existing = await session.execute(select(User).where(User.email == email))
        if existing.scalar_one_or_none() is not None:
            print(f"A user with email {email!r} already exists.", file=sys.stderr)
            raise SystemExit(1)

        user = User(
            email=email,
            password_hash=hash_password(password),
            role=UserRole.SUPER_ADMIN,
            assigned_domains=[],
        )
        session.add(user)
        await session.commit()
        print(f"Created super_admin {email!r}.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("email")
    parser.add_argument("--password", help="Skip the prompt (e.g. for scripted setup).")
    args = parser.parse_args()

    password = args.password or getpass.getpass("Password: ")
    if len(password) < 8:
        print("Password must be at least 8 characters.", file=sys.stderr)
        raise SystemExit(1)

    asyncio.run(create_super_admin(args.email, password))


if __name__ == "__main__":
    main()
