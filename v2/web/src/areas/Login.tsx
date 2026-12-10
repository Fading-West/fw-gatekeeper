// /login: sign in, and the forced password change after an invite or reset.
import { useAuthActions } from "@convex-dev/auth/react";
import { type FormEvent, type ReactNode, useState } from "react";
import type { MeView } from "../../../domain";
import { Button, Notice, TextInput } from "../ui";
import { PasswordForm } from "./PasswordForm";

function Frame({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10">
      <div className="w-full max-w-sm">
        <p className="mb-6 text-sm font-semibold text-action">Gatekeeper</p>
        <h1 className="text-[28px] leading-tight font-bold tracking-tight">{title}</h1>
        <p className="mt-1 mb-6 text-[15px] text-muted">{sub}</p>
        {children}
      </div>
    </main>
  );
}

export default function Login() {
  const { signIn } = useAuthActions();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn("password", { email: email.trim().toLowerCase(), password, flow: "signIn" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      setError(
        /network|fetch|connect/i.test(msg)
          ? "Can't reach the server. Check the connection and try again."
          : /rate|too many/i.test(msg)
            ? "Too many attempts. Wait a few minutes and try again."
            : "That email and password don't match an account.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame title="Sign in" sub="Accounts are created by an admin. Ask one if you don't have yours yet.">
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextInput label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <TextInput label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        {error && <Notice tone="crit">{error}</Notice>}
        <Button type="submit" variant="primary" busy={busy} disabled={!email || !password}>
          Sign in
        </Button>
      </form>
    </Frame>
  );
}

export function ForcedPasswordChange({ me }: { me: MeView }) {
  const { signOut } = useAuthActions();
  return (
    <Frame title="Choose a new password" sub={`Welcome, ${me.name}. Replace the temporary password before you continue.`}>
      <PasswordForm email={me.email} submitLabel="Save and continue" />
      <button type="button" className="mt-6 text-sm font-semibold text-action hover:underline" onClick={() => void signOut()}>
        Sign out
      </button>
    </Frame>
  );
}
