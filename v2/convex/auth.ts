// SCAFFOLD STUB. Owner: builder A. Must implement R-AUTH-* (invite-only password sign-in,
// sessionRevokedAt cutoff, mustChangePassword gate). See CONTRACT.md section 5.1.
import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [Password],
});
