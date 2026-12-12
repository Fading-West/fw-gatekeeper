# Synthetic v1 export

Owner: builder A. A hand-made `npx convex export` layout (`<table>/documents.jsonl`) with synthetic
names only (never real data). Used by `convex/importV1.test.ts` and for trying
`npm run import:v1 -- --export spec/fixtures/v1-export --actor-email admin@example.com` against a
local backend. Expected outcome: 4 workers (the two sharing an employee ID both imported without it), 2 schedules
(the overnight one flagged unsupported), 2 kiosks (one unknown type skipped), 7 of 9 punches (one
unknown worker and one time inside the 2026-03-08 daylight-saving gap skipped and reported), 3
corrections (one reversed inline).
