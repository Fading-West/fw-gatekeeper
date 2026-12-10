// Convex Auth: invite-only password sign-in (R-AUTH-02/03). Owner: builder A.
// Sign-up and reset flows are refused; accounts are created by members.create / devtools.bootstrapAdmin.
import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";
import { C } from "../domain/constants";
import type { MutationCtx } from "./_generated/server";
import { fail } from "./lib";

export const passwordProvider = Password({
  profile(params) {
    if (params.flow !== "signIn") throw new Error("Accounts are created by an administrator.");
    return { email: String(params.email ?? "").trim().toLowerCase() };
  },
});

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [passwordProvider],
  signIn: { maxFailedAttempsPerHour: C.accounts.maxFailedPasswordAttemptsPerHour },
  callbacks: {
    async beforeSessionCreation(ctx, { userId }) {
      const db = (ctx as unknown as MutationCtx).db;
      const member = await db.query("members").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
      // ConvexError, so the sign-in page can say so (a plain Error reaches the browser as "Server Error").
      if (!member?.active) fail("FORBIDDEN", "This account is turned off. Ask an admin to turn it back on.");
    },
  },
});
