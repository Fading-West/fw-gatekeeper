"""Manual-punch PIN sealing (CONTRACT 6.4): the cross-language vector and the key checks."""

import json
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import rsa

from fake_server import sealing_private_key
from fwg_kiosk import sealing

S = json.loads((Path(__file__).resolve().parents[2] / "spec/fixtures/pin.json").read_text())["sealing"]
PUB = S["publicKey"]


def test_vector_key_id_binding_and_plaintext_match_the_backend():
    assert sealing.key_id(PUB["n"], PUB["e"]) == PUB["keyId"]
    r = S["row"]
    assert sealing.binding(kiosk_id=r["kioskId"], key=r["key"], worker_id=r["workerId"], type=r["type"],
                           occurred_at=r["occurredAt"], supervisor_id=r["supervisorId"],
                           clock_synced=r["clockSynced"]) == S["bind"]
    # clockSynced is bound: flipping it (to hide a clock_suspect punch) changes the binding
    assert sealing.binding(kiosk_id=r["kioskId"], key=r["key"], worker_id=r["workerId"], type=r["type"],
                           occurred_at=r["occurredAt"], supervisor_id=r["supervisorId"],
                           clock_synced=not r["clockSynced"]) != S["bind"]
    assert sealing.plaintext("482913", S["bind"]) == S["plaintext"]
    # the fixture ciphertext (opened by domain/sealing.ts in the TS tests) opens to the same plaintext
    assert sealing.open_seal(sealing_private_key(), S["seal"]["ciphertext"]) == {"bind": S["bind"], "pin": "482913"}


def test_seal_is_randomized_and_opens_to_pin_and_binding():
    a, b = sealing.seal(PUB, "12345678", "bind-1"), sealing.seal(PUB, "12345678", "bind-1")
    assert a["keyId"] == PUB["keyId"] and a["ciphertext"] != b["ciphertext"]  # OAEP: no equality leaks
    assert "12345678" not in json.dumps(a)
    assert sealing.open_seal(sealing_private_key(), a["ciphertext"]) == {"bind": "bind-1", "pin": "12345678"}


def test_unusable_keys_turn_manual_punches_off():
    assert sealing.public_key(PUB) is not None
    assert sealing.public_key(None) is None
    assert sealing.public_key({**PUB, "alg": "RSA-OAEP"}) is None
    assert sealing.public_key({**PUB, "keyId": "0" * 64}) is None  # n/e not the key the server named
    small = rsa.generate_private_key(public_exponent=65537, key_size=2048).public_key().public_numbers()
    b64 = lambda i: sealing.base64.urlsafe_b64encode(i.to_bytes((i.bit_length() + 7) // 8, "big")).rstrip(b"=").decode()  # noqa: E731
    n, e = b64(small.n), b64(small.e)
    assert sealing.public_key({"alg": "RSA-OAEP-256", "keyId": sealing.key_id(n, e), "n": n, "e": e}) is None
    try:
        sealing.seal(None, "123456", "b")
    except ValueError:
        pass
    else:
        raise AssertionError("sealing without a key must fail")
