// workers.importRoster (People > Import workers, CONTRACT 5.4): parity with create/update/setActive, per-row results,
// idempotent reruns, ID conflicts, opt-in reactivation, audit rows, and the batch bound.
import { describe, expect, test, vi } from "vitest";
import type { RosterImportRow } from "../domain/api";
import { C } from "../domain/constants";
import { SAME_NAME } from "../domain/roster";
import { addDays, factoryDateOf, wallTimeToInstant } from "../domain/time";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { recomputeWorker } from "./engine";
import { addMember, addSchedule, addWorker, codeOf, setup, type T } from "./test.helpers";

let key = 0;
const row = (a: Partial<RosterImportRow> & { name: string }): RosterImportRow => ({
  key: ++key, employeeId: null, department: null, match: null, reactivate: false, ...a,
});
const workers = (t: T) => t.run((ctx) => ctx.db.query("workers").collect());
const auditRows = (t: T) => t.run((ctx) => ctx.db.query("auditLog").collect());
const counter = (t: T) => t.run(async (ctx) => (await ctx.db.query("rosterCounter").first())?.value ?? 0);
const patchWorker = (t: T, id: Id<"workers">, p: { employeeId?: string | null; active?: boolean; deactivatedAt?: number | null }) => t.run((ctx) => ctx.db.patch(id, p));
const fields = (w: { name: string; employeeId: string | null; department: string; active: boolean }) =>
  ({ name: w.name, employeeId: w.employeeId, department: w.department, active: w.active });

