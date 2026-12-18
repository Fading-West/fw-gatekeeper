import { expect, test } from "vitest";
import { C } from "../domain/constants";
import { sha256HexSync } from "../domain/digest";
import { api, internal } from "./_generated/api";
import { enrollFinish } from "./kioskApi";
import {
  addKiosk,
  addMember,
  addWorker,
  setPin,
  setup,
  unit,
} from "./test.helpers";

test.each(["cleared", "rotated"])(
  "enrollment refuses a PIN %s while verification was running",
  async (change) => {
    const t = setup();
    const sup = await addMember(t, "supervisor");
    await setPin(sup);
    const { kioskId, token } = await addKiosk(t);
    const workerId = await addWorker(t);
    const args = {
      tokenHash: sha256HexSync(token),
      clockMs: Date.now(),
      body: {
        requestKey: "race",
        supervisorId: sup.memberId,
        supervisorPin: "482913",
        worker: { id: workerId },
        modelVersion: C.face.modelVersion,
        consentAgeMs: 0,
      },
    };
    const begun = await t.mutation(internal.kioskApi.enrollBegin, args);
    if (!("pin" in begun)) throw new Error("PIN check did not start");
    if (change === "cleared")
      await sup.as.mutation(api.members.clearKioskPin, {
        memberId: sup.memberId,
      });
    else await setPin(sup, "731940");
    // A newer request may have already accumulated failures against the new state.
    await t.run((c) =>
      c.db.insert("kioskPinFailures", {
        kioskId,
        memberId: sup.memberId,
        count: 2,
        lockedUntil: null,
        lockouts: 0,
        updatedAt: Date.now(),
      }),
    );
    const failures = await t.run((c) =>
      c.db.query("kioskPinFailures").collect(),
    );
    const finish = enrollFinish as unknown as {
      _handler: (ctx: unknown, a: unknown) => Promise<unknown>;
    };
    const result = await t.run((ctx) =>
      finish._handler(ctx, {
        ...args,
        pinOk: true,
        verifiedPin: begun.pin,
        embeddings: [unit(7), unit(7, 0.1), unit(7, 0.05)],
      }),
    );
    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "PIN_INVALID" } },
    });
    expect(
      await t.run((c) => c.db.query("pendingEnrollments").collect()),
    ).toEqual([]);
    expect(
      await t.run((c) => c.db.query("kioskPinFailures").collect()),
    ).toEqual(failures);
  },
);
