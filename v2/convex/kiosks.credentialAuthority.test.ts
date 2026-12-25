import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import { sha256HexSync } from "../domain/digest";
import { issueCredential } from "./kiosks";
import { addKiosk, addMember, expectCode, setup } from "./test.helpers";

test.each(["disabled", "demoted", "revoked", "password_required"] as const)(
  "credential issuance rechecks an admin %s after initial authorization",
  async (state) => {
    const t = setup();
    const actor = await addMember(t, "admin");
    const { kioskId } = await addKiosk(t);
    const before = await t.run((ctx) => ctx.db.get(kioskId));
    const ctx = {
      runQuery: async (ref: never, args: never) => {
        const result = await (
          actor.as.query as unknown as (...args: unknown[]) => Promise<unknown>
        )(ref, args);
        await t.run(async (c) => {
          if (state === "disabled")
            await c.db.patch(actor.memberId, { active: false });
          if (state === "demoted")
            await c.db.patch(actor.memberId, { role: "viewer" });
          if (state === "revoked")
            await c.db.patch(actor.memberId, {
              sessionRevokedAt: Date.now() + 1000,
            });
          if (state === "password_required")
            await c.db.patch(actor.memberId, { mustChangePassword: true });
        });
        return result;
      },
      runMutation: (ref: never, args: never) =>
        (
          actor.as.mutation as unknown as (
            ...args: unknown[]
          ) => Promise<unknown>
        )(ref, args),
    };
    const action = issueCredential as unknown as {
      _handler: (
        ctx: unknown,
        args: { kioskId: typeof kioskId },
      ) => Promise<unknown>;
    };
    await expectCode(
      action._handler(ctx, { kioskId }),
      state === "demoted"
        ? "FORBIDDEN"
        : state === "password_required"
          ? "PASSWORD_CHANGE_REQUIRED"
          : "UNAUTHENTICATED",
    );
    expect(await t.run((c) => c.db.get(kioskId))).toEqual(before);
    expect(await t.run((c) => c.db.query("auditLog").collect())).toEqual([]);
  },
);

test("a credential is stored only for the admin who asked for it", async () => {
  const t = setup();
  const asked = await addMember(t, "admin");
  const other = await addMember(t, "admin");
  const { kioskId } = await addKiosk(t);
  const before = await t.run((ctx) => ctx.db.get(kioskId));
  await expectCode(
    other.as.mutation(internal.kiosks.storeCredential, {
      kioskId,
      hash: "0".repeat(64),
      actorId: asked.memberId,
    }),
    "FORBIDDEN",
  );
  expect(await t.run((c) => c.db.get(kioskId))).toEqual(before);
  expect(await t.run((c) => c.db.query("auditLog").collect())).toEqual([]);
});

test("authorized credential issuance returns an authenticating token and audits its actor", async () => {
  const t = setup();
  const actor = await addMember(t, "admin");
  const { kioskId } = await addKiosk(t);
  const credential = await actor.as.action(api.kiosks.issueCredential, {
    kioskId,
  });
  expect(credential.token).toMatch(/^gkd2_/);
  expect((await t.run((c) => c.db.get(kioskId)))!.credentialHash).toBe(
    sha256HexSync(credential.token),
  );
  const rows = await t.run((c) => c.db.query("auditLog").collect());
  expect(rows).toMatchObject([
    {
      actorMemberId: actor.memberId,
      action: "kiosks.issueCredential",
      targetId: kioskId,
    },
  ]);
});
