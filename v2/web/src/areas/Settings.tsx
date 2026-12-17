// /settings: your account (password, kiosk PIN), accounts (admin), factory (admin), short help.
import { useAction, useMutation, useQuery } from "convex/react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { C, type MemberRow, type Role } from "../../../domain";
import { api } from "../convex";
import { ROLE_HELP, ROLE_TEXT } from "../lib/labels";
import { useSession } from "../lib/session";
import { formatDate, formatDateTime, factoryDateOf } from "../lib/time";
import { copySelection, copyText } from "../lib/clipboard";
import { generateTempPassword } from "../lib/tempPassword";
import { emailProblem, passwordProblem, pinProblem } from "../lib/validate";
import { Boundary, Button, Confirm, control, cx, Dialog, Empty, Field, List, Loading, Notice, PageHeader, Pill, Section, Select, TextInput, useRun } from "../ui";
import { PasswordForm } from "./PasswordForm";

export default function Settings() {
  const { me, isAdmin, canEdit } = useSession();
  return (
    <div>
      <PageHeader title="Settings" />
      <Boundary>
        <Recompute />
      </Boundary>
      <div className="grid grid-cols-1 gap-x-8 lg:grid-cols-2">
        <div>
          <Section title="Your password">
            <div className="rounded-lg border border-line bg-surface p-4">
              <PasswordForm email={me.email} />
            </div>
          </Section>
          {canEdit && <KioskPin />}
          {isAdmin && <Factory />}
        </div>
        <div>
          {isAdmin && (
            <Boundary>
              <Accounts />
            </Boundary>
          )}
          <Help />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- kiosk PIN

function KioskPin() {
  const { me } = useSession();
  const setPin = useAction(api.members.setKioskPin);
  const clearPin = useMutation(api.members.clearKioskPin);
  const [pin, setPinValue] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const { run, busy, error, setError } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = pinProblem(pin);
    if (p) return setError(p);
    setDone(null);
    if (await run(() => setPin({ pin }).then(() => true))) {
      setPinValue("");
      setDone("PIN saved. Kiosks accept it after their next update, usually within a minute.");
    }
  };
  return (
    <Section title="Your kiosk PIN">
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
        <p className="text-sm text-muted">
          Use this PIN in Supervisor mode to clock workers in or out manually.{" "}
          {me.kioskPinMustBeReset ? "" : me.hasKioskPin ? "You have a PIN set." : "You don't have one yet."}
        </p>
        {me.kioskPinMustBeReset && (
          <Notice tone="crit">
            Your PIN must be set again. It was set before kiosks switched to a safer PIN check, so no kiosk accepts it. Set a PIN below (it can be the same one).
          </Notice>
        )}
        <TextInput
          label={me.hasKioskPin ? "New PIN" : "PIN"}
          inputMode="numeric"
          autoComplete="off"
          type="password"
          maxLength={C.pin.maxLength}
          value={pin}
          onChange={(e) => setPinValue(e.target.value.replace(/\D/g, ""))}
          hint={`${C.pin.minLength} to ${C.pin.maxLength} digits. ${C.pin.maxFailedAttempts} wrong tries lock the kiosk's PIN pad for ${C.pin.lockoutSeconds / 60} minutes.`}
          className="max-w-56"
        />
        {error && <Notice tone="crit">{error}</Notice>}
        {done && !error && <Notice tone="ok">{done}</Notice>}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" busy={busy} disabled={!pin}>
            {me.hasKioskPin ? "Change PIN" : "Set PIN"}
          </Button>
          {me.hasKioskPin && (
            <Button variant="quiet" className="text-crit" onClick={() => setConfirmClear(true)}>
              Remove PIN
            </Button>
          )}
        </div>
      </form>
      <Confirm
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="Remove your kiosk PIN?"
        body="You won't be able to use kiosk supervisor features until you set a new one."
        confirmLabel="Remove PIN"
        danger
        onConfirm={() => clearPin({ memberId: me.memberId })}
      />
    </Section>
  );
}

// ---------------------------------------------------------------- attendance updates (R-SYS-01)

/** Shown only while a schedule-change recompute has stopped without finishing. Admins can restart it. */
function Recompute() {
  const { isAdmin, tz } = useSession();
  const status = useQuery(api.jobs.status, {});
  const retry = useMutation(api.jobs.retry);
  const [done, setDone] = useState(false);
  const { run, busy, error } = useRun();
  if (!status?.stopped) return done ? <Notice tone="ok">Attendance is updating again.</Notice> : null;
  return (
    <Section title="Attendance updates">
      <div className="flex flex-col gap-3 rounded-lg border border-crit bg-surface p-4">
        <p className="text-sm">
          <span className="font-semibold text-crit">Attendance stopped updating after a schedule change</span>
          {status.stoppedSince !== null && <> (last progress {formatDateTime(status.stoppedSince, tz)})</>}. Some days may still show the old schedule.
          Signing off days is not held up by it.
        </p>
        {isAdmin ? (
          <div>
            <Button variant="primary" busy={busy} onClick={() => run(() => retry({}).then(() => setDone(true)))}>
              Recompute again
            </Button>
          </div>
        ) : (
          <p className="text-[13px] text-muted">Ask an admin to recompute it from this page.</p>
        )}
        {error && <Notice tone="crit">{error}</Notice>}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- factory

function Factory() {
  const { settings } = useSession();
  const update = useMutation(api.settings.update);
  const [name, setName] = useState(settings.factoryName);
  const [tz, setTz] = useState(settings.timezone);
  const [saved, setSaved] = useState(false);
  const { run, busy, error } = useRun();
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [settings.timezone];
  const dirty = name !== settings.factoryName || tz !== settings.timezone;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const ok = await run(() =>
      update({ factoryName: name.trim() || undefined, timezone: settings.timezoneEditable && tz !== settings.timezone ? tz : undefined }).then(() => true),
    );
    if (ok) setSaved(true);
  };
  return (
    <Section title="Factory">
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
        <TextInput label="Factory name" value={name} onChange={(e) => setName(e.target.value)} />
        {settings.timezoneEditable ? (
          <Select label="Time zone" value={tz} onChange={(e) => setTz(e.target.value)} hint="Can only be changed before the first scan is recorded.">
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, " ")}
              </option>
            ))}
          </Select>
        ) : (
          <p className="text-sm">
            <span className="font-medium">Time zone:</span> {settings.timezone.replace(/_/g, " ")}
            <span className="block text-[13px] text-muted">Locked because scans have been recorded. Every date in the records depends on it.</span>
          </p>
        )}
        {error && <Notice tone="crit">{error}</Notice>}
        {saved && !dirty && <Notice tone="ok">Saved.</Notice>}
        <div>
          <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

