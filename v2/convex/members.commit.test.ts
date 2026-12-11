import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import { getFunctionName } from "convex/server";
import { changePassword, create, setKioskPin } from "./members";
import { addMember, expectCode, setup } from "./test.helpers";

test.each(["disabled", "demoted", "revoked"])(
  "PIN commit refuses an actor %s during hashing",
  async (state) => {
    const t = setup();
    const actor = await addMember(t, "supervisor");
    await t.run(async (ctx) => {
      if (state === "disabled")
        await ctx.db.patch(actor.memberId, { active: false });
      if (state === "demoted")
        await ctx.db.patch(actor.memberId, { role: "viewer" });
      if (state === "revoked") await ctx.db.delete(actor.sessionId);
    });
    await expectCode(
      actor.as.mutation(internal.members.storeKioskPin, {
        memberId: actor.memberId,
        salt: "salt",
        hash: "hash",
        iterations: 100,
      }),
      state === "demoted" ? "FORBIDDEN" : "UNAUTHENTICATED",
    );
    expect(
      await t.run(async (ctx) => (await ctx.db.get(actor.memberId))!.kioskPin),
    ).toBeNull();
    expect(await t.run((ctx) => ctx.db.query("auditLog").collect())).toEqual(
      [],
    );
  },
);
test.each(["disabled", "demoted", "revoked"])(
  "public PIN action rechecks actor %s after hashing",
  async (state) => {
    const t = setup();
    const a = await addMember(t, "supervisor");
    const ctx = {
      runQuery: async (ref: never, args: never) => {
        const r = await (
          a.as.query as unknown as (...a: unknown[]) => Promise<unknown>
        )(ref, args);
        await t.run(async (c) => {
          if (state === "disabled")
            await c.db.patch(a.memberId, { active: false });
          if (state === "demoted")
            await c.db.patch(a.memberId, { role: "viewer" });
          if (state === "revoked") await c.db.delete(a.sessionId);
        });
        return r;
      },
      runMutation: (ref: never, args: never) =>
        (a.as.mutation as unknown as (...a: unknown[]) => Promise<unknown>)(
          ref,
          args,
        ),
    };
    const fn = setKioskPin as unknown as {
      _handler: (c: unknown, a: { pin: string }) => Promise<null>;
    };
    await expectCode(
      fn._handler(ctx, { pin: "482913" }),
      state === "demoted" ? "FORBIDDEN" : "UNAUTHENTICATED",
    );
    expect(
      await t.run(async (c) => (await c.db.get(a.memberId))!.kioskPin),
    ).toBeNull();
  },
);
test("a self-service action cannot overwrite an intervening admin reset", async () => {
  const t = setup();
  const admin = await addMember(t, "admin");
  const { memberId } = await admin.as.action(api.members.create, {
    email: "race@example.com",
    name: "Race",
    role: "viewer",
    temporaryPassword: "Temp-pass1",
  });
  const target = await t.run((c) => c.db.get(memberId));
  const session = await t.run((c) =>
    c.db.insert("authSessions", {
      userId: target!.userId,
      expirationTime: Date.now() + 86400000,
    }),
  );
  const as = t.withIdentity({
    subject: `${target!.userId}|${session}`,
    issuer: "test",
  });
  let resetHash: string | undefined;
  const reset = async () => {
    await admin.as.action(api.members.resetPassword, {
      memberId,
      temporaryPassword: "Reset-pass2",
    });
    resetHash = await t.run(
      async (c) =>
        (await c.db
          .query("authAccounts")
          .withIndex("providerAndAccountId", (q) =>
            q
              .eq("provider", "password")
              .eq("providerAccountId", "race@example.com"),
          )
          .unique())!.secret,
    );
  };
  const ctx = {
    runQuery: (ref: never, args: never) =>
      (as.query as unknown as (...a: unknown[]) => Promise<unknown>)(ref, args),
    runMutation: async (ref: never, args: never) => {
      const name = getFunctionName(ref);
      const type = (args as { args?: { type?: string } }).args?.type;
      if (name === "members:writePassword") await reset();
      const result = await (
        as.mutation as unknown as (...a: unknown[]) => Promise<unknown>
      )(ref, args);
      if (name === "auth:store" && type === "retrieveAccountWithCredentials")
        await reset();
      return result;
    },
  };
  const fn = changePassword as unknown as {
    _handler: (
      c: unknown,
      a: { currentPassword: string; newPassword: string },
    ) => Promise<null>;
  };
  await expectCode(
    fn._handler(ctx, {
      currentPassword: "Temp-pass1",
      newPassword: "Stale-pass3",
    }),
    "UNAUTHENTICATED",
  );
  expect(resetHash).toBeDefined();
  expect(
    await t.run(
      async (c) =>
        (await c.db
          .query("authAccounts")
          .withIndex("providerAndAccountId", (q) =>
            q
              .eq("provider", "password")
              .eq("providerAccountId", "race@example.com"),
          )
          .unique())!.secret,
    ),
  ).toBe(resetHash);
  expect((await t.run((c) => c.db.get(memberId)))!.mustChangePassword).toBe(
    true,
  );
});

test.each(["disabled", "demoted", "revoked"])(
  "account creation cannot commit after admin is %s",
  async (state) => {
    const t = setup();
    const actor = await addMember(t, "admin");
    let authorized = false;
    const context = {
      runQuery: async (ref: never, args: never) => {
        const result = await (
          actor.as.query as unknown as (...a: unknown[]) => Promise<unknown>
        )(ref, args);
        if (!authorized) {
          authorized = true;
          await t.run(async (c) => {
            if (state === "disabled")
              await c.db.patch(actor.memberId, { active: false });
            if (state === "demoted")
              await c.db.patch(actor.memberId, { role: "viewer" });
            if (state === "revoked") await c.db.delete(actor.sessionId);
          });
        }
        return result;
      },
      runMutation: (ref: never, args: never) =>
        (actor.as.mutation as unknown as (...a: unknown[]) => Promise<unknown>)(
          ref,
          args,
        ),
    };
    const fn = create as unknown as {
      _handler: (ctx: unknown, args: unknown) => Promise<unknown>;
    };
    await expectCode(
      fn._handler(context, {
        email: "new@example.com",
        name: "New",
        role: "admin",
        temporaryPassword: "Temp-pass1",
      }),
      state === "demoted" ? "FORBIDDEN" : "UNAUTHENTICATED",
    );
    expect(await t.run((c) => c.db.query("authAccounts").collect())).toEqual(
      [],
    );
    expect(await t.run((c) => c.db.query("members").collect())).toHaveLength(1);
    expect(await t.run((c) => c.db.query("auditLog").collect())).toEqual([]);
  },
);
