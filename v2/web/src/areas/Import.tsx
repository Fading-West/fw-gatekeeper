// /people/import: People > Import workers. Upload .xlsx/.csv or paste cells, check the preview, import in batches
// (workers.importRoster, CONTRACT 5.4). Parsing and matching are domain/roster.ts; the server re-checks every row.
import { useMutation, useQuery } from "convex/react";
import { type DragEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { C, type RosterImportResult, type RosterImportRow, type WorkerRow } from "../../../domain";
import {
  columnLabels, detectMapping, extractRows, FIELD_LABEL, FIELDS, type Field, type Grid, type Mapping, parseText, type PlanRow, planImport,
  type SheetRow, templateCsv,
} from "../../../domain/roster";
import { api } from "../convex";
import { downloadCsv } from "../lib/csv";
import { errorText } from "../lib/errors";
import { clearImportDraft, peekImportDraft } from "../lib/importDraft";
import { Link } from "../lib/router";
import { useSession } from "../lib/session";
import { Boundary, Button, Checkbox, cx, Empty, List, Loading, Notice, Pill, Section, Select, type Tone } from "../ui";
import type { Sheet } from "../lib/xlsx";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

export default function Import() {
  const { canEdit } = useSession();
  return (
    <div>
      <Link href="/people" className="mb-2 inline-flex min-h-8 items-center text-sm font-semibold text-action">
        ‹ People
      </Link>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">Import workers</h1>
          <p className="mt-0.5 text-sm text-muted">Add or update many workers at once from Excel or a CSV file. Nothing changes until you press Import.</p>
        </div>
        {canEdit && <Button onClick={() => downloadCsv("worker-import-template.csv", templateCsv())}>Download template</Button>}
      </header>
      {canEdit ? (
        <Boundary>
          <Importer />
        </Boundary>
      ) : (
        <Empty title="Your account can't import workers.">An admin or supervisor can.</Empty>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- source

type Source = { kind: "paste" } | { kind: "file"; id: number; fileName: string; sheets: Sheet[]; sheet: number };

let fileCounter = 0;

async function readFile(file: File): Promise<Extract<Source, { kind: "file" }>> {
  if (file.size > MAX_FILE_BYTES) throw new Error("This file is too large. Save just the worker list as .xlsx or .csv.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  let sheets: Sheet[];
  if (name.endsWith(".xls")) throw new Error("Old .xls files can't be read. In Excel, choose File > Save As > Excel Workbook (.xlsx).");
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const { readXlsx } = await import("../lib/xlsx");
    sheets = readXlsx(bytes);
  } else {
    let text = new TextDecoder("utf-8").decode(bytes);
    // Excel on Windows saves "CSV" (not "CSV UTF-8") as Windows-1252.
    if (text.includes("�")) text = new TextDecoder("windows-1252").decode(bytes);
    sheets = [{ name: file.name, hidden: false, rows: parseText(text, "file") }];
  }
  // Never a hidden sheet: the picker lists visible ones only, so the selection always matches what it shows.
  const visible = sheets.map((s, i) => ({ s, i })).filter(({ s }) => !s.hidden);
  if (!visible.length) throw new Error("Every sheet in this workbook is hidden. In Excel, unhide the worker list (right-click a sheet tab > Unhide), save, and choose the file again.");
  const sheet = (visible.find(({ s }) => hasData(s.rows)) ?? visible[0]).i;
  return { kind: "file", id: ++fileCounter, fileName: file.name, sheets, sheet };
}

const hasData = (grid: Grid) => grid.some((r) => r.some((c) => c.trim()));

function Importer() {
  const { isAdmin } = useSession();
  const workers = useQuery(api.workers.list, { includeInactive: isAdmin ? true : undefined });
  const schedules = useQuery(api.schedules.list, {});
  const [draft] = useState(peekImportDraft);
  useEffect(() => clearImportDraft(), []);
  const [source, setSource] = useState<Source>({ kind: "paste" });
  const [paste, setPaste] = useState(draft?.text ?? "");
  const [readError, setReadError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const importRoster = useMutation(api.workers.importRoster);
  // Leaving the page stops the run after the batch in flight (rows already sent are applied; nothing more is sent).
  const mounted = useRef(true);
  const fileRead = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; fileRead.current += 1; };
  }, []);
  // Started from the click (never from an effect, which React may run twice): one batch at a time, from wherever the
  // last attempt stopped. A retried batch is safe: rows already applied come back "unchanged".
  const start = async (rows: PlanRow[], from: RosterImportResult[] = []) => {
    let results = from;
    setJob({ rows, results, error: null });
    for (let i = results.length; i < rows.length && mounted.current; i += C.rosterImport.batchRows) {
      try {
        results = [...results, ...(await importRoster({ rows: rows.slice(i, i + C.rosterImport.batchRows).map(toArg) }))];
        if (mounted.current) setJob({ rows, results, error: null });
      } catch (e) {
        if (mounted.current) setJob({ rows, results, error: errorText(e) });
        return;
      }
    }
  };

  const open = async (file: File | undefined) => {
    if (!file) return;
    const request = ++fileRead.current;
    const current = () => mounted.current && request === fileRead.current;
    setReadError(null);
    setReading(true);
    try {
      const next = await readFile(file);
      if (current()) setSource(next);
    } catch (e) {
      if (current()) setReadError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current()) setReading(false);
    }
  };

  const departments = useMemo(
    () => [...(workers ?? []).map((w) => w.department), ...(schedules ?? []).map((s) => s.department ?? "")],
    [workers, schedules],
  );
  const grid: Grid = useMemo(
    () => (source.kind === "file" ? source.sheets[source.sheet].rows : parseText(paste, "paste")),
    [source, paste],
  );

  if (job) {
    const reset = () => { setJob(null); setSource({ kind: "paste" }); setPaste(""); };
    return <Run job={job} workers={workers} onRetry={() => start(job.rows, job.results)} onDone={reset} />;
  }
  const sourceKey = source.kind === "file" ? `${source.id}:${source.sheet}` : "paste";
  const empty = !hasData(grid);
  return (
    <>
      <SourcePicker source={source} setSource={setSource} paste={paste} setPaste={setPaste} open={open} reading={reading} error={readError} />
      {empty ? null : workers === undefined || schedules === undefined ? (
        <Loading rows={4} label="Loading workers" />
      ) : (
        <Preview
          key={sourceKey}
          grid={grid}
          workers={workers}
          departments={departments}
          initialDepartment={draft?.department ?? ""}
          onImport={(rows) => void start(rows)}
        />
      )}
    </>
  );
}

function SourcePicker(p: {
  source: Source; setSource: (s: Source) => void; paste: string; setPaste: (s: string) => void;
  open: (f: File | undefined) => void; reading: boolean; error: string | null;
}) {
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    p.open(e.dataTransfer.files[0]);
  };
  const file = p.source.kind === "file" ? p.source : null;
  const sheets = file ? file.sheets.map((s, i) => ({ s, i })).filter(({ s }) => !s.hidden) : [];
  const hiddenWithData = file ? file.sheets.filter((s) => s.hidden && hasData(s.rows)).map((s) => s.name) : [];
  const emptySheet = !file ? null : hasData(file.sheets[file.sheet].rows) ? null
    : sheets.some(({ s }) => hasData(s.rows)) ? "This sheet is empty. Pick another sheet."
    : hiddenWithData.length ? `This workbook's data is on hidden sheets only (${hiddenWithData.join(", ")}). In Excel, unhide the sheet (right-click a sheet tab > Unhide), save, and choose the file again.`
    : "This file has no rows to import.";
  return (
    <section className="mb-5 rounded-lg border border-line bg-surface p-4">
      {file ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-muted">File</p>
            <p className="truncate font-semibold">{file.fileName}</p>
          </div>
          {sheets.length > 1 && (
            <Select label="Sheet" value={file.sheet} onChange={(e) => p.setSource({ ...file, sheet: Number(e.target.value) })} className="sm:w-56">
              {sheets.map(({ s, i }) => (
                <option key={i} value={i}>
                  {s.name}
                </option>
              ))}
            </Select>
          )}
          <Button onClick={() => p.setSource({ kind: "paste" })}>Choose another</Button>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <label
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={drop}
            className={cx(
              "flex min-h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed px-4 py-5 text-center",
              // The file input is visually hidden inside this label: show keyboard focus on the label instead.
              "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-action",
              over ? "border-action bg-action/5" : "border-line hover:border-ink/40",
            )}
          >
            <span className="font-semibold text-action">{p.reading ? "Reading…" : "Choose a file"}</span>
            <span className="text-[13px] text-muted">Excel (.xlsx) or CSV. You can also drop it here.</span>
            <input
              type="file"
              accept=".xlsx,.csv,.tsv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="sr-only"
              onChange={(e) => { p.open(e.target.files?.[0]); e.target.value = ""; }}
            />
          </label>
          <div className="flex flex-col gap-1">
            <label htmlFor="import-paste" className="text-sm font-medium">
              Or paste cells from Excel, or one name per line
            </label>
            <textarea
              id="import-paste"
              value={p.paste}
              onChange={(e) => p.setPaste(e.target.value)}
              rows={5}
              placeholder={"Name\tEmployee ID\tDepartment\nAna Ruiz\t1042\tFraming"}
              spellCheck={false}
              className="min-h-28 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-[13px] text-ink placeholder:text-muted/70 focus:border-action"
            />
          </div>
        </div>
      )}
      {emptySheet && <div className="mt-3"><Notice tone="crit">{emptySheet}</Notice></div>}
      {p.error && <div className="mt-3"><Notice tone="crit">{p.error}</Notice></div>}
    </section>
  );
}