// ---------------------------------------------------------------- accounts

function Accounts() {
  const rows = useQuery(api.members.list, {});
  const { me, tz } = useSession();
  const [adding, setAdding] = useState<Role | null>(null); // the role the add dialog starts on
  const [editingId, setEditingId] = useState<MemberRow["memberId"] | null>(null);
  const editing = rows?.find((m) => m.memberId === editingId); // live row: reflects saves made in the dialog
  const onlyAdmin = rows !== undefined && rows.filter((m) => m.active && m.role === "admin").length === 1;
  return (
    <Section
      title="Accounts"
      aside={
        <Button variant="primary" className="min-h-8 px-3" onClick={() => setAdding("supervisor")}>
          Add account
        </Button>
      }
    >
      {rows === undefined ? (
        <Loading rows={3} label="Loading accounts" />
      ) : rows.length === 0 ? (
        <Empty title="No accounts." />
      ) : (
        <List>
          {rows.map((m) => (
            <li key={m.memberId} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">
                  {m.name} {m.memberId === me.memberId && <span className="text-sm font-normal text-muted">(you)</span>}
                </p>
                <p className="truncate text-[13px] text-muted">
                  {m.email}, since {formatDate(factoryDateOf(m.createdAt, tz))}
                  {m.hasKioskPin && !m.kioskPinMustBeReset && ", has kiosk PIN"}
                  {m.kioskPinMustBeReset && <span className="text-crit">, PIN must be set again</span>}
                </p>
              </div>
              {m.active ? <Pill tone={m.role === "admin" ? "action" : "info"}>{ROLE_TEXT[m.role]}</Pill> : <Pill tone="crit">Disabled</Pill>}
              <Button variant="quiet" className="min-h-8 px-2" onClick={() => setEditingId(m.memberId)} aria-label={`Manage ${m.name}`}>
                Manage
              </Button>
            </li>
          ))}
        </List>
      )}
      {onlyAdmin && (
        <p className="mt-2 text-[13px] text-muted">
          You're the only admin. A second one can take over if you're away or locked out.{" "}
          <button type="button" className="font-semibold text-action hover:underline" onClick={() => setAdding("admin")}>
            Add an admin
          </button>
        </p>
      )}
      {adding && <AddAccount initialRole={adding} onClose={() => setAdding(null)} />}
      {editing && <Manage m={editing} onClose={() => setEditingId(null)} />}
    </Section>
  );
}

