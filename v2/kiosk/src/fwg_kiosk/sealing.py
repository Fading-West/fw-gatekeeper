"""Manual-punch PIN sealing (CONTRACT 6.3/6.4, R-PUNCH-04).

The kiosk never stores a supervisor PIN. For a manual punch it encrypts {bind, pin} to the server's
RSA-OAEP-256 public key (from /supervisors) and queues only the ciphertext. `bind` is SHA-256 of the
canonical JSON of the punch row's fields on this kiosk (including clockSynced), so a ciphertext copied out of the outbox
cannot vouch for any other punch. The server opens it at upload and checks its full PIN hash.
Same encoding as domain/sealing.ts; spec/fixtures/pin.json keeps the two in lockstep.
"""

from __future__ import annotations

import base64
import hashlib
import json

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from .config import constants

_OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)


def canonical(obj) -> str:
    """domain/digest.ts canonicalJson for the plain values used here (sorted keys, no spaces)."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _b64url_int(s: str) -> int:
    return int.from_bytes(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)), "big")


def key_id(n: str, e: str) -> str:
    """SHA-256 hex of the RFC 7638 thumbprint input of the RSA public JWK."""
    return hashlib.sha256(canonical({"e": e, "kty": "RSA", "n": n}).encode()).hexdigest()


def public_key(d: dict | None) -> rsa.RSAPublicKey | None:
    """The /supervisors `sealingKey`, checked: algorithm, key id and minimum size. None if unusable."""
    S = constants()["pin"]["sealing"]
    try:
        if not d or d.get("alg") != S["algorithm"] or d.get("keyId") != key_id(d["n"], d["e"]):
            return None
        key = rsa.RSAPublicNumbers(_b64url_int(d["e"]), _b64url_int(d["n"])).public_key()
    except (KeyError, TypeError, ValueError, AttributeError):
        return None
    return key if key.key_size >= S["minModulusBits"] else None


def binding(*, kiosk_id: str, key: str, worker_id: str, type: str, occurred_at: int, supervisor_id: str,
            clock_synced: bool) -> str:
    """`clockSynced` is bound too, so an outbox holder cannot flip it to hide a clock_suspect punch."""
    return hashlib.sha256(canonical({"kioskId": kiosk_id, "key": key, "workerId": worker_id, "type": type,
                                     "occurredAt": occurred_at, "supervisorId": supervisor_id,
                                     "clockSynced": bool(clock_synced)}).encode()).hexdigest()


def plaintext(pin: str, bind: str) -> str:
    return canonical({"bind": bind, "pin": pin})


def seal(sealing_key: dict, pin: str, bind: str) -> dict:
    """The row's `pinSeal`. Raises ValueError when the key is unusable (manual punches are then off)."""
    key = public_key(sealing_key)
    if key is None:
        raise ValueError("no usable PIN sealing key")
    ct = key.encrypt(plaintext(pin, bind).encode(), _OAEP)
    return {"keyId": sealing_key["keyId"], "ciphertext": base64.b64encode(ct).decode()}


def open_seal(private_key: rsa.RSAPrivateKey, ciphertext_b64: str) -> dict:
    """Server side, for tests and the fake server only."""
    return json.loads(private_key.decrypt(base64.b64decode(ciphertext_b64), _OAEP))
