// Run the inline kiosk controls with inert elements, no browser, camera or sockets.
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { expect, test } from "vitest";

test("consent follows the selected revision, expires on edits, and double clicks submit once", async () => {
  const page = readFileSync(new URL("../kiosk/src/fwg_kiosk/ui.py", import.meta.url), "utf8");
  const code = page.split("<script>")[1].split("</script>")[0];
  const element = () => ({
    value: "", checked: false, append() {}, onchange() {}, oninput() {}, selectedOptions: [{ dataset: { sequence: "4" } }],
  });
  const elements: Record<string, ReturnType<typeof element>> = {};
  const get = (id: string) => elements[id] ??= element();
  const calls: unknown[] = [];
  const ui = createContext({
    document: { getElementById: get, createElement: element }, EventSource: class {}, AbortController, setInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    performance: { now: () => 500 },
    fetch: async (url: string, init: { body: string }) => {
      calls.push([url, JSON.parse(init.body)]);
      return { json: () => ({ ok: true, pendingId: "reference" }) };
    },
  });
  runInContext(code, ui);
  const agree = () => { get("consent").checked = true; get("consent").onchange(); };
  get("ew").value = "A";
  agree();
  get("ew").value = "B";
  get("ew").onchange();
  await ui.enroll();
  expect(get("consent").checked).toBe(false);
  agree();
  get("ew").selectedOptions[0].dataset.sequence = "5";
  await ui.enroll();
  expect(calls).toEqual([]);
  agree();
  await Promise.all([ui.enroll(), ui.enroll()]);
  expect(calls).toEqual([["/enroll/capture", { worker: { id: "B", sequence: 5 }, consentAgeMs: 0 }]]);
  get("nn").value = "Twin";
  agree();
  get("ne").value = "007";
  get("ne").oninput();
  await ui.enroll();
  expect(calls).toHaveLength(1);
});
