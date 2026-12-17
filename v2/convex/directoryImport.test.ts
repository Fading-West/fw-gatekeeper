// Local, in-memory compatibility check only. Only synthetic identities in convex-test.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { planDirectory } from "../scripts/import-directory";
import { api } from "./_generated/api";
import { addMember, expectCode, setup } from "./test.helpers";
import { insertWorker } from "./workers";

test("approved directory additions fit V2, preserve IDs and cannot be inserted twice", async () => {
  const read = (file: string) => readFileSync(new URL("../spec/fixtures/directory/" + file, import.meta.url), "utf8");
  const { candidate } = planDirectory(read("input.json"), read("review.json"), "2026-12-15");
  const t = setup();
  const insert = () => t.run(async ctx => {
    for (const row of candidate!.additions) await insertWorker(ctx, row);
  });
  await insert();
  const snapshot = () => t.run(ctx => ctx.db.query("workers").collect());
  const first = await snapshot();
  expect(first.map(w => w.employeeId).sort()).toEqual(["0009", "DEMO-08"]);
  expect(first.every(w => w.template === null && w.legacyId === null && w.active)).toBe(true);
  await expect(insert()).rejects.toThrow(/employee ID/i);
  expect(await snapshot()).toEqual(first);
});

test("worker IDs survive assigning, editing and clearing optional IDs on namesakes", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const details = { name: "Test Person", department: "Demo" };
  const create = (employeeId?: string | null) => as.mutation(api.workers.create,
    employeeId === undefined ? details : { ...details, employeeId });
  const { workerId: first } = await create();
  const { workerId: second } = await create(null);
  await create("   ");
  const list = () => as.query(api.workers.list, { includeInactive: true });
  const workers = await list();
  expect(new Set(workers.map(w => w.workerId)).size).toBe(3);
  expect(workers.every(w => w.employeeId === null && !w.enrolled)).toBe(true);

  const current = () => t.run(ctx => ctx.db.get(first));
  await as.mutation(api.workers.update, { expectedSequence: (await current())!.rosterSequence, workerId: first, employeeId: " ab-007 " });
  const assigned = await current();
  expect(assigned).toMatchObject({ _id: first, employeeId: "AB-007" });
  await expectCode(create("Ab-007"), "EMPLOYEE_ID_TAKEN");
  await expectCode(as.mutation(api.workers.update, { expectedSequence: 2, workerId: second, employeeId: " AB-007 " }), "EMPLOYEE_ID_TAKEN");
  await as.mutation(api.workers.update, { expectedSequence: (await current())!.rosterSequence, workerId: first, department: "Other" });
  expect((await current())?.employeeId).toBe("AB-007");
  await as.mutation(api.workers.update, { expectedSequence: (await current())!.rosterSequence, workerId: first, employeeId: " " });
  const cleared = await current();
  expect(cleared).toMatchObject({ _id: first, employeeId: null, template: null });
  expect(cleared!.rosterSequence).toBeGreaterThan(assigned!.rosterSequence);
  await as.mutation(api.workers.update, { expectedSequence: (await current())!.rosterSequence, workerId: first, employeeId: null });
  expect(await current()).toEqual(cleared);
  await as.mutation(api.workers.update, { expectedSequence: 2, workerId: second, employeeId: "0007" });
  await as.mutation(api.workers.setActive, { workerId: second, active: false });
  await expectCode(create(" 0007 "), "EMPLOYEE_ID_TAKEN");
  expect((await list()).find(w => w.workerId === second)).toMatchObject({ employeeId: "0007", active: false });
  expect(await current()).toEqual(cleared);
  expect(await list()).toHaveLength(3);
});

test("optional metadata never changes a namesake, status or binding on edit", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const supervisor = await addMember(t, "supervisor");
  const ids = [];
  for (const fields of [{}, { department: null, employeeId: null }, { department: " \t", employeeId: "  " }]) {
    const { workerId } = await as.mutation(api.workers.create, { name: "Synthetic Same", ...fields });
    ids.push(workerId);
    expect(await t.run(ctx => ctx.db.get(workerId))).toMatchObject({ department: "", employeeId: null, active: true });
  }
  expect(new Set(ids).size).toBe(3);
  const workerId = ids[0];
  const read = () => t.run(ctx => ctx.db.get(workerId));
  await as.mutation(api.workers.update, { expectedSequence: (await read())!.rosterSequence, workerId, department: " Test ", employeeId: " 0008 " });
  await as.mutation(api.workers.setActive, { workerId, active: false });
  await as.mutation(api.workers.update, { expectedSequence: (await read())!.rosterSequence, workerId, name: "Synthetic Updated" });
  expect(await read()).toMatchObject({ _id: workerId, department: "Test", employeeId: "0008", active: false });
  await expectCode(supervisor.as.mutation(api.workers.update, { expectedSequence: (await read())!.rosterSequence, workerId, department: null }), "FORBIDDEN");
  await as.mutation(api.workers.update, { expectedSequence: (await read())!.rosterSequence, workerId, department: null });
  const cleared = await read();
  expect(cleared).toMatchObject({ department: "", employeeId: "0008", active: false });
  await as.mutation(api.workers.update, { expectedSequence: (await read())!.rosterSequence, workerId, department: " " });
  expect(await read()).toEqual(cleared);
});

test("a stale worker details mutation cannot clear a later edit", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const { workerId } = await as.mutation(api.workers.create, { name: "Sample", employeeId: "0007" });
  const { rosterSequence: expectedSequence } = await as.query(api.workers.get, { workerId, date: "2026-12-16" });
  await as.mutation(api.workers.update, { workerId, expectedSequence, employeeId: "0008" });
  await expectCode(as.mutation(api.workers.update, { workerId, expectedSequence, employeeId: null }), "INVALID_ARGUMENT");
  expect(await t.run(ctx => ctx.db.get(workerId))).toMatchObject({ employeeId: "0008", active: true });
});
