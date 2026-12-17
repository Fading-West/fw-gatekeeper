"""PIN vectors shared with the backend (spec/fixtures/pin.json), the lossy verifier and lockout (R-PIN-01/02)."""

import base64
import json
from pathlib import Path

from conftest import Clock
from fwg_kiosk import pins
from fwg_kiosk.config import constants

P = constants()["pin"]
VECTOR = json.loads((Path(__file__).resolve().parents[2] / "spec/fixtures/pin.json").read_text())
V = VECTOR["verifier"]
SUP = {"member_id": "m1", "name": "Dana Lee", "salt": V["salt"], "iterations": V["iterations"], "bits": V["bits"],
       "verifier": V["value"]}


def sup_with(member_id: str, name: str, pin: str, salt: bytes) -> dict:
    return {"member_id": member_id, "name": name, "salt": base64.b64encode(salt).decode(), "iterations": 1000, "bits": P["verifierBits"],
            "verifier": pins.verifier(pin, salt, 1000, P["verifierBits"])}


def test_server_hash_vector():
    assert VECTOR["iterations"] == P["iterations"] and VECTOR["dkLen"] == P["hashBytes"]
    assert len(base64.b64decode(VECTOR["salt"])) == P["saltBytes"]
    got = pins.pin_hash(VECTOR["pin"], base64.b64decode(VECTOR["salt"]), VECTOR["iterations"])
    assert base64.b64encode(got).decode() == VECTOR["hash"] and got.hex() == VECTOR["hashHex"]


def test_verifier_vector_is_the_top_bits_of_pbkdf2_with_its_own_salt():
    assert (V["algorithm"], V["iterations"], V["bits"]) == (P["verifierAlgorithm"], P["iterations"], P["verifierBits"])
    salt = base64.b64decode(V["salt"])
    assert salt != base64.b64decode(VECTOR["salt"])  # independent of the server hash
    assert pins.verifier(V["pin"], salt, V["iterations"], V["bits"]) == V["value"]
    for wrong, value in V["wrongPins"].items():
        assert pins.verifier(wrong, salt, V["iterations"], V["bits"]) == value
    assert pins.fits(V["pin"], SUP)
    assert not any(pins.fits(w, SUP) for w in V["wrongPins"])


def test_verifier_is_lossy_enough_to_reject_typos_but_not_identify_the_pin():
    # Over all 6-digit PINs a 12-bit verifier leaves ~10**6 / 4096 = 244 candidates (more for 7-8 digits).
    salt, bits = b"\x07" * 16, P["verifierBits"]
    target = pins.verifier("482913", salt, 1, bits)
    fits = sum(pins.verifier(f"{i:06d}", salt, 1, bits) == target for i in range(200_000))
    assert 20 <= fits <= 90  # ~49 expected in a fifth of the 6-digit space
    assert 0 <= target < 2 ** bits


def test_pin_format():
    assert pins.well_formed("123456") and pins.well_formed("12345678")
    assert not any(map(pins.well_formed, ["12345", "123456789", "12a456", "１２３４５６", ""]))


def test_pinpad_finds_the_supervisor_and_asks_when_a_pin_fits_two():
    other = sup_with("m2", "Other", "111111", b"s" * 16)
    pad = pins.PinPad(lambda: [other, SUP])
    assert pad.check(V["pin"]) == ([SUP], 0)
    assert [s["member_id"] for s in pad.check("111111")[0]] == ["m2"]
    twin = sup_with("m3", "Twin", V["pin"], b"t" * 16)  # e.g. a verifier collision
    pad = pins.PinPad(lambda: [SUP, twin])
    assert [s["member_id"] for s in pad.check(V["pin"])[0]] == ["m1", "m3"]
    assert pad.check(V["pin"], "m3") == ([twin], 0)
    assert pad.check("000000", "m3") == ([], 0)  # narrowed and wrong: a failure


def test_lockout_after_five_failures_for_300_seconds():
    clock = Clock()
    pad = pins.PinPad(lambda: [SUP], clock=clock)
    for _ in range(P["maxFailedAttempts"] - 1):
        assert pad.check("000000") == ([], 0)
    assert pad.check("000000") == ([], P["lockoutSeconds"])
    # locked: even the right PIN is refused, and is not checked
    clock.sleep(P["lockoutSeconds"] - 1)
    assert pad.check(V["pin"]) == ([], 1)
    clock.sleep(1)
    assert pad.check(V["pin"]) == ([SUP], 0)


def test_success_resets_failure_count():
    clock = Clock()
    pad = pins.PinPad(lambda: [SUP], clock=clock)
    for _ in range(P["maxFailedAttempts"] - 1):
        pad.check("000000")
    assert pad.check(V["pin"])[0] == [SUP]
    for _ in range(P["maxFailedAttempts"] - 1):
        assert pad.check("000000") == ([], 0)