// ---------------------------------------------------------------- preview

const GROUPS: { kind: PlanRow["kind"]; title: string }[] = [
  { kind: "new", title: "New" },
  { kind: "update", title: "Will update" },
  { kind: "problem", title: "Problems" },
  { kind: "unchanged", title: "Unchanged" },
];

function Preview({ grid, workers, departments, initialDepartment, onImport }: {
  grid: Grid; workers: WorkerRow[]; departments: string[]; initialDepartment: string; onImport: (rows: PlanRow[]) => void;
}) {
  const { isAdmin } = useSession();
  const [override, setOverride] = useState<{ sig: string; mapping: Mapping } | null>(null);
  const [defaultDepartment, setDefaultDepartment] = useState(initialDepartment);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const auto = useMemo(() => detectMapping(grid), [grid]);
  // A column choice holds only while the sheet's headings and detected columns stay the same: a different paste starts
  // from what that text's own headings say. (A file or sheet change remounts this component.)
  const sig = useMemo(() => JSON.stringify([auto, columnLabels(grid, auto.headerRow)]), [grid, auto]);
  const mapping = override?.sig === sig ? override.mapping : auto;
  const setMapping = (m: Mapping) => setOverride({ sig, mapping: m });
  const rows = useMemo(() => extractRows(grid, mapping), [grid, mapping]);
  const known = useMemo(() => [...new Set(departments.map((d) => d.trim()).filter(Boolean))].sort(), [departments]);
  const plan = useMemo(
    () => planImport(rows, workers, { defaultDepartment, canChangeExisting: isAdmin, departments: known }),
    [rows, workers, defaultDepartment, isAdmin, known],
  );
  // A tick belongs to the row's content and match, not its line number: when the text or the columns change, a row
  // that now reads differently (another worker on row 2) starts from its default again; reactivations stay opt-in.
  const byLine = useMemo(() => new Map(rows.map((r) => [r.line, r])), [rows]);
  const pickKey = (r: PlanRow) => rowKey(byLine.get(r.line), r.workerId);
  const included = (r: PlanRow) => (r.kind === "new" || r.kind === "update" ? picked[pickKey(r)] ?? r.include : false);
  const chosen = plan.rows.filter(included);
  const hasName = mapping.columns.name !== null || mapping.columns.first !== null || mapping.columns.last !== null;
  const needsDepartment = rows.some((r) => !r.department);
  const waiting = plan.rows.filter((r) => r.needsDepartment).length;
  const problems = plan.rows.filter((r) => r.kind === "problem");
  const problemNote = problems.length && problems.every((r) => r.needsDepartment)
    ? "Pick a department above to include these."
    : waiting ? "Pick a department above for rows without one; fix the others in the sheet." : "Fix these in the sheet; they are not imported.";
  const count = (k: PlanRow["kind"]) => plan.rows.filter((r) => r.kind === k).length;

  return (
    <>
      <section className="mb-5 rounded-lg border border-line bg-surface p-4">
        <div className="grid gap-4 md:grid-cols-2">
          {needsDepartment && (
            <DepartmentPicker value={defaultDepartment} onChange={setDefaultDepartment} departments={known} missing={rows.filter((r) => !r.department).length} waiting={waiting} />
          )}
          <Columns grid={grid} mapping={mapping} setMapping={setMapping} needsName={!hasName} />
        </div>
      </section>

      <div className="sticky top-12 z-10 -mx-4 mb-4 border-y border-line bg-paper/95 px-4 py-3 backdrop-blur md:top-0 md:mx-0 md:rounded-lg md:border">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <p className="flex-1 text-sm" aria-live="polite">
            {rows.length} {rows.length === 1 ? "row" : "rows"}: <b>{count("new")} new</b>, <b>{count("update")} to update</b>, {count("unchanged")} unchanged
            {count("problem") > 0 && <>, <span className="font-semibold text-crit">{count("problem")} with problems</span></>}.
          </p>
          <Button variant="primary" disabled={!chosen.length} onClick={() => onImport(chosen)}>
            {chosen.length ? `Import ${chosen.length} ${chosen.length === 1 ? "worker" : "workers"}` : waiting ? "Pick a department first" : "Nothing to import"}
          </Button>
        </div>
      </div>

      {!hasName && <div className="mb-4"><Notice tone="crit">Choose which column holds the names.</Notice></div>}
      {GROUPS.map((g) => {
        const list = plan.rows.filter((r) => r.kind === g.kind);
        if (!list.length) return null;
        const body = (
          <List>
            {list.map((r) => (
              <PlanItem key={r.line} r={r} checked={included(r)} onChange={(v) => setPicked((p) => ({ ...p, [pickKey(r)]: v }))} />
            ))}
          </List>
        );
        return g.kind === "unchanged" ? (
          <Fold key={g.kind} title={`Unchanged (${list.length})`}>{body}</Fold>
        ) : (
          <Section key={g.kind} title={`${g.title} (${list.length})`} aside={g.kind === "problem" ? problemNote : undefined}>
            {body}
          </Section>
        );
      })}
      {plan.notInSheet.length > 0 && (
        <Fold title={`Active workers not in this sheet (${plan.notInSheet.length})`}>
          <p className="mb-2 text-sm text-muted">They stay as they are. An import never deactivates anyone.</p>
          <List>
            {plan.notInSheet.map((w) => (
              <li key={w.workerId} className="px-4 py-2 text-[15px]">
                {w.name}
                <span className="text-[13px] text-muted">
                  {" "}{w.department}
                  {w.employeeId && `, ID ${w.employeeId}`}
                </span>
              </li>
            ))}
          </List>
        </Fold>
      )}
    </>
  );
}

