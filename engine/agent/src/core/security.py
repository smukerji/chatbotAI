"""Password hashing, JWT issuance/verification, and one-time password
generation for the harness's own user auth (src/models/user.py).

bcrypt directly (not passlib — unmaintained against newer bcrypt releases).
pyjwt for HS256 JWTs signed with JWT_SECRET_KEY (core/config.py's
AuthSettings) — a blank secret is a hard-fail, not a silently-insecure
default, since a guessable default would make every issued token forgeable.
"""

from __future__ import annotations

import secrets
import string
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import bcrypt
import jwt
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

from src.core.config import get_auth_settings


class MissingJwtSecretError(RuntimeError):
    def __init__(self) -> None:
        super().__init__(
            "JWT_SECRET_KEY is not set — refusing to issue or verify tokens with "
            "no configured secret. Set JWT_SECRET_KEY in the environment/.env."
        )


class InvalidTokenError(ValueError):
    pass


# Public share-passwords and invitation codes deliberately use Argon2id rather
# than the legacy bcrypt helper above. These are attacker-facing secrets and
# are independent from existing admin password hashes.
_public_secret_hasher = PasswordHasher()


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))


def hash_public_secret(secret: str) -> str:
    return _public_secret_hasher.hash(secret)


def verify_public_secret(secret: str, secret_hash: str) -> bool:
    try:
        return _public_secret_hasher.verify(secret_hash, secret)
    except (VerifyMismatchError, ValueError):
        return False


def generate_password(length: int = 16) -> str:
    """A random password for the super-admin-creates-domain-admin flow — the
    generated value is shown once at creation time and never stored in
    plaintext (only its hash persists via hash_password)."""
    alphabet = string.ascii_letters + string.digits + "!@#$%^&*"
    return "".join(secrets.choice(alphabet) for _ in range(length))


@dataclass
class TokenPayload:
    user_id: str
    email: str
    role: str


@dataclass(frozen=True)
class PublicGuestToken:
    public_agent_id: str
    invite_id: str
    guest_session_id: str


def _require_secret() -> str:
    secret = get_auth_settings().SECRET_KEY
    if not secret:
        raise MissingJwtSecretError
    return secret


def jwt_secret() -> str:
    """Public accessor for sibling auth realms (core/clinic_security.py) that
    mint their own claim sets with the same signing key, so they don't have to
    reach for the private _require_secret."""
    return _require_secret()


def require_jwt_secret_configured() -> None:
    """Called once from main.py's lifespan so a missing JWT_SECRET_KEY fails
    the deploy loudly at boot, instead of surfacing as a confusing 401 on the
    first login attempt hours later."""
    _require_secret()


def create_access_token(payload: TokenPayload) -> str:
    settings = get_auth_settings()
    secret = _require_secret()
    now = datetime.now(UTC)
    claims: dict[str, Any] = {
        "sub": payload.user_id,
        "email": payload.email,
        "role": payload.role,
        "iat": now,
        "exp": now + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES),
    }
    return jwt.encode(claims, secret, algorithm=settings.ALGORITHM)


def decode_access_token(token: str) -> TokenPayload:
    settings = get_auth_settings()
    secret = _require_secret()
    try:
        claims = jwt.decode(token, secret, algorithms=[settings.ALGORITHM])
    except jwt.PyJWTError as exc:
        raise InvalidTokenError(str(exc)) from exc

    try:
        return TokenPayload(user_id=claims["sub"], email=claims["email"], role=claims["role"])
    except KeyError as exc:
        raise InvalidTokenError(f"token missing required claim: {exc}") from exc


def create_public_guest_token(payload: PublicGuestToken, *, expires_at: datetime) -> str:
    settings = get_auth_settings()
    now = datetime.now(UTC)
    return jwt.encode(
        {
            "typ": "public_guest",
            "public_agent_id": payload.public_agent_id,
            "invite_id": payload.invite_id,
            "guest_session_id": payload.guest_session_id,
            "iat": now,
            "exp": expires_at,
        },
        _require_secret(),
        algorithm=settings.ALGORITHM,
    )


def decode_public_guest_token(token: str) -> PublicGuestToken:
    settings = get_auth_settings()
    try:
        claims = jwt.decode(token, _require_secret(), algorithms=[settings.ALGORITHM])
        if claims.get("typ") != "public_guest":
            raise InvalidTokenError("unexpected token type")
        return PublicGuestToken(
            public_agent_id=claims["public_agent_id"],
            invite_id=claims["invite_id"],
            guest_session_id=claims["guest_session_id"],
        )
    except (jwt.PyJWTError, KeyError) as exc:
        raise InvalidTokenError(str(exc)) from exc
