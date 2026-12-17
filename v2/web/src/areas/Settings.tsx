// /settings: your account (password, kiosk PIN), accounts (admin), factory (admin), short help.
import { useAction, useMutation, useQuery } from "convex/react";
import { type FormEvent, useState } from "react";
import { C, type MemberRow, type Role } from "../../../domain";
import { api } from "../convex";
import { ROLE_HELP, ROLE_TEXT } from "../lib/labels";
import { useSession } from "../lib/session";
import { formatDate, formatDateTime, factoryDateOf } from "../lib/time";
import { passwordProblem, pinProblem } from "../lib/validate";
import { Boundary, Button, Confirm, Dialog, Empty, List, Loading, Notice, PageHeader, Pill, Section, Select, TextInput, useRun } from "../ui";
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
          Used at a kiosk to enter a scan by hand, enroll a face, or open the kiosk's admin screen.{" "}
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
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<MemberRow["memberId"] | null>(null);
  const editing = rows?.find((m) => m.memberId === editingId); // live row: reflects saves made in the dialog
  return (
    <Section
      title="Accounts"
      aside={
        <Button variant="quiet" className="min-h-8 px-2" onClick={() => setAdding(true)}>
          Invite someone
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
      {adding && <Invite onClose={() => setAdding(false)} />}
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

function tempPasswordHint() {
  return `They must change it when they first sign in. ${C.accounts.minPasswordLength}+ characters with ${C.accounts.passwordRule}.`;
}

function Invite({ onClose }: { onClose: () => void }) {
  const create = useAction(api.members.create);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("supervisor");
  const [password, setPassword] = useState("");
  const { run, busy, error, setError } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.includes("@") || !name.trim()) return setError("Enter a name and an email address.");
    const p = passwordProblem(password);
    if (p) return setError(p);
    if (await run(() => create({ email: email.trim().toLowerCase(), name: name.trim(), role, temporaryPassword: password }).then(() => true))) onClose();
  };
  return (
    <Dialog open onClose={onClose} title="Invite someone">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <TextInput label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <RoleSelect value={role} onChange={setRole} />
        <TextInput label="Temporary password" type="text" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} hint={tempPasswordHint()} />
        <p className="text-[13px] text-muted">Give them the password in person or by phone. No email is sent.</p>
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
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState<"disable" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const { run, busy, error, setError } = useRun();
  const self = m.memberId === me.memberId;
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setDone(null);
    if (await run(() => fn().then(() => true))) setDone(msg);
  };
  return (
    <Dialog open onClose={onClose} title={m.name}>
      <div className="flex flex-col gap-5">
        <div className="flex items-end gap-2">
          <RoleSelect value={role} onChange={setRole} />
          <Button busy={busy} disabled={role === m.role} onClick={() => act(() => update({ memberId: m.memberId, role }), "Role changed.")}>
            Save role
          </Button>
        </div>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const p = passwordProblem(password);
            if (p) return setError(p);
            void act(() => reset({ memberId: m.memberId, temporaryPassword: password }), "Password reset. They're signed out everywhere.");
          }}
        >
          <TextInput label="New temporary password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} hint={tempPasswordHint()} className="flex-1" />
          <Button type="submit" busy={busy} disabled={!password} className="mb-[1.6rem]">
            Reset
          </Button>
        </form>
        <div className="flex flex-wrap gap-2">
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
  ["People", "Add workers and enroll their face with this device's camera (with their consent; no photo is kept). Schedules decide who is expected and when."],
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
