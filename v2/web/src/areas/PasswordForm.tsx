// Change own password (used by the forced change screen and Settings).
import { useAuthActions } from "@convex-dev/auth/react";
import { useAction } from "convex/react";
import { type FormEvent, useState } from "react";
import { C } from "../../../domain";
import { api } from "../convex";
import { passwordProblem } from "../lib/validate";
import { Button, Notice, TextInput, useRun } from "../ui";

type Change = (a: { currentPassword: string; newPassword: string }) => Promise<null>;
type Auth = Pick<ReturnType<typeof useAuthActions>, "signIn" | "signOut">;

/**
 * The backend ends every session on a password change, this one included (as v1 did), so sign straight
 * back in. Sign out first: Convex Auth only hands the websocket a new token when the signed-in state
 * flips, so signing in over the revoked session would keep sending the old one.
 */
export async function changeThenSignIn(change: Change, auth: Auth, email: string, currentPassword: string, newPassword: string) {
  await change({ currentPassword, newPassword });
  await auth.signOut();
  await auth.signIn("password", { email, password: newPassword, flow: "signIn" });
}

export function PasswordForm({ email, submitLabel = "Change password" }: { email: string; submitLabel?: string }) {
  const change = useAction(api.members.changePassword);
  const auth = useAuthActions();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [done, setDone] = useState(false);
  const { run, busy, error, setError } = useRun();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = passwordProblem(next) ?? (next !== repeat ? "The two new passwords don't match." : null);
    if (problem) return setError(problem);
    const ok = await run(() => changeThenSignIn(change, auth, email, current, next).then(() => true));
    if (ok) {
      setDone(true);
      setCurrent("");
      setNext("");
      setRepeat("");
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <TextInput label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      <TextInput
        label="New password"
        type="password"
        autoComplete="new-password"
        hint={`At least ${C.accounts.minPasswordLength} characters, with ${C.accounts.passwordRule}.`}
        value={next}
        onChange={(e) => setNext(e.target.value)}
      />
      <TextInput label="New password again" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
      {error && <Notice tone="crit">{error}</Notice>}
      {done && !error && <Notice tone="ok">Password changed. Other devices are signed out.</Notice>}
      <Button type="submit" variant="primary" busy={busy} disabled={!current || !next || !repeat}>
        {submitLabel}
      </Button>
    </form>
  );
}
