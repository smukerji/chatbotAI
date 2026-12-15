"""MCP auth — login + proactive refresh, per-connector instance (no singleton).

Ported from apps/api/src/services/mcp/auth.py: same login/refresh/buffer
mechanics and response-shape-tolerant field picking (handles accessToken /
access_token / token / jwt variants, now shared via token_parsing.py),
generalized to take any McpConnectorSettings rather than reading one
hardcoded global.
"""

from __future__ import annotations

import time

import httpx
import structlog

from src.connectors.token_parsing import TokenPair, parse_token_response, pick_str
from src.core.config import McpAuthType, McpConnectorSettings

log = structlog.get_logger(__name__)


class McpAuthManager:
    """One instance per connector — tokens are not shared across connectors.

    ConnectorRegistry holds these long-lived (built once at startup or on
    create/update, not per-request — see src/connectors/registry.py)."""

    def __init__(self, settings: McpConnectorSettings) -> None:
        self._settings = settings
        self._tokens: TokenPair | None = None
        self._platform_tokens: TokenPair | None = None
        """Tier-1 (platform-agent) token for TWO_STEP_BUSINESS_SCOPED only —
        unused by every other auth type. self._tokens holds the tier-2
        (business-scoped) token that get_access_token() actually returns,
        same field every other auth type uses for its one token."""

    def reset(self) -> None:
        self._tokens = None
        self._platform_tokens = None

    async def get_access_token(self) -> str | None:
        """Returns None when AUTH_TYPE is "none" — callers should skip the
        Authorization header entirely rather than send an empty Bearer
        token, which some MCP servers reject as malformed."""
        if self._settings.AUTH_TYPE == McpAuthType.NONE:
            return None
        if self._settings.AUTH_TYPE == McpAuthType.API_KEY:
            return self._settings.API_KEY
        if self._settings.AUTH_TYPE == McpAuthType.TWO_STEP_BUSINESS_SCOPED:
            return await self._get_business_scoped_token()

        if self._tokens and not self._should_refresh(self._tokens):
            return self._tokens.access_token

        if self._tokens and self._tokens.refresh_token and self._should_refresh(self._tokens):
            try:
                self._tokens = await self._refresh(self._tokens.refresh_token)
                return self._tokens.access_token
            except Exception as exc:
                log.warning("mcp_token_refresh_failed", error=str(exc))

        self._tokens = await self._login()
        return self._tokens.access_token

    def _should_refresh(self, tokens: TokenPair) -> bool:
        buffer = self._settings.TOKEN_REFRESH_BUFFER_MS / 1000
        return tokens.expires_at - time.time() <= buffer

    async def _login(self) -> TokenPair:
        if not self._settings.configured:
            raise RuntimeError(
                "MCP connector credentials not configured (identifier/password unset)"
            )

        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                self._settings.AUTH_URL,
                json={
                    "identifier": self._settings.IDENTIFIER,
                    "password": self._settings.PASSWORD,
                },
            )

        body = response.json() if response.content else {}
        if not response.is_success:
            message = (
                pick_str(body, ["message", "error", "detail"])
                or f"Login failed ({response.status_code})"
            )
            raise RuntimeError(message)

        tokens = parse_token_response(body, self._settings.TOKEN_LIFETIME_MS)
        log.info("mcp_login_ok", expires_at=tokens.expires_at)
        return tokens

    async def _refresh(self, refresh_token: str) -> TokenPair:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                self._settings.refresh_url,
                json={"refreshToken": refresh_token, "refresh_token": refresh_token},
            )

        body = response.json() if response.content else {}
        if not response.is_success:
            message = (
                pick_str(body, ["message", "error", "detail"])
                or f"Refresh failed ({response.status_code})"
            )
            raise RuntimeError(message)

        tokens = parse_token_response(body, self._settings.TOKEN_LIFETIME_MS)
        if not tokens.refresh_token:
            tokens.refresh_token = refresh_token
        log.info("mcp_refresh_ok", expires_at=tokens.expires_at)
        return tokens

    # -- two-step business-scoped auth (DKL) -----------------------------------

    async def _get_business_scoped_token(self) -> str:
        """DKL's two-tier flow, exposed through the same cached-token /
        proactive-refresh / fresh-login-fallback shape get_access_token()
        already gives every other auth type. self._tokens holds the tier-2
        (business-scoped) token this returns; self._platform_tokens holds the
        tier-1 (platform-agent) token tier 2 is exchanged against."""
        if self._tokens and not self._should_refresh(self._tokens):
            return self._tokens.access_token

        if self._tokens and self._should_refresh(self._tokens):
            try:
                self._tokens = await self._refresh_business_scope()
                return self._tokens.access_token
            except Exception as exc:
                log.warning("mcp_clinic_token_refresh_failed", error=str(exc))

        self._tokens = await self._login_business_scoped()
        return self._tokens.access_token

    async def _login_business_scoped(self) -> TokenPair:
        """Full two-step login: a fresh tier-1 platform-agent login (_login,
        shared with the LOGIN_PASSWORD flow above — same identifier/password
        POST to AUTH_URL) followed by the tier-2 clinic-scoping exchange.
        Used for the very first login and as the fallback when a proactive
        refresh fails."""
        self._platform_tokens = await self._login()
        return await self._scope_to_business(self._platform_tokens.access_token)

    async def _refresh_business_scope(self) -> TokenPair:
        """The cheap path: reuse the still-cached tier-1 token (re-logging in
        only if that has itself gone stale) and redo just the tier-2
        exchange. DKL has no /refresh endpoint for either tier — unlike
        LOGIN_PASSWORD's _refresh above, "refreshing" here means re-running
        the respective exchange, not redeeming a refresh_token."""
        platform_tokens = self._platform_tokens
        if platform_tokens is None or self._should_refresh(platform_tokens):
            platform_tokens = await self._login()
            self._platform_tokens = platform_tokens
        return await self._scope_to_business(platform_tokens.access_token)

    async def _scope_to_business(self, platform_access_token: str) -> TokenPair:
        """Tier 2 — POST {"businessId": ...} bearing the tier-1 token, narrowing
        access to exactly the one clinic this connector instance was built
        for. An unrecognized or unauthorized clinic id fails here (DKL's
        404/401) as a plain RuntimeError, the same failure shape _login
        already uses — never an unhandled exception, so a caller built on
        top of this can turn it into a graceful reply."""
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                self._settings.business_scope_url,
                json={"businessId": self._settings.BUSINESS_ID},
                headers={"Authorization": f"Bearer {platform_access_token}"},
            )

        body = response.json() if response.content else {}
        if not response.is_success:
            message = (
                pick_str(body, ["message", "error", "detail"])
                or f"Clinic-scoping failed ({response.status_code})"
            )
            raise RuntimeError(message)

        tokens = parse_token_response(body, self._settings.TOKEN_LIFETIME_MS)
        log.info(
            "mcp_clinic_scope_ok",
            business_id=self._settings.BUSINESS_ID,
            expires_at=tokens.expires_at,
        )
        return tokens