function RoleSelect({ value, onChange }: { value: Role; onChange: (r: Role) => void }) {
  return (
    <Select label="Role" value={value} onChange={(e) => onChange(e.target.value as Role)} hint={ROLE_HELP[value]}>
      {(C.accounts.roles as Role[]).map((r) => (
        <option key={r} value={r}>
          {ROLE_TEXT[r]}
        </option>
      ))}
    </Select>
  );
}

/** The three roles side by side with what each can do, one click to pick. */
function RolePicker({ value, onChange }: { value: Role; onChange: (r: Role) => void }) {
  const name = useId();
  return (
    <fieldset>
      <legend className="mb-1 text-sm font-medium text-ink">Role</legend>
      <div className="divide-y divide-line overflow-hidden rounded-md border border-line">
        {(C.accounts.roles as Role[]).map((r) => (
          <label key={r} className={cx("flex cursor-pointer items-start gap-3 px-3 py-2", value === r && "bg-action/8")}>
            <input type="radio" name={name} value={r} checked={value === r} onChange={() => onChange(r)} className="mt-1 size-4 shrink-0 accent-action" />
            <span className="min-w-0">
              <span className="block text-[15px] font-medium text-ink">{ROLE_TEXT[r]}</span>
              <span className="block text-[13px] text-muted">{ROLE_HELP[r]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** A generated temporary password, still editable, with a button for another one. */
function TempPasswordField({ label, value, onChange }: { label: string; value: string; onChange: (pw: string) => void }) {
  return (
    <Field label={label} hint={`Made for you. You can type your own instead: ${C.accounts.minPasswordLength}+ characters with ${C.accounts.passwordRule}.`}>
      {(id, d) => (
        <div className="flex flex-wrap gap-2">
          <input
            id={id}
            aria-describedby={d}
            autoComplete="off"
            spellCheck={false}
            className={cx(control, "w-auto min-w-36 flex-1 font-medium")}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          <Button onClick={() => onChange(generateTempPassword())}>New password</Button>
        </div>
      )}
    </Field>
  );
}

export interface SignInDetails {
  name: string;
  email: string;
  password: string;
  url: string;
}

/** The plain text the sign-in card copies, ready to paste into a text message or email. */
export function signInText(s: SignInDetails): string {
  return [
    `Gatekeeper sign-in for ${s.name}`,
    `Dashboard: ${s.url}`,
    `Email: ${s.email}`,
    `Temporary password: ${s.password}`,
    "You'll choose your own password when you first sign in.",
  ].join("\n");
}

const loginUrl = () => `${globalThis.location?.origin ?? ""}/login`;

/** Shown once after creating an account or resetting a password: what to hand over, and a way to copy it. */
function SignInCard({ details, intro, onDone, onAnother }: { details: SignInDetails; intro: string; onDone: () => void; onAnother?: () => void }) {
  const text = signInText(details);
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const [manualCopied, setManualCopied] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (copy !== "manual" || !area.current) return;
    area.current.focus();
    area.current.select();
    setManualCopied(copySelection());
  }, [copy]);
  return (
    <div className="flex flex-col gap-4">
      <Notice tone="ok">{intro}</Notice>
      <dl className="flex flex-col gap-2.5 rounded-lg border border-line bg-paper/60 p-4">
        {[
          ["Dashboard", details.url],
          ["Email", details.email],
          ["Temporary password", details.password],
        ].map(([k, v]) => (
          <div key={k}>
            <dt className="text-[13px] text-muted">{k}</dt>
            <dd className={cx("font-semibold [overflow-wrap:anywhere]", k === "Temporary password" ? "text-lg tracking-wide" : "text-[15px]")}>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-ink">
        No email is sent: give them these details yourself. They'll choose their own password the first time they sign in.
      </p>
      <p className="text-sm font-semibold text-warn">This password won't be shown again. Copy it before you close this.</p>
      {copy === "manual" && (
        <div className="flex flex-col gap-1">
          <label htmlFor="signin-copy-text" className="text-sm font-medium">
            {manualCopied ? "Copied. The text is also here:" : "This browser blocked copying. The text is selected: press Ctrl+C (⌘C on a Mac)."}
          </label>
          <textarea
            id="signin-copy-text"
            ref={area}
            readOnly
            rows={5}
            value={text}
            onFocus={(e) => e.target.select()}
            className={cx(control, "py-2 text-[13px]")}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="primary" onClick={async () => setCopy((await copyText(text)) ? "copied" : "manual")}>
          {copy === "copied" ? "Copied" : "Copy"}
        </Button>
        <div className="flex gap-2">
          {onAnother && <Button onClick={onAnother}>Add another</Button>}
          <Button onClick={onDone}>Done</Button>
        </div>
      </div>
    </div>
  );
}

function AddAccount({ initialRole, onClose }: { initialRole: Role; onClose: () => void }) {
  const create = useAction(api.members.create);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>(initialRole);
  const [password, setPassword] = useState(generateTempPassword);
  const [created, setCreated] = useState<SignInDetails & { role: Role } | null>(null);
  const { run, busy, error, setError } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    const em = email.trim().toLowerCase();
    if (!n || !em) return setError("Enter a name and an email address.");
    const p = emailProblem(em) ?? passwordProblem(password);
    if (p) return setError(p);
    if (await run(() => create({ email: em, name: n, role, temporaryPassword: password }).then(() => true)))
      setCreated({ name: n, email: em, password, url: loginUrl(), role });
  };
  const another = () => {
    setCreated(null);
    setName("");
    setEmail("");
    setPassword(generateTempPassword());
  };
  if (created)
    return (
      <Dialog open onClose={onClose} title="Account created">
        <SignInCard
          details={created}
          intro={`${created.name} can now sign in as ${created.role === "admin" ? "an" : "a"} ${ROLE_TEXT[created.role]}.`}
          onDone={onClose}
          onAnother={another}
        />
      </Dialog>
    );
  return (
    <Dialog open onClose={onClose} title="Add account">
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <TextInput label="Email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        <RolePicker value={role} onChange={setRole} />
        <TempPasswordField label="Temporary password" value={password} onChange={setPassword} />
        <p className="text-[13px] text-muted">No email is sent. Next you'll see the sign-in details to pass on.</p>
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>
            Create account
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Manage({ m, onClose }: { m: MemberRow; onClose: () => void }) {
  const { me } = useSession();
  const update = useMutation(api.members.update);
  const reset = useAction(api.members.resetPassword);
  const clearPin = useMutation(api.members.clearKioskPin);
  const [role, setRole] = useState<Role>(m.role);
  const [password, setPassword] = useState<string | null>(null); // null: the reset form is closed
  const [resetDone, setResetDone] = useState<SignInDetails | null>(null);
  const [confirm, setConfirm] = useState<"disable" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const { run, busy, error, setError } = useRun();
  const self = m.memberId === me.memberId;
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setDone(null);
    if (await run(() => fn().then(() => true))) setDone(msg);
  };
  const submitReset = async (e: FormEvent) => {
    e.preventDefault();
    if (password === null) return;
    const p = passwordProblem(password);
    if (p) return setError(p);
    setDone(null);
    if (await run(() => reset({ memberId: m.memberId, temporaryPassword: password }).then(() => true))) {
      setResetDone({ name: m.name, email: m.email, password, url: loginUrl() });
      setPassword(null);
    }
  };
  if (resetDone)
    return (
      <Dialog open onClose={onClose} title="Password reset">
        <SignInCard details={resetDone} intro={`${m.name}'s password was reset. They're signed out everywhere.`} onDone={onClose} />
      </Dialog>
    );
  return (
    <Dialog open onClose={onClose} title={m.name}>
      <div className="flex flex-col gap-5">
        <div className="flex items-end gap-2">
          <RoleSelect value={role} onChange={setRole} />
          <Button busy={busy} disabled={role === m.role} onClick={() => act(() => update({ memberId: m.memberId, role }), "Role changed.")}>
            Save role
          </Button>
        </div>
        {password !== null && (
          <form onSubmit={submitReset} className="flex flex-col gap-3 rounded-lg border border-line p-3" noValidate>
            <p className="text-sm">They're signed out everywhere and choose a new password at the next sign-in.</p>
            <TempPasswordField label="New temporary password" value={password} onChange={setPassword} />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={busy}>
                Reset password
              </Button>
              <Button variant="quiet" onClick={() => setPassword(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
        <div className="flex flex-wrap gap-2">
          {/* A reset ends every session, this one included, so the card with your new password would never show. */}
          {password === null && !self && <Button onClick={() => (setDone(null), setPassword(generateTempPassword()))}>Reset password</Button>}
          {m.hasKioskPin && (
            <Button busy={busy} onClick={() => act(() => clearPin({ memberId: m.memberId }), "Kiosk PIN removed.")}>
              Remove kiosk PIN
            </Button>
          )}
          {m.active ? (
            !self && (
              <Button variant="danger" onClick={() => setConfirm("disable")}>
                Disable account
              </Button>
            )
          ) : (
            <Button busy={busy} onClick={() => act(() => update({ memberId: m.memberId, active: true }), "Account enabled.")}>
              Enable account
            </Button>
          )}
        </div>
        {self && <p className="text-[13px] text-muted">To change your own password, use Your password on the Settings page.</p>}
        {error && <Notice tone="crit">{error}</Notice>}
        {done && !error && <Notice tone="ok">{done}</Notice>}
        <div className="flex justify-end">
          <Button onClick={onClose}>Close</Button>
        </div>
      </div>
      <Confirm
        open={confirm === "disable"}
        onClose={() => setConfirm(null)}
        title={`Disable ${m.name}?`}
        body={`They're signed out everywhere and can't sign in. Their kiosk PIN stops working for anything new; manual punches they recorded before now on a kiosk that was offline are still accepted if the kiosk uploads them within ${C.pin.previousPinGraceDays} days. Their past actions stay in the records.`}
        confirmLabel="Disable account"
        danger
        onConfirm={async () => {
          await update({ memberId: m.memberId, active: false });
          setDone("Account disabled.");
        }}
      />
    </Dialog>
  );
}

// ---------------------------------------------------------------- help

const HELP: [string, string][] = [
  ["Today", "Who's in, who's missing, and what needs you now. Tap a number to filter the worker list. Each item under Needs attention opens its fix."],
  [
    "Review",
    "Work one day at a time. Each item says what happened, why it's flagged, and the suggested fix. Fixes are corrections: the original scan is always kept, and any correction can be undone. When the list is clear, sign off the day.",
  ],
  ["People", import.meta.env.FWG_FACE_MODELS === "ready"
    ? "Add workers and enroll their face with this device's camera (with their consent; no photo is kept). Schedules decide who is expected and when."
    : "Add workers and manage schedules. Use Supervisor mode at the kiosk for manual punches."],
  ["Kiosks", "Green means working. A kiosk keeps recording when offline and uploads later. Admins issue each kiosk its credential and can tune how strict matching is."],
  ["Records", "Every scan as recorded, including removed ones. Export hours as a spreadsheet; days with a missing scan are left blank for review, never guessed."],
];

function Help() {
  return (
    <Section title="How it works">
      <dl className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4 text-sm">
        {HELP.map(([k, v]) => (
          <div key={k}>
            <dt className="font-semibold">{k}</dt>
            <dd className="text-muted">{v}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}
