"""Encrypted short-lived execution and integration state, using the existing protected recovery key."""

import json

from cryptography.fernet import Fernet, InvalidToken

from .config import get_settings
from .domain import DomainError


def cipher(
    *,
    code: str = "WORK_UNAVAILABLE",
    message: str = "Background work needs its encryption key configured.",
):
    try:
        return Fernet(get_settings().integration_encryption_key.encode())
    except (ValueError, TypeError):
        raise DomainError(code, message, 503) from None


def seal(
    value,
    *,
    code: str = "WORK_UNAVAILABLE",
    message: str = "Background work needs its encryption key configured.",
    ensure_ascii: bool = False,
):
    return cipher(code=code, message=message).encrypt(
        json.dumps(value, ensure_ascii=ensure_ascii).encode()
    ).decode()


def unseal(
    value,
    *,
    provider: str | None = None,
    empty_ok: bool = True,
    cipher_code: str = "WORK_UNAVAILABLE",
    cipher_message: str = "Background work needs its encryption key configured.",
    invalid_code: str = "WORK_UNAVAILABLE",
    invalid_message: str = "This saved request could not be opened. Check the recovery key.",
    invalid_status: int = 503,
):
    if provider is not None:
        cipher_code = "INTEGRATION_UNAVAILABLE"
        cipher_message = f"{provider} connection needs server setup."
        invalid_code = f"{provider.upper()}_RECONNECT"
        invalid_message = f"Reconnect {provider} in Settings."
        invalid_status = 409
        empty_ok = False
    if not value and empty_ok:
        return {}
    try:
        return json.loads(cipher(code=cipher_code, message=cipher_message).decrypt(value.encode()))
    except (AttributeError, InvalidToken, ValueError, TypeError):
        raise DomainError(invalid_code, invalid_message, invalid_status) from None