const rowKey = (r: SheetRow | undefined, workerId: string | null) =>
  JSON.stringify([r?.line, r?.name, r?.employeeId, r?.department, workerId]);

function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="mb-6">
      <summary className="mb-2 cursor-pointer text-base font-semibold">{title}</summary>
      {children}
    </details>
  );
}

function DepartmentPicker({ value, onChange, departments, missing, waiting }: {
  value: string; onChange: (v: string) => void; departments: string[]; missing: number; waiting: number;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="import-department" className="text-sm font-medium">
        Department for rows without one
      </label>
      <input
        id="import-department"
        list="import-departments"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Pick or type a department"
        aria-describedby="import-department-hint"
        aria-invalid={waiting > 0 || undefined}
        className={`min-h-10 w-full rounded-md border bg-surface px-3 text-[15px] text-ink placeholder:text-muted/70 focus:border-action ${waiting ? "border-crit border-2" : "border-line"}`}
      />
      <datalist id="import-departments">
        {departments.map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
      {waiting > 0 && (
        <p className="text-[13px] font-semibold text-crit">
          Pick or type one to import {waiting === 1 ? "the 1 new worker" : `the ${waiting} new workers`} without a department.
        </p>
      )}
      <p id="import-department-hint" className="text-[13px] text-muted">
        {missing} {missing === 1 ? "row has" : "rows have"} no department. New workers get this one; existing workers keep theirs. Schedules are matched by department.
      </p>
    </div>
  );
}

function Columns({ grid, mapping, setMapping, needsName }: { grid: Grid; mapping: Mapping; setMapping: (m: Mapping) => void; needsName: boolean }) {
  // Open while no name column is chosen, and stays open once open (picking the name column must not snap it shut).
  const [open, setOpen] = useState(needsName);
  const [wasNeeded, setWasNeeded] = useState(needsName);
  if (needsName !== wasNeeded) {
    setWasNeeded(needsName);
    if (needsName) setOpen(true);
  }
  const labels = columnLabels(grid, mapping.headerRow);
  const found = FIELDS.filter((f) => mapping.columns[f] !== null).map((f) => FIELD_LABEL[f].toLowerCase());
  const set = (f: Field, v: string) => setMapping({ ...mapping, columns: { ...mapping.columns, [f]: v === "" ? null : Number(v) } });
  const headerChoices = Math.min(grid.length, 30);
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="md:col-start-2">
      <summary className="cursor-pointer text-sm font-medium">
        Columns <span className="font-normal text-muted">({found.length ? `${mapping.headerRow < 0 ? "guessed" : "found"}: ${found.join(", ")}` : "none found"}). Change</span>
      </summary>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Select label="Headings are on" value={mapping.headerRow} onChange={(e) => setMapping({ ...mapping, headerRow: Number(e.target.value) })}>
          <option value={-1}>No headings</option>
          {Array.from({ length: headerChoices }, (_, r) => (
            <option key={r} value={r}>
              Row {r + 1}
            </option>
          ))}
        </Select>
        {FIELDS.map((f) => (
          <Select key={f} label={FIELD_LABEL[f]} value={mapping.columns[f] ?? ""} onChange={(e) => set(f, e.target.value)}>
            <option value="">Not in the sheet</option>
            {labels.map((l, c) => (
              <option key={c} value={c}>
                {l}
              </option>
            ))}
          </Select>
        ))}
      </div>
      <p className="mt-2 text-[13px] text-muted">A full name like “Ruiz, Ana” is read as Ana Ruiz. Use First and Last name when they are in separate columns.</p>
    </details>
  );
}

