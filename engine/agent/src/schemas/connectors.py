from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


class ConnectorToolOut(BaseModel):
    name: str
    description: str = ""
    input_schema: dict[str, Any] = {}


AuthType = Literal["login_password", "api_key", "none"]


class ConnectorCreateRequest(BaseModel):
    name: str = Field(min_length=1)
    url: str = Field(min_length=1)
    auth_type: AuthType = "login_password"
    auth_url: str = ""
    refresh_url: str | None = None
    identifier: str = ""
    password: str = ""
    """Plaintext in the request only — encrypted before storage, never
    stored or echoed back as-is (see ConnectorSummaryResponse)."""
    api_key: str = ""
    business_id: str = ""


class ConnectorUpdateRequest(BaseModel):
    """Partial update. Omitted fields keep their stored value.

    Credentials use "" (or omitted) to mean *unchanged*, not *cleared* — an
    admin editing a connector's URL shouldn't have to re-type a password they
    can't even read back (GET redacts to has_password booleans). Verified
    unambiguous: encrypt_credential("") -> "" and decrypt_credential("") ->
    "", so a blank never round-trips into a stored secret. Genuine clearing
    goes through the explicit clear_* flags.
    """

    url: str | None = None
    auth_type: AuthType | None = None
    auth_url: str | None = None
    refresh_url: str | None = None
    identifier: str | None = None
    business_id: str | None = None

    password: str = ""
    """New password. Empty means leave the stored one untouched."""
    api_key: str = ""
    """New API key. Empty means leave the stored one untouched."""

    clear_password: bool = False
    clear_api_key: bool = False
    """Explicitly wipe a stored credential — the only way to go from set to
    unset, since an empty `password` means 'unchanged'."""


class ReencryptResult(BaseModel):
    """Outcome of a credential re-encryption pass.

    `remaining_on_previous_key` is the operator's green light: once it reaches
    zero, SECURITY_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS can be retired without
    losing any credential. `unreadable` counts rows that decrypt under neither
    key — those are surfaced rather than silently skipped, because they mean
    real credential loss that re-running will not fix.
    """

    reencrypted: int
    already_current: int
    unreadable: int
    remaining_on_previous_key: int


class ConnectorSummaryResponse(BaseModel):
    """Never includes password/api_key, even encrypted — the encrypted form
    still shouldn't leave the server, since a compromised client session is
    exactly the threat model encryption-at-rest is meant to reduce."""

    id: str
    name: str
    url: str
    auth_type: AuthType
    auth_url: str
    refresh_url: str | None = None
    identifier: str = ""
    """Not a secret (a username/email), so unlike password/api_key it is
    returned as-is — the edit form needs to show the current value."""
    has_password: bool
    has_api_key: bool
    business_id: str
    created_at: datetime
    updated_at: datetime


class ConnectorTestResult(BaseModel):
    ok: bool
    message: str
    tool_count: int = 0
