// Small shared UI pieces. Styling tokens live in index.css (@theme).
import {
  Component,
  type ButtonHTMLAttributes,
  type ErrorInfo,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { errorText } from "./lib/errors";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
export { cx };

// ---------------------------------------------------------------- buttons

type Variant = "primary" | "secondary" | "quiet" | "danger";
const VARIANT: Record<Variant, string> = {
  primary: "bg-action text-white hover:bg-action-strong border-action",
  secondary: "bg-surface text-ink border-line hover:border-ink/40",
  quiet: "bg-transparent text-action border-transparent hover:bg-action/8",
  danger: "bg-surface text-crit border-crit/40 hover:bg-crit-bg",
};

export function Button({
  variant = "secondary",
  busy,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex min-h-10 items-center justify-center gap-2 rounded-md border px-3.5 text-sm font-semibold whitespace-nowrap",
        "disabled:cursor-not-allowed disabled:opacity-50",
        VARIANT[variant],
        className,
      )}
      {...rest}
    >
      {busy ? "Working…" : children}
    </button>
  );
}

// ---------------------------------------------------------------- form fields

/** Class names of a text field's input, for inputs laid out by hand inside a Field. */
export const control =
  "w-full min-h-10 rounded-md border border-line bg-surface px-3 text-[15px] text-ink placeholder:text-muted/70 focus:border-action";

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  children: (id: string, describedBy: string | undefined) => ReactNode;
  className?: string;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      {children(id, hintId)}
      {hint && (
        <p id={hintId} className="text-[13px] text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function TextInput({ label, hint, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: ReactNode }) {
  return (
    <Field label={label} hint={hint} className={className}>
      {(id, d) => <input id={id} aria-describedby={d} className={control} {...rest} />}
    </Field>
  );
}

export function TextArea({ label, hint, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: ReactNode }) {
  return (
    <Field label={label} hint={hint} className={className}>
      {(id, d) => <textarea id={id} aria-describedby={d} rows={2} className={cx(control, "py-2")} {...rest} />}
    </Field>
  );
}

export function Select({
  label,
  hint,
  className,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: ReactNode }) {
  return (
    <Field label={label} hint={hint} className={className}>
      {(id, d) => (
        <select id={id} aria-describedby={d} className={control} {...rest}>
          {children}
        </select>
      )}
    </Field>
  );
}

export function Checkbox({ label, checked, onChange, hint }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className="flex gap-3">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-5 shrink-0 accent-action"
      />
      <label htmlFor={id} className="text-[15px] text-ink">
        {label}
        {hint && <span className="block text-[13px] text-muted">{hint}</span>}
      </label>
    </div>
  );
}

// ---------------------------------------------------------------- status

export type Tone = "crit" | "warn" | "ok" | "info" | "action";
const TONE: Record<Tone, string> = {
  crit: "bg-crit-bg text-crit",
  warn: "bg-warn-bg text-warn",
  ok: "bg-ok-bg text-ok",
  info: "bg-info-bg text-muted",
  action: "bg-action/10 text-action",
};

export function Pill({ tone = "info", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex items-center rounded px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap", TONE[tone], className)}>
      {children}
    </span>
  );
}

/** Inline result line after an action. */
export function Notice({ tone, children }: { tone: "crit" | "ok"; children: ReactNode }) {
  return (
    <p role={tone === "crit" ? "alert" : "status"} className={cx("rounded-md px-3 py-2 text-sm", TONE[tone])}>
      {children}
    </p>
  );
}

// ---------------------------------------------------------------- layout

export function PageHeader({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-bold tracking-tight text-ink">{title}</h1>
        {sub && <p className="mt-0.5 text-sm text-muted">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Section({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("mb-6", className)}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {aside && <div className="text-sm text-muted">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/** A bordered list with dividers. Children are rows. */
export function List({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cx("divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface", className)}>{children}</ul>;
}

export function Loading({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="overflow-hidden rounded-lg border border-line bg-surface">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 border-b border-line px-4 py-3.5 last:border-0">
          <div className="h-3 w-1/3 animate-pulse rounded bg-line motion-reduce:animate-none" />
          <div className="h-3 w-1/5 animate-pulse rounded bg-line/70 motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-line bg-surface/60 px-4 py-6 text-center">
      <p className="font-medium text-ink">{title}</p>
      {children && <div className="mt-1 text-sm text-muted">{children}</div>}
    </div>
  );
}

export class Boundary extends Component<{ children: ReactNode; label?: string }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }
  render() {
    if (this.state.error == null) return this.props.children;
    return (
      <div role="alert" className="rounded-lg border border-crit/30 bg-crit-bg px-4 py-4 text-sm text-crit">
        <p className="font-semibold">{this.props.label ?? "This part of the page didn't load."}</p>
        <p className="mt-1">{errorText(this.state.error)}</p>
        <button type="button" className="mt-2 font-semibold underline" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    );
  }
}

// ---------------------------------------------------------------- actions

/** Wrap an async call with busy + plain error text. */
export function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { run, busy, error, setError };
}

/** Modal built on <dialog>: focus trap, Esc to close, and focus return come from the browser. */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={onClose}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-xl border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-ink/40"
    >
      {open && (
        <div className="p-5">
          <h2 id={titleId} className="mb-3 text-lg font-semibold">
            {title}
          </h2>
          {children}
        </div>
      )}
    </dialog>
  );
}

/** Confirm a destructive or important action, optionally asking for a reason. */
export function Confirm({
  open,
  onClose,
  title,
  body,
  confirmLabel,
  danger,
  reasonLabel,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  reasonLabel?: string;
  onConfirm: (reason: string) => Promise<unknown>;
}) {
  const [reason, setReason] = useState("");
  const { run, busy, error, setError } = useRun();
  // One Confirm can serve many targets (Undo on any correction of the day), so each opening starts empty: no reason
  // or error left from the last target. Adjusted while rendering, React's "state from previous renders" pattern.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setReason("");
      setError(null);
    }
  }
  // A request can still be pending after Cancel. Its result belongs to the opening that sent it: once that opening
  // closes, a late error or success must not reach a later opening or close whatever the parent shows next (one
  // dialog state serves several dialogs in Kiosks). Advanced during commit, before any later result can arrive.
  const opening = useRef(0);
  useLayoutEffect(() => {
    opening.current++;
  }, [open]);
  const submit = async () => {
    const sentBy = opening.current;
    const ok = await run(async () => {
      await onConfirm(reason.trim());
      return true;
    });
    if (opening.current !== sentBy) {
      setError(null);
      return;
    }
    if (ok) {
      setReason("");
      onClose();
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <div className="flex flex-col gap-4">
        <div className="text-[15px] text-ink">{body}</div>
        {reasonLabel && <TextArea label={reasonLabel} value={reason} onChange={(e) => setReason(e.target.value)} required />}
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant={danger ? "danger" : "primary"} busy={busy} disabled={!!reasonLabel && !reason.trim()} onClick={submit}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Copy text; returns a button that says "Copied" briefly. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}