const FIELD_TEXT = { name: "Name", employeeId: "Employee ID", department: "Department", active: "Status" } as const;

function PlanItem({ r, checked, onChange }: { r: PlanRow; checked: boolean; onChange: (v: boolean) => void }) {
  const selectable = r.kind === "new" || r.kind === "update";
  const detail = [r.department || "No department", r.employeeId && `ID ${r.employeeId}`].filter(Boolean).join(", ");
  const label = (
    <>
      <span className="font-medium">{r.name || "(no name)"}</span>
      <span className="text-[13px] text-muted"> row {r.line}</span>
      {r.reactivate && <Pill tone="warn" className="ml-2">Will reactivate</Pill>}
      <span className="block text-[13px] text-muted">{detail}</span>
    </>
  );
  return (
    <li className="px-4 py-2.5">
      {selectable ? (
        <Checkbox
          label={label}
          checked={checked}
          onChange={onChange}
          hint={r.reactivate ? "Inactive worker. Tick to reactivate and update." : undefined}
        />
      ) : (
        <div className="pl-8 text-[15px]">{label}</div>
      )}
      {r.kind === "update" && r.changes.length > 0 && (
        <ul className="mt-1 pl-8 text-[13px]">
          {r.changes.map((c) => (
            <li key={c.field}>
              {FIELD_TEXT[c.field]}: <span className="text-muted line-through">{c.from || "none"}</span> → <b>{c.to || "none"}</b>
            </li>
          ))}
        </ul>
      )}
      {r.problem && <p className="mt-1 pl-8 text-[13px] font-medium text-crit">{r.problem}</p>}
    </li>
  );
}

