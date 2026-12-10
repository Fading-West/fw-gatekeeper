"""PIN known-answer vector shared with the backend (spec/fixtures/pin.json) and lockout (R-PIN-02)."""

import base64
import json
from pathlib import Path

from conftest import Clock
from fwg_kiosk import pins
from fwg_kiosk.config import constants

P = constants()["pin"]
VECTOR = json.loads((Path(__file__).resolve().parents[2] / "spec/fixtures/pin.json").read_text())
SUP = {"member_id": "m1", "name": "Dana Lee", "salt": VECTOR["salt"], "hash": VECTOR["hash"],
       "iterations": VECTOR["iterations"]}


def test_known_answer_vector():
    assert VECTOR["iterations"] == P["iterations"] and VECTOR["dkLen"] == P["hashBytes"]
    assert len(base64.b64decode(VECTOR["salt"])) == P["saltBytes"]
    got = pins.pin_hash(VECTOR["pin"], base64.b64decode(VECTOR["salt"]), VECTOR["iterations"])
    assert base64.b64encode(got).decode() == VECTOR["hash"] and got.hex() == VECTOR["hashHex"]
    assert pins.verify(VECTOR["pin"], VECTOR["salt"], VECTOR["hash"], VECTOR["iterations"])
    for wrong in VECTOR["wrongPins"]:
        assert not pins.verify(wrong, VECTOR["salt"], VECTOR["hash"], VECTOR["iterations"])


def test_pin_format():
    assert pins.well_formed("123456") and pins.well_formed("12345678")
    assert not any(map(pins.well_formed, ["12345", "123456789", "12a456", "１２３４５６", ""]))


def test_pinpad_matches_the_right_supervisor():
    other = {**SUP, "member_id": "m2", "name": "Other",
             "hash": base64.b64encode(pins.pin_hash("111111", b"s" * 16, 1000)).decode(),
             "salt": base64.b64encode(b"s" * 16).decode(), "iterations": 1000}
    pad = pins.PinPad(lambda: [other, SUP])
    assert pad.check(VECTOR["pin"]) == (SUP, 0)
    assert pad.check("111111")[0]["member_id"] == "m2"


def test_lockout_after_five_failures_for_300_seconds():
    clock = Clock()
    pad = pins.PinPad(lambda: [SUP], clock=clock)
    for _ in range(P["maxFailedAttempts"] - 1):
        assert pad.check("000000") == (None, 0)
    assert pad.check("000000") == (None, P["lockoutSeconds"])
    # locked: even the right PIN is refused, and is not checked
    clock.sleep(P["lockoutSeconds"] - 1)
    assert pad.check(VECTOR["pin"]) == (None, 1)
    clock.sleep(1)
    assert pad.check(VECTOR["pin"]) == (SUP, 0)


def test_success_resets_failure_count():
    clock = Clock()
    pad = pins.PinPad(lambda: [SUP], clock=clock)
    for _ in range(P["maxFailedAttempts"] - 1):
        pad.check("000000")
    assert pad.check(VECTOR["pin"])[0] == SUP
    for _ in range(P["maxFailedAttempts"] - 1):
        assert pad.check("000000") == (None, 0)