describe("workers.importRoster", () => {
  test("new rows store exactly what workers.create stores, with the same audit row and today's shift", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    await addSchedule(t, { start: "07:00", end: "15:30", department: "Framing" });
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [row({ name: "  Ana   Ruiz ", employeeId: " e1042 ", department: " Framing " })],
    });
    expect(res).toEqual([{ key, status: "created", workerId: expect.any(String), reactivated: false, code: null, message: null }]);

    const t2 = setup();
    const admin2 = await addMember(t2, "admin");
    await addSchedule(t2, { start: "07:00", end: "15:30", department: "Framing" });
    await admin2.as.mutation(api.workers.create, { name: "Ana   Ruiz", employeeId: " e1042 ", department: " Framing " });
    // Both keep inner spacing as sent (the dashboard's sheet parser collapses it before sending).
    const [imported] = await workers(t);
    const [created] = await workers(t2);
    expect(fields(imported)).toEqual(fields(created));
    expect(imported).toMatchObject({ template: null, deactivatedAt: null, rosterSequence: 1 });
    const shifts = await t.run((ctx) => ctx.db.query("shifts").collect());
    const shifts2 = await t2.run((ctx) => ctx.db.query("shifts").collect());
    expect(shifts.map((s) => s.factoryDate)).toEqual(shifts2.map((s) => s.factoryDate));
    const [a] = await auditRows(t);
    expect(a).toMatchObject({ action: "workers.create", targetTable: "workers", targetId: imported._id, actorMemberId: admin.memberId });
    expect(JSON.parse(a.details!)).toEqual({ name: "Ana   Ruiz", employeeId: "E1042", department: "Framing", via: "import" });
  });

  test("a new row without a department stores none, exactly as workers.create does", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const res = await admin.as.mutation(api.workers.importRoster, { rows: [row({ name: "Nia Okoro" })] });
    expect(res).toEqual([{ key, status: "created", workerId: expect.any(String), reactivated: false, code: null, message: null }]);
    const t2 = setup();
    const admin2 = await addMember(t2, "admin");
    await admin2.as.mutation(api.workers.create, { name: "Nia Okoro", department: null });
    expect(fields((await workers(t))[0])).toEqual({ name: "Nia Okoro", employeeId: null, department: "", active: true });
    expect(fields((await workers(t))[0])).toEqual(fields((await workers(t2))[0]));
  });

  test("validation matches create/update: same codes and messages, reported per row while the rest of the batch applies", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const bad = [{ name: "   " }, { name: "x".repeat(201) }];
    const res = await admin.as.mutation(api.workers.importRoster, { rows: [...bad.map((b) => row(b)), row({ name: "Nia Okoro", department: "Paint" })] });
    for (const [i, b] of bad.entries()) {
      const viaCreate = await admin.as.mutation(api.workers.create, { ...b, department: "Paint" }).catch((e) => e.data);
      expect(res[i]).toMatchObject({ status: "failed", code: viaCreate.code, message: viaCreate.message, workerId: null });
    }
    expect(res[2]).toMatchObject({ status: "created" });
    expect((await workers(t)).map((w) => w.name)).toEqual(["Nia Okoro"]);
  });

  test("matches by employee ID only; a rerun of the same batch changes nothing", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const byId = await addWorker(t, { name: "Marcus Bell", department: "Framing" });
    await patchWorker(t, byId, { employeeId: "E1001" });
    const priya = await addWorker(t, { name: "Priya Nair", department: "Electrical" });
    await patchWorker(t, priya, { employeeId: "E1002" });
    const rows = [
      row({ name: "Marcus Bell", employeeId: "e1001", department: "Paint", match: byId }), // department change
      row({ name: "priya nair", employeeId: "E1002", department: null, match: priya }), // by ID, name differs in case only: keeps both
      row({ name: "Tomás Ortega", employeeId: "E1003", department: "Drywall" }),
    ];
    const first = await admin.as.mutation(api.workers.importRoster, { rows });
    expect(first.map((r) => r.status)).toEqual(["updated", "unchanged", "created"]);
    const after = await workers(t);
    expect(after.map(fields)).toEqual([
      { name: "Marcus Bell", employeeId: "E1001", department: "Paint", active: true },
      { name: "Priya Nair", employeeId: "E1002", department: "Electrical", active: true },
      { name: "Tomás Ortega", employeeId: "E1003", department: "Drywall", active: true },
    ]);
    const update = (await auditRows(t)).find((a) => a.action === "workers.update" && a.targetId === byId)!;
    expect(JSON.parse(update.details!)).toEqual({
      before: { name: "Marcus Bell", employeeId: "E1001", department: "Framing" }, after: { name: "Marcus Bell", employeeId: "E1001", department: "Paint" }, via: "import",
    });
    const before = { audit: (await auditRows(t)).length, roster: await counter(t), workers: after };
    // A retried batch (the new row still says match: null) and the sheet imported again both come back unchanged.
    const again = await admin.as.mutation(api.workers.importRoster, { rows });
    expect(again.map((r) => r.status)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(again[2].workerId).toBe(first[2].workerId);
    expect({ audit: (await auditRows(t)).length, roster: await counter(t), workers: await workers(t) }).toEqual(before);
  });

  test("a name alone never identifies a worker: a namesake row is skipped with no write and no audit, and the rest applies", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const priya = await addWorker(t, { name: "Priya Nair", department: "Electrical" }); // no employee ID
    const beth = await addWorker(t, { name: "Beth Turner", department: "Framing" });
    await patchWorker(t, beth, { active: false, deactivatedAt: 1 });
    const grace = await addWorker(t, { name: "Grace Liu", department: "Electrical" });
    await patchWorker(t, grace, { employeeId: "E1012" });
    const before = { workers: await workers(t), roster: await counter(t) };
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [
        row({ name: "priya nair", department: "Paint", match: priya }), // no ID: would have changed her department
        row({ name: "Priya Nair", employeeId: "E1002", match: priya }), // an ID nobody has: would have given her E1002
        row({ name: "Beth Turner", department: "Paint", match: beth, reactivate: true }), // would have reactivated her
        row({ name: "Grace Liu", employeeId: "E9999", match: grace }), // a namesake with a different ID
        row({ name: "Grace Liu", department: "Paint" }), // previewed as new: still a namesake
        row({ name: "Nia Okoro", employeeId: "E2001", department: "Paint" }),
      ],
    });
    expect(res.slice(0, 5)).toEqual([0, 1, 2, 3, 4].map((i) => ({
      key: key - 5 + i, status: "skipped", workerId: null, reactivated: false, code: null, message: SAME_NAME,
    })));
    expect(res[5]).toMatchObject({ status: "created" });
    const after = await workers(t);
    expect(after.slice(0, 3)).toEqual(before.workers);
    expect(after.slice(3).map(fields)).toEqual([{ name: "Nia Okoro", employeeId: "E2001", department: "Paint", active: true }]);
    expect(await counter(t)).toBe(before.roster + 1);
    expect((await auditRows(t)).map((a) => [a.action, a.targetId])).toEqual([["workers.create", res[5].workerId]]);
  });

  test("an employee ID match still updates and reactivates, keeping the stored spelling of the name", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const beth = await addWorker(t, { name: "Beth Turner", department: "Framing" });
    await patchWorker(t, beth, { employeeId: "E1014", active: false, deactivatedAt: 1 });
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [row({ name: "beth  turner", employeeId: "e1014", department: "Paint", match: beth, reactivate: true })],
    });
    expect(res).toMatchObject([{ status: "updated", workerId: beth, reactivated: true, message: null }]);
    expect(fields((await workers(t))[0])).toEqual({ name: "Beth Turner", employeeId: "E1014", department: "Paint", active: true });
    expect((await auditRows(t)).map((a) => a.action)).toEqual(["workers.activate", "workers.update"]);
  });

  test("ID conflicts and ambiguous names are skipped with a reason, never applied", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const marcus = await addWorker(t, { name: "Marcus Bell", department: "Framing" });
    await patchWorker(t, marcus, { employeeId: "E1001" });
    const priya = await addWorker(t, { name: "Priya Nair", department: "Electrical" });
    await patchWorker(t, priya, { employeeId: "E1002" });
    await addWorker(t, { name: "Sam Lee", department: "Yard" });
    await addWorker(t, { name: "Sam Lee", department: "Paint" });
    const before = await workers(t);
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [
        row({ name: "Priya Nair", employeeId: "E1001", match: marcus }), // E1001 is Marcus's; Priya is someone else
        row({ name: "Priya Nair", employeeId: "E2002", match: priya }), // a namesake: Priya has E1002
        row({ name: "Sam Lee", department: "Yard" }), // two Sam Lees
      ],
    });
    expect(res.map((r) => r.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(res[0].message).toBe("Employee ID E1001 belongs to Marcus Bell, but Priya Nair is a different worker.");
    expect(res[1].message).toBe(SAME_NAME);
    expect(res[2].message).toMatch(/2 workers are named Sam Lee/);
    expect(await workers(t)).toEqual(before);
    expect(await auditRows(t)).toEqual([]);
  });

  test("a row whose match changed since the preview is skipped, not applied to someone else", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const ana = await addWorker(t, { name: "Ana Ruiz", department: "Framing" });
    await patchWorker(t, ana, { employeeId: "E1" });
    const other = await addWorker(t, { name: "Dee Walker", department: "Framing" });
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [
        row({ name: "Ana Ruiz", employeeId: "E1", department: "Paint" }), // previewed as new; Ana now exists with another department
        row({ name: "Ana Ruiz", employeeId: "E1", department: "Paint", match: other }), // previewed against a different worker
        row({ name: "Gone Worker", department: "Paint", match: ana }), // previewed as an update; no such worker now
      ],
    });
    expect(res.map((r) => [r.status, r.message])).toEqual([
      ["skipped", "This worker changed since the preview. Check the preview again."],
      ["skipped", "This worker changed since the preview. Check the preview again."],
      ["skipped", "This worker changed since the preview. Check the preview again."],
    ]);
    expect((await workers(t)).map((w) => w.department)).toEqual(["Framing", "Framing"]);
  });

  test("an inactive match is reactivated only when the row asks and the caller is an admin", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const sup = await addMember(t, "supervisor");
    const beth = await addWorker(t, { name: "Beth Turner", department: "Framing" });
    await patchWorker(t, beth, { employeeId: "E1014", active: false, deactivatedAt: 1 });
    const ask = (reactivate: boolean) => row({ name: "Beth Turner", employeeId: "E1014", department: "Paint", match: beth, reactivate });

    expect(await admin.as.mutation(api.workers.importRoster, { rows: [ask(false)] })).toMatchObject([{ status: "skipped", workerId: beth }]);
    expect(await sup.as.mutation(api.workers.importRoster, { rows: [ask(true)] })).toMatchObject([{ status: "failed", code: "FORBIDDEN" }]);
    expect(fields((await workers(t))[0])).toEqual({ name: "Beth Turner", employeeId: "E1014", department: "Framing", active: false });
    expect(await auditRows(t)).toEqual([]);

    expect(await admin.as.mutation(api.workers.importRoster, { rows: [ask(true)] })).toMatchObject([{ status: "updated", reactivated: true }]);
    expect((await workers(t))[0]).toMatchObject({ active: true, deactivatedAt: null, department: "Paint" });
    expect((await auditRows(t)).map((a) => a.action)).toEqual(["workers.activate", "workers.update"]);
    expect(await admin.as.mutation(api.workers.importRoster, { rows: [ask(true)] })).toMatchObject([{ status: "unchanged" }]);
  });

  test("reactivation with a department change is one write: one roster bump, one recompute on the new department, no phantom exception", async () => {
    vi.useFakeTimers();
    try {
      // 10:00 in the factory: a worker active in Framing (07:00-15:30) without a punch would be a missing arrival.
      const tz = C.factory.defaultTimezone;
      const day = factoryDateOf(Date.parse("2026-12-09T17:00:00Z"), tz);
      vi.setSystemTime(wallTimeToInstant(day, "10:00", tz));
      const t = setup();
      const admin = await addMember(t, "admin");
      await addSchedule(t, { start: "07:00", end: "15:30", department: "Framing" });
      const beth = await addWorker(t, { name: "Beth Turner", department: "Framing", joinedAt: 0 });
      await patchWorker(t, beth, { employeeId: "E1014", active: false, deactivatedAt: 1 });
      const roster = await counter(t);
      const res = await admin.as.mutation(api.workers.importRoster, { rows: [row({ name: "Beth Turner", employeeId: "E1014", department: "Paint", match: beth, reactivate: true })] });
      expect(res).toMatchObject([{ status: "updated", reactivated: true }]);
      expect(await counter(t)).toBe(roster + 1);
      expect((await workers(t))[0]).toMatchObject({ active: true, deactivatedAt: null, department: "Paint", rosterSequence: roster + 1 });
      expect(await t.run((ctx) => ctx.db.query("exceptions").collect())).toEqual([]);
      expect((await auditRows(t)).map((a) => [a.action, JSON.parse(a.details!)])).toEqual([
        ["workers.activate", { via: "import" }],
        ["workers.update", { before: { name: "Beth Turner", employeeId: "E1014", department: "Framing" }, after: { name: "Beth Turner", employeeId: "E1014", department: "Paint" }, via: "import" }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a full batch of workers with many future shift rows stays inside Convex's limits; later dates recompute in scheduled pages", async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ transactionLimits: true });
      const admin = await addMember(t, "admin");
      const tz = C.factory.defaultTimezone;
      const today = factoryDateOf(Date.now(), tz);
      const N = C.rosterImport.batchRows;
      const FUTURE = 60;
      const ids: Id<"workers">[] = [];
      for (let i = 0; i < N; i++) {
        const id = await addWorker(t, { name: `Worker ${i}`, department: "Framing", joinedAt: 0 });
        ids.push(id);
        await t.run(async (ctx) => {
          // Stored future rows (v1 accepted future-dated punches); without their punches a recompute removes them.
          for (let d = 1; d <= FUTURE; d++) {
            await ctx.db.insert("shifts", {
              workerId: id, factoryDate: addDays(today, d), intervals: [], openInRef: null, openInAt: null, hoursMs: null, withheld: [],
              overnightFrom: null, firstInAt: null, lastOutAt: null, punchCount: 1, scheduleId: null, assignment: "none", arrival: "unscheduled",
              minutesLate: null, presence: "none", computedAt: 0,
            });
          }
          await ctx.db.patch(id, { employeeId: `E${i}`, active: false, deactivatedAt: 1 });
        });
      }
      const res = await admin.as.mutation(api.workers.importRoster, {
        rows: ids.map((id, i) => row({ name: `Worker ${i}`, employeeId: `E${i}`, department: "Paint", match: id, reactivate: true })),
      });
      expect(res.every((r) => r.status === "updated" && r.reactivated)).toBe(true);
      // Later dates are left to the scheduled pages (startWorkerLater, tracked for closeouts), which finish them.
      const future = await t.run(async (ctx) => (await ctx.db.query("shifts").collect()).filter((s) => s.factoryDate > today).length);
      expect(future).toBe(N * FUTURE);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.run((ctx) => ctx.db.query("shifts").collect())).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);

  test("a supervisor's row that matches an inactive worker says an admin must reactivate them", async () => {
    const t = setup();
    const sup = await addMember(t, "supervisor");
    const beth = await addWorker(t, { name: "Beth Turner", department: "Framing" });
    await patchWorker(t, beth, { employeeId: "E1014", active: false, deactivatedAt: 1 });
    // The supervisor's preview (active workers only) planned the row as new.
    const res = await sup.as.mutation(api.workers.importRoster, { rows: [row({ name: "beth turner", employeeId: "E1014", department: "Paint" })] });
    expect(res).toEqual([{
      key, status: "skipped", workerId: null, reactivated: false, code: null,
      message: "Matches an inactive worker. An admin must reactivate them before this row can be imported.",
    }]);
    expect(fields((await workers(t))[0])).toEqual({ name: "Beth Turner", employeeId: "E1014", department: "Framing", active: false });
    expect(await auditRows(t)).toEqual([]);
  });

  test("a supervisor adds workers but cannot change existing ones (R-AUTH-01); unchanged rows pass", async () => {
    const t = setup();
    const sup = await addMember(t, "supervisor");
    const ana = await addWorker(t, { name: "Ana Ruiz", department: "Framing" });
    await patchWorker(t, ana, { employeeId: "E1" });
    const res = await sup.as.mutation(api.workers.importRoster, {
      rows: [
        row({ name: "Ana Ruiz", employeeId: "E1", department: "Paint", match: ana }),
        row({ name: "Ana Ruiz", employeeId: "E1", department: "framing", match: ana }),
        row({ name: "Nia Okoro", department: "Paint" }),
      ],
    });
    expect(res.map((r) => [r.status, r.code])).toEqual([["failed", "FORBIDDEN"], ["unchanged", null], ["created", null]]);
    expect(res[0].message).toBe("Only an admin can change a worker's name, employee ID or department.");
    expect((await workers(t)).map(fields)).toEqual([
      { name: "Ana Ruiz", employeeId: "E1", department: "Framing", active: true },
      { name: "Nia Okoro", employeeId: null, department: "Paint", active: true },
    ]);
  });

  test("two rows of one batch for the same new person create one worker", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [row({ name: "Nia Okoro", employeeId: "E7", department: "Paint" }), row({ name: "Nia Okoro", employeeId: "E7", department: "Yard" })],
    });
    expect(res.map((r) => r.status)).toEqual(["created", "skipped"]);
    expect(await workers(t)).toHaveLength(1);
  });

  test("batches are bounded", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const many = (n: number) => Array.from({ length: n }, (_, i) => row({ name: `Worker ${i}`, department: "Paint" }));
    expect(await codeOf(admin.as.mutation(api.workers.importRoster, { rows: many(C.rosterImport.batchRows + 1) }))).toBe("INVALID_ARGUMENT");
    expect(await codeOf(admin.as.mutation(api.workers.importRoster, { rows: [] }))).toBe("INVALID_ARGUMENT");
    expect(await workers(t)).toEqual([]);
  });

  test("a full batch of the costliest rows (reactivate + department change, with punches and future shifts) fits in half the query limit", async () => {
    const t = setup({ transactionLimits: { databaseQueries: 2048 } });
    const admin = await addMember(t, "admin");
    const tz = C.factory.defaultTimezone;
    const today = factoryDateOf(Date.now(), tz);
    await addSchedule(t, { start: "07:00", end: "15:30", department: "Framing" });
    await addSchedule(t, { start: "06:00", end: "14:30", department: "Paint" });
    const N = C.rosterImport.batchRows;
    const ids: Id<"workers">[] = [];
    for (let i = 0; i < N; i++) {
      const id = await addWorker(t, { name: `Worker ${i}`, department: "Framing", joinedAt: 0 });
      ids.push(id);
      await t.run(async (ctx) => {
        for (const [n, date] of [today, addDays(today, 1), addDays(today, 2), addDays(today, 3)].entries()) {
          await ctx.db.insert("punches", {
            workerId: id, kioskId: null, type: "in", source: "manual", occurredAt: wallTimeToInstant(date, "07:01", tz), receivedAt: 0, factoryDate: date,
            idempotencyKey: `k${i}-${n}`, score: null, margin: null, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
          });
        }
        await recomputeWorker(ctx as unknown as MutationCtx, id, [today, addDays(today, 1), addDays(today, 2), addDays(today, 3)]);
        await ctx.db.patch(id, { employeeId: `E${i}`, active: false, deactivatedAt: 1 });
      });
    }
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: ids.map((id, i) => row({ name: `Worker ${i}`, employeeId: `E${i}`, department: "Paint", match: id, reactivate: true })),
    });
    expect(res.every((r) => r.status === "updated" && r.reactivated)).toBe(true);
    const later = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", ids[0]).gt("factoryDate", today)).collect());
    expect(later.length).toBeGreaterThan(0);
  }, 60_000);
});