// ---------------------------------------------------------------- run + summary

const toArg = (r: PlanRow): RosterImportRow => ({
  key: r.line, name: r.name, employeeId: r.employeeId, department: r.sendDepartment,
  match: (r.workerId as RosterImportRow["match"]) ?? null, reactivate: r.reactivate,
});

type Job = { rows: PlanRow[]; results: RosterImportResult[]; error: string | null };

function Run({ job, workers, onRetry, onDone }: { job: Job; workers: WorkerRow[] | undefined; onRetry: () => void; onDone: () => void }) {
  const { rows, results, error } = job;
  const done = results.length;
  const finished = done >= rows.length;
  const byLine = new Map(rows.map((r) => [r.line, r]));
  const n = (s: RosterImportResult["status"]) => results.filter((r) => r.status === s).length;
  const reactivated = results.filter((r) => r.reactivated).length;
  const notDone = results.filter((r) => r.status === "skipped" || r.status === "failed");
  const live = new Map((workers ?? []).map((w) => [w.workerId, w]));
  const needFace = results.filter((r) => {
    if (!r.workerId || (r.status !== "created" && r.status !== "updated" && r.status !== "unchanged")) return false;
    const w = live.get(r.workerId);
    return r.status === "created" ? !w || !w.enrolled : !!w && w.active && (!w.enrolled || w.needsReenroll);
  });
  const pct = Math.round((done / rows.length) * 100);

  return (
    <section aria-live="polite">
      <h2 className="mb-2 text-base font-semibold">{finished ? "Import finished" : error ? "Import stopped" : "Importing…"}</h2>
      <div className="mb-1 h-2.5 overflow-hidden rounded-full bg-line" role="progressbar" aria-valuemin={0} aria-valuemax={rows.length} aria-valuenow={done} aria-label="Import progress">
        <div className={cx("h-full rounded-full transition-[width]", error && !finished ? "bg-warn" : "bg-action")} style={{ width: `${pct}%` }} />
      </div>
      <p className="mb-4 text-sm text-muted">
        {done} of {rows.length} rows
      </p>
      {error && !finished && (
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex-1"><Notice tone="crit">{error} Rows already imported are kept; trying again is safe.</Notice></div>
          <Button variant="primary" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
      <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Added" value={n("created")} tone="ok" />
        <Stat label={reactivated ? `Updated (${reactivated} reactivated)` : "Updated"} value={n("updated")} tone="action" />
        <Stat label="Already up to date" value={n("unchanged")} tone="info" />
        <Stat label="Not imported" value={notDone.length} tone={notDone.length ? "crit" : "info"} />
      </div>
      {finished && needFace.length > 0 && (
        <Section title={`${needFace.length} ${needFace.length === 1 ? "worker needs" : "workers need"} a face enrolled`} aside={<Link href="/people?show=needs_face" className="font-semibold text-action hover:underline">See all</Link>}>
          <List>
            {needFace.slice(0, 8).map((r) => (
              <li key={r.key}>
                <Link href={`/people/${r.workerId}?enroll=1`} className="flex items-center gap-3 px-4 py-2.5 no-underline hover:bg-paper">
                  <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{live.get(r.workerId!)?.name ?? byLine.get(r.key)?.name}</span>
                  <span className="text-sm font-semibold text-action">Enroll face</span>
                </Link>
              </li>
            ))}
          </List>
          {needFace.length > 8 && <p className="mt-2 text-sm text-muted">and {needFace.length - 8} more.</p>}
        </Section>
      )}
      {notDone.length > 0 && (
        <Section title={`Not imported (${notDone.length})`}>
          <List>
            {notDone.map((r) => (
              <li key={r.key} className="px-4 py-2.5">
                <p className="text-[15px] font-medium">
                  {byLine.get(r.key)?.name} <span className="text-[13px] font-normal text-muted">row {r.key}</span>
                </p>
                <p className="text-[13px] text-crit">{r.message}</p>
              </li>
            ))}
          </List>
        </Section>
      )}
      {finished && (
        <div className="flex flex-wrap gap-2">
          <Link href="/people" className="inline-flex min-h-10 items-center rounded-md border border-action bg-action px-3.5 text-sm font-semibold text-white no-underline hover:bg-action-strong">
            Back to People
          </Link>
          <Button onClick={onDone}>Import another list</Button>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: Tone }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
      <p className={cx("text-2xl font-bold", tone === "ok" ? "text-ok" : tone === "crit" && value ? "text-crit" : "text-ink")}>{value}</p>
      <p className="text-[13px] text-muted">{label}</p>
    </div>
  );
}
