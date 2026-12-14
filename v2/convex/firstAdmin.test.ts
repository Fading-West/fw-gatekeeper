// Production first admin (members.createFirstAdmin, docs/CUTOVER.md): no FWG_DEV_TOOLS, fresh deployments only.
import { describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import { addMember, expectCode, setup } from "./test.helpers";

const ARGS = { email: " Owner@Example.com ", name: "Owner", temporaryPassword: "Temp-pass1" };

describe("members.createFirstAdmin", () => {
  test("creates an admin who must change the temporary password, without dev tools", async () => {
    const t = setup();
    expect(process.env.FWG_DEV_TOOLS).not.toBe("1");
    const { memberId } = await t.action(internal.members.createFirstAdmin, ARGS);
    const db = await t.run(async (ctx) => ({
      member: await ctx.db.get(memberId),
      account: await ctx.db.query("authAccounts").collect(),
      audit: await ctx.db.query("auditLog").collect(),
    }));
    expect(db.member).toMatchObject({ email: "owner@example.com", name: "Owner", role: "admin", active: true, mustChangePassword: true });
    expect(db.account).toEqual([expect.objectContaining({ provider: "password", providerAccountId: "owner@example.com", userId: db.member!.userId })]);
    expect(db.audit).toEqual([expect.objectContaining({ action: "members.createFirstAdmin", actorKind: "system", targetId: memberId })]);

    // First sign-in: everything except the password change is refused until the password is changed.
    const sessionId = await t.run((ctx) => ctx.db.insert("authSessions", { userId: db.member!.userId, expirationTime: Date.now() + 1e7 }));
    const owner = t.withIdentity({ subject: `${db.member!.userId}|${sessionId}` });
    expect(await owner.query(api.members.me, {})).toMatchObject({ role: "admin", mustChangePassword: true });
    await expectCode(owner.query(api.members.list, {}), "PASSWORD_CHANGE_REQUIRED");
    await expectCode(owner.action(api.members.changePassword, { currentPassword: "Temp-pass1", newPassword: "Owner-pass2" }), "ok");
    expect(await t.run((ctx) => ctx.db.get(memberId))).toMatchObject({ mustChangePassword: false });
  });

  test("refused once any account exists, whatever its role or state", async () => {
    const t = setup();
    await t.action(internal.members.createFirstAdmin, ARGS);
    await expectCode(t.action(internal.members.createFirstAdmin, { ...ARGS, email: "second@example.com" }), "INVALID_ARGUMENT");

    const t2 = setup();
    const viewer = await addMember(t2, "viewer");
    await t2.run((ctx) => ctx.db.patch(viewer.memberId, { active: false }));
    await expectCode(t2.action(internal.members.createFirstAdmin, ARGS), "INVALID_ARGUMENT");
    expect(await t2.run((ctx) => ctx.db.query("members").collect())).toHaveLength(1);
  });

  test("the insert re-checks, so a concurrent second run cannot add another admin", async () => {
    const t = setup();
    await addMember(t, "admin");
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: "late@example.com" }));
    await expectCode(t.mutation(internal.members.insertMember, {
      userId, email: "late@example.com", name: "Late", role: "admin", mustChangePassword: true, actorId: null, onlyIfFirst: true,
    }), "INVALID_ARGUMENT");
  });

  test("validates the email and the temporary password like any account", async () => {
    const t = setup();
    await expectCode(t.action(internal.members.createFirstAdmin, { ...ARGS, temporaryPassword: "short" }), "INVALID_ARGUMENT");
    await expectCode(t.action(internal.members.createFirstAdmin, { ...ARGS, email: "not-an-email" }), "INVALID_ARGUMENT");
    expect(await t.run((ctx) => ctx.db.query("members").collect())).toHaveLength(0);
  });
});
