"""Encryption at rest for DB-stored MCP connector credentials
(src/models/connector.py) — the first place this harness persists a
recoverable secret (harness_users.password_hash is one-way bcrypt, unsuitable
here since the credential must be recovered to authenticate against the
connector's own MCP server).

Uses Fernet (symmetric, authenticated encryption) keyed by
SecuritySettings.CREDENTIAL_ENCRYPTION_KEY — never derive or default this key;
a missing key is a hard-fail, not a silent plaintext fallback.

Key rotation: setting CREDENTIAL_ENCRYPTION_KEY_PREVIOUS alongside a new
current key keeps rows written under the old key readable, so a key change
never breaks a running system mid-rotation. New writes always use the current
key; POST /connectors/reencrypt migrates the stragglers. See needs_reencrypt.
"""

from __future__ import annotations

from functools import lru_cache

from cryptography.fernet import Fernet, InvalidToken, MultiFernet

from src.core.config import get_security_settings


class CredentialEncryptionNotConfiguredError(RuntimeError):
    def __init__(self) -> None:
        super().__init__(
            "SECURITY_CREDENTIAL_ENCRYPTION_KEY is not set — cannot store or "
            "read connector credentials. Generate one with "
            '`python -c "from cryptography.fernet import Fernet; '
            'print(Fernet.generate_key().decode())"` and set it in .env.'
        )


@lru_cache
def _current_fernet() -> Fernet:
    """The key every new write is encrypted under."""
    key = get_security_settings().CREDENTIAL_ENCRYPTION_KEY
    if not key:
        raise CredentialEncryptionNotConfiguredError
    return Fernet(key.encode())


@lru_cache
def _multi_fernet() -> MultiFernet:
    """Current key first, then the previous one if a rotation is in progress.

    MultiFernet.decrypt tries each key in order, so a row written under either
    key stays readable. Order matters: current first means the common case
    costs one attempt, not two.
    """
    keys = [_current_fernet()]
    previous = get_security_settings().CREDENTIAL_ENCRYPTION_KEY_PREVIOUS
    if previous:
        keys.append(Fernet(previous.encode()))
    return MultiFernet(keys)


def require_credential_encryption_configured() -> None:
    """Called once from main.py's lifespan so a missing encryption key fails
    the deploy loudly at boot, instead of surfacing the first time an admin
    tries to save or read a connector's credentials."""
    _current_fernet()


def encrypt_credential(plaintext: str) -> str:
    """Empty string encrypts to empty string — a connector with no credential
    field set (e.g. auth_type="none") shouldn't require the key to be
    configured just to save it."""
    if not plaintext:
        return ""
    return _current_fernet().encrypt(plaintext.encode()).decode()


def decrypt_credential(ciphertext: str) -> str:
    """Reads a value written under the current key OR, during a rotation, the
    previous one."""
    if not ciphertext:
        return ""
    return _multi_fernet().decrypt(ciphertext.encode()).decode()


# Workflow checkpoints contain clinical intermediates, but use the same
# region-local, application-owned Fernet key lifecycle as connector secrets.
encrypt_sensitive_payload = encrypt_credential
decrypt_sensitive_payload = decrypt_credential


def needs_reencrypt(ciphertext: str) -> bool:
    """True when this value is readable but NOT under the current key — i.e.
    it still needs migrating. Empty values never need migrating.

    Used by the re-encrypt endpoint to report how many rows remain on the old
    key, which is what tells an operator when the previous key can be retired.
    A value that decrypts under neither key is left alone and reported
    separately rather than silently counted as migrated.
    """
    if not ciphertext:
        return False
    try:
        _current_fernet().decrypt(ciphertext.encode())
    except InvalidToken:
        return True
    return False


def reencrypt_credential(ciphertext: str) -> str:
    """Re-encrypt a value under the current key, reading it with whichever key
    still works. Idempotent — a value already on the current key round-trips
    to an equivalent (though not byte-identical, since Fernet embeds a
    timestamp and IV) ciphertext."""
    if not ciphertext:
        return ""
    return _multi_fernet().rotate(ciphertext.encode()).decode()
