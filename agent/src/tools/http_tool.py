"""SSRF-hardened HTTP tool used by the Harness built-in tool catalog."""

from __future__ import annotations

import ipaddress
import json
import socket
from typing import Any
from urllib.parse import urlparse

import httpx
from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

BLOCKED_HOSTNAMES = frozenset(
    {
        "localhost",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
    }
)


class CallHttpInput(BaseModel):
    url: str = Field(..., description="The full HTTPS URL to call.")
    method: str = Field(default="GET", description="HTTP method: GET, POST, PUT, PATCH, DELETE.")
    headers: dict[str, str] = Field(
        default_factory=dict, description="Optional HTTP headers as key-value pairs."
    )
    body: dict[str, Any] = Field(
        default_factory=dict, description="JSON body for POST/PUT/PATCH requests."
    )
    timeout_seconds: int = Field(
        default=30, ge=1, le=120, description="Request timeout in seconds."
    )


def validate_egress_url(url: str, *, allowed_hosts: list[str] | None) -> str | None:
    """Return a user-safe error when an outbound URL could reach private infrastructure."""
    parsed = urlparse(url)
    if parsed.scheme != "https":
        return "Error: only HTTPS URLs are allowed for call_http."
    hostname = (parsed.hostname or "").lower()
    if not hostname:
        return "Error: URL is missing a hostname."
    if hostname in BLOCKED_HOSTNAMES or hostname.endswith(".localhost"):
        return f"Error: host {hostname!r} is blocked."
    if allowed_hosts:
        allowed = {host.lower() for host in allowed_hosts}
        if hostname not in allowed and not any(hostname.endswith(f".{host}") for host in allowed):
            return f"Error: host {hostname!r} is not in this domain's allowed_hosts allowlist."

    try:
        address_info = socket.getaddrinfo(hostname, None)
    except socket.gaierror:
        return f"Error: could not resolve host {hostname!r}."

    for info in address_info:
        try:
            address = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        if (
            address.is_private
            or address.is_loopback
            or address.is_link_local
            or address.is_reserved
            or address.is_multicast
            or address.is_unspecified
        ):
            return f"Error: host {hostname!r} resolves to a blocked address ({address})."
    return None


def build_call_http_tool(*, allowed_hosts: list[str] | None = None) -> StructuredTool:
    """Create a policy-scoped HTTP tool with an optional host allowlist."""

    async def call_http(
        url: str,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        body: dict[str, Any] | None = None,
        timeout_seconds: int = 30,
    ) -> str:
        method = method.upper()
        if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            return (
                f"Error: unsupported HTTP method '{method}'. Use GET, POST, PUT, PATCH, or DELETE."
            )

        blocked = validate_egress_url(url, allowed_hosts=allowed_hosts)
        if blocked:
            return blocked

        try:
            # Redirects may turn a public URL into a private target after validation.
            async with httpx.AsyncClient(
                timeout=float(timeout_seconds), follow_redirects=False
            ) as client:
                request_kwargs: dict[str, Any] = {"headers": headers or {}}
                if body and method != "GET":
                    request_kwargs["json"] = body
                response = await client.request(method, url, **request_kwargs)
                if response.is_redirect:
                    location = response.headers.get("location", "")
                    return (
                        "Error: redirect responses are blocked for SSRF safety "
                        f"(status={response.status_code}, location={location!r})."
                    )
                try:
                    return json.dumps(
                        {
                            "status": response.status_code,
                            "ok": response.is_success,
                            "data": response.json(),
                        },
                        indent=2,
                    )
                except Exception:
                    return json.dumps(
                        {
                            "status": response.status_code,
                            "ok": response.is_success,
                            "text": response.text[:2000],
                        },
                        indent=2,
                    )
        except httpx.TimeoutException:
            return f"Error: request to {url} timed out after {timeout_seconds}s."
        except Exception as exc:
            return f"Error: HTTP request failed — {exc}"

    allowlist_note = (
        f" Allowed hosts for this domain: {', '.join(allowed_hosts)}."
        if allowed_hosts
        else " Only public HTTPS endpoints are allowed; private/metadata IPs are blocked."
    )
    return StructuredTool.from_function(
        coroutine=call_http,
        name="call_http",
        description=(
            "Make an HTTPS request to an external webhook or REST API. "
            "Supports GET, POST, PUT, PATCH, DELETE. Returns status and body." + allowlist_note
        ),
        args_schema=CallHttpInput,
        return_direct=False,
    )
