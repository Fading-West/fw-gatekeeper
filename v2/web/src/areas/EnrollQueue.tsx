// /people/enroll: choose who to enroll next, one person after another. ?dept= keeps a department between people.
import { useQuery } from "convex/react";
import { useState } from "react";
import { departmentLabel } from "../../../domain/workerFields";
import { api } from "../convex";
import { Link, setQuery, useLocation, withQuery } from "../lib/router";
import { useSession } from "../lib/session";
import { Button, Empty, List, Loading, Notice, PageHeader, Pill, Select } from "../ui";
import { matchesWorker } from "./workerFilter";

const sameDepartment = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export default function EnrollQueue() {
  const { canEdit } = useSession();
  const { query } = useLocation();
  const rows = useQuery(api.workers.list, {});
  const [search, setSearch] = useState("");
  const dept = query.get("dept") ?? "";

  const waiting = (rows ?? []).filter((w) => matchesWorker(w, "", "needs_face"));
  const inDept = dept ? waiting.filter((w) => sameDepartment(departmentLabel(w.department), dept)) : waiting;
  const visible = inDept.filter((w) => matchesWorker(w, search, "needs_face"));
  const departments = new Map(waiting.map((w) => [departmentLabel(w.department).toLowerCase(), departmentLabel(w.department)]));
  if (dept && !departments.has(dept.toLowerCase())) departments.set(dept.toLowerCase(), dept); // everyone there is done

  return (
    <div className="mx-auto max-w-xl">
      <Link href="/people" className="mb-2 inline-flex min-h-8 items-center text-sm font-semibold text-action">
        ‹ People
      </Link>
      <PageHeader
        title="Enroll faces"
        sub={rows && waiting.length > 0 ? `${waiting.length} ${waiting.length === 1 ? "person still needs" : "people still need"} a face. Choose who is in front of the camera.` : undefined}
      />
      {!canEdit ? (
        <Notice tone="crit">Only an admin or supervisor can enroll faces.</Notice>
      ) : import.meta.env.FWG_FACE_MODELS !== "ready" ? (
        <Notice tone="crit">Face enrollment is unavailable on this dashboard.</Notice>
      ) : rows === undefined ? (
        <Loading rows={6} label="Loading workers" />
      ) : waiting.length === 0 ? (
        <Empty title="Every active worker has a face." />
      ) : (
        <>
          <div className="mb-3 flex flex-col gap-3">
            {departments.size > 1 && (
              <Select label="Department" value={dept.toLowerCase()} onChange={(e) => setQuery({ dept: departments.get(e.target.value) ?? null })}>
                <option value="">All departments</option>
                {[...departments].sort((a, b) => a[1].localeCompare(b[1])).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </Select>
            )}
            <label>
              <span className="sr-only">Search people who need a face</span>
              <input
                type="search"
                placeholder="Search name or ID"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                // Ready to type on a laptop. On a phone the keyboard would cover the list.
                autoFocus={globalThis.matchMedia?.("(pointer: fine)").matches ?? false}
                className="min-h-11 w-full rounded-md border border-line bg-surface px-3 text-base"
              />
            </label>
          </div>
          {inDept.length === 0 ? (
            <Empty title={`Everyone in ${dept} has a face.`}>
              <Button className="mt-2" onClick={() => setQuery({ dept: null })}>Show all departments</Button>
            </Empty>
          ) : visible.length === 0 ? (
            <Empty title="No one who needs a face matches.">They may already be enrolled. Check them on the People page.</Empty>
          ) : (
            <List>
              {visible.map((w) => (
                <li key={w.workerId}>
                  <Link
                    href={withQuery(`/people/${w.workerId}?enroll=1&queue=1`, { dept })}
                    className="flex min-h-14 items-center gap-3 px-4 py-2.5 no-underline hover:bg-paper"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] font-medium">{w.name}</p>
                      <p className="break-words text-[13px] text-muted">
                        {departmentLabel(w.department)}
                        {w.employeeId ? `, ID ${w.employeeId}` : `, worker ${w.workerId}`}
                      </p>
                    </div>
                    {w.needsReenroll && <Pill tone="warn">Re-enroll face</Pill>}
                    <span aria-hidden className="text-muted">›</span>
                  </Link>
                </li>
              ))}
            </List>
          )}
        </>
      )}
    </div>
  );
}
