# Synthetic v1 export

Owner: builder A. A hand-made `npx convex export` layout (`<table>/documents.jsonl`) with synthetic
names only (never real data). Used by `convex/importV1.test.ts` and for trying
`node scripts/import-v1.ts --export spec/fixtures/v1-export --actor-email admin@example.com` against a
local backend. Expected outcome: 4 workers (one duplicate employee ID imported without it), 2 schedules
(the overnight one flagged unsupported), 2 kiosks (one unknown type skipped), 7 of 9 punches (one
unknown worker and one time inside the 2026-03-08 daylight-saving gap skipped and reported), 3
corrections (one reversed inline).
