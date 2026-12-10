# Engine fixtures

Owner: builder A. Run by `domain/fixtures.test.ts` (`npm test`, project `unit`). Every file cites the
rule ids it proves (`"rules"`); a test fails if any rule id in `spec/rules.md` sections 4-10 is not
cited by some fixture. Strings under keys named `at` or ending in `At` are ISO instants with offsets.

Kinds (field `kind`, default `workerDay`, or `steps` when a `steps` array is present):

| kind | What it runs | Shape |
|---|---|---|
| `workerDay` | `computeWorkerDay` (CONTRACT 11 format) | `timezone, now, date, worker, schedules, punches, corrections, expect: { shift (partial), exceptions (exact set by key) }` |
| `steps` | repeated `computeWorkerDay` + `reconcileStatus` (R-EXC-03/04) | top-level as above minus `now`/`expect`; each step may add `punches`, `corrections`, `reverse` (correction ids), replace `schedules`, then `review` (`[{key,status}]`, applied after the recompute) and check `expect` (+ `statuses` of stored rows, including `cleared`) |
| `attempt` | `attemptException` | `cases: [{ name, attempt, expect: partial exception or null }]` |
| `correction` | `validateCorrection` | `timezone, now, cases: [{ name, input, expect: "ok" or error code }]` |
| `closeout` | `closeoutBlockers`, `decideCloseout`, `signedEvidence` | `blockers` (input + `expectCounts`), `cases`, `evidence` (two inputs, `expectSame`) |
| `coverage` | `departmentCoverage` (R-ATT-05) | `date, timezone, now, rows, expect` |
| `order` | `compareExceptions` (R-EXC-05) | `rows, expect` (keys in order) |
| `csv` | `hoursCsv` | `timezone, rows (HoursRow), expect` (lines) |

Defaults: worker `w1`, department `""`, active, joined 2020-01-01; schedules active on every day with
no department; punches `source: "face"`, `clockTrust: "ok"`, `kioskId: null`, factory date computed
from `at` (ingest rule R-TIME-01). Corrections: `{ id, action, at? | punch?: "p:<id>", reversed? }`.
Raw punch refs are `p:<id>` and the void suggestion's `punchId` is the `<id>` part.
