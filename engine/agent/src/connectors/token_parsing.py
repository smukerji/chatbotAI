"""Tolerant login token-response parsing for McpAuthManager's login_password
flow (mcp_auth.py) — reads an access/refresh token pair out of a provider's
response whose field naming varies (accessToken vs access_token vs token vs
jwt, expiresIn vs expires_in vs expires_at seconds-until-expiry).
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any


@dataclass
class TokenPair:
    access_token: str
    refresh_token: str | None
    expires_at: float  # unix seconds


def pick_str(body: dict[str, Any], keys: list[str]) -> str | None:
    for key in keys:
        value = body.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def pick_num(body: dict[str, Any], keys: list[str]) -> float | None:
    for key in keys:
        value = body.get(key)
        if isinstance(value, int | float):
            return float(value)
    return None


def parse_token_response(body: dict[str, Any], lifetime_ms: int) -> TokenPair:
    access = pick_str(body, ["accessToken", "access_token", "token", "jwt"])
    if not access:
        raise RuntimeError("Auth response missing access token")

    refresh = pick_str(body, ["refreshToken", "refresh_token"])
    expires_in = pick_num(body, ["expiresIn", "expires_in", "expires"])
    if expires_in is None:
        expires_in = lifetime_ms / 1000

    return TokenPair(
        access_token=access,
        refresh_token=refresh,
        expires_at=time.time() + expires_in,
    )
