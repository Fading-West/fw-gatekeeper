# Bounded Kiosk 3 backend, offline protocol v2

Local implementation for protocol review. No deployment, configuration changes,
hardware integration or connected client are included. The previous Python
prototype remains offline. Never use the earlier connected harness with these routes.

## Trust boundary and prerequisites

The only HTTP entry points are the exact POST routes registered in
`convex/http.ts`. They dispatch to internal functions in `convex/bench.ts`.
The sole new table is `benchGrants`. This review build accepts only the
Vitest runtime marker, its in-memory origin `https://some.convex.site`,
matching site and origin pins and the test switch `synthetic-only-v2`.
Other origins and the former staging switch are disabled (404). There
is no connected setup in this build. These checks supplement the offline
runner, which denies sockets. Do not reuse v1 clients or grant records.
Ordinary handlers reject any of the three reserved bench headers before `begin`.
A bench request rejects any Authorization header. No ordinary bearer is
needed or accepted.

The runtime marker and exact synthetic request origin are hard boundaries.
Outside them the action returns 404 without touching the grant. Inside them,
if the switch, site URL or staging origin is missing or wrong at HTTP entry,
the action still returns the same 404 for every request. It verifies the
signature and envelope solely to allow a terminal binding stop. Only a
current preflight, current owner/step/ticket or valid signed status can
trigger that stop. The action remembers the closure through asynchronous
verification. Restoring a setting cannot turn that request into a success.
An initially open request still checks the gates in its transaction.
A committed stop survives restoration, restart and replay.

A 404 alone proves no cancellation. A change between observations, a
request outside the simulator, an invalid request or a failed transaction
can leave a ticket outstanding. Quiesce writers, seal and confirm the
terminal evidence before changing or restoring configuration. Never resume
a run. The server has no independent configuration history.

A future authorized staging setup needs all of the following.

* Verify the deployment independently. The operator-approved HTTPS origin
  `FWG_BENCH_STAGING_ORIGIN` must equal the platform's `CONVEX_SITE_URL`,
  the grant origin and the actual request origin. Any future connected
  build requires a separate code review and authorization. A deployment
  name alone cannot prove staging. Keep all bench settings absent in production.
* Independently verify and pin the actual registration in
  `FWG_BENCH_KIOSK_ID` and the SHA-256 of the device's uncompressed P-256
  public point in `FWG_BENCH_DEVICE_SHA256`. Require evidence binding a
  protected, bench-specific signing key to that physical device and bench
  process. The service proves possession of the pinned key. A copied key
  could impersonate that device. Key enrollment and hardware attestation
  remain external. No HTTP issuer or bearer fallback exists.
* Obtain independent approval of the exact synthetic worker ID, enrollment,
  SHA-256 of its 2,048 wire bytes, complete eligible manifest and policy.
  Verify provenance, model and site authorization, absence of eligible
  supervisor material, and approved isolation and notification boundaries.
  A digest of data supplied by the candidate server alone cannot establish
  approval. These tests supply only synthetic pins.
* Verify runtime WebCrypto support, clock quality, correct deployment and
  device scope in a separately authorized review. Missing verification or
  unsupported crypto must stop the run. Do not substitute ordinary routes.

The privileged internal `bench.authorize` mutation accepts `{pins}` with
`origin, device, kioskId, workerId, templateSha, manifestSha`. It is a
separate administrative operation. There is no grant issuance on a device
request. It checks the gates and snapshot and atomically inserts only if
the indexed singleton slot is empty. The grant document ID fences this
authorization. The document pins a digest of the full registration and
roster and purge counters, preserving the starting applied and purge
sequences separately. The slot stays occupied after expiry, failure and
completion. No reset, reissue or automatic cleanup exists. Protect the
grant table and backups as sensitive, including its private ticket salt.
Do not restore an older grant state into an enabled deployment.

## Required independent monitor

The only supported simulator profile is `synthetic-monitor-v2`. Pin
`FWG_BENCH_MONITOR_SHA256` before grant issuance. This lowercase SHA-256
fingerprint of a separate uncompressed P-256 point is persisted on the grant.
The [client contract](BENCH-CLIENT.md) specifies the exact additional
`X-Bench-Monitor` signature for preflight and all five effects. Signed
status stays device-only. The router verifies the monitor against the
device identity and exact device signing bytes, including route, owner,
grant, payload and ticket. It checks the pin captured before the first
await. The transaction checks the grant and current pin, unique observation
digest, ordering and age under 2,000 ms. No hardware observation is
independently reconstructed by the backend.

A successful reservation or step appends one `{at,digest}` to
`observations`. Terminal evidence carries this prefix, `monitor` and
`leaseUntil`. For unreserved grants the cutoff is grant expiry. Otherwise
it is the earlier of the last observation stamp plus 12,000 ms and the
absolute encounter deadline. A stop or finish always prevents continuation.
The cutoff is an admission limit, with no promise about final commit time.
The private operator callback `bench.monitorLost({grant,owner,monitor})`
can stop only that reservation. The simulator registers `bench.expire({})`
at five-second intervals. Its mutation checks the same absolute cutoffs.
Tests exercise the registration and mutation separately. No hosted job
or transport runs in this candidate.

## Exact signed request

The route is `/kiosk/v1/bench/<operation>`. Send only canonical UTF-8 JSON
(media type `application/json`, maximum 4,096 bytes). No query string.
Canonical ordering and number formatting are defined by `canonicalJson` in
`domain/digest.ts`. Top-level fields are exactly `at` (epoch milliseconds,
within five seconds of the server), `grant`, `kioskId`, `owner` (fresh
128-bit lowercase hex private cache ID) and `payload` (object).

`X-Bench-Key` is base64 of the 65-byte uncompressed public point.
`X-Bench-Signature` is base64 of the 64-byte P1363 ECDSA P-256/SHA-256
signature over the following five UTF-8 parts joined by single LF bytes
with no trailing LF.

1. `fwg-bench-v2`
2. `POST`
3. Exact origin
4. Exact path
5. Exact canonical body

Only the HTTP action can translate a verified signature into a device
fingerprint for the internal functions. Every effect transaction rechecks
the fingerprint, grant, origin, registration, owner, step, deadline, roster,
policy, supervisor exclusion, pending receipt and baseline before its one
patch. Conflicting transactions must re-read the affected documents and
index ranges. The ordinary kiosk remains independent and may legitimately
change its own state. That change blocks subsequent private effects.

The registration digest includes an optional internal generation counter.
Ordinary refreshes that write, including authenticated clock and receipt
transactions, and credential changes increment it on the existing kiosk
row. No ordinary handler reads or writes the grant. A second change
restoring the same visible state cannot restore the counter. Every worker
write already advances the roster sequence. The grant baseline also
includes the newest member audit ID by creation order, independent of
wall-clock ties. Ordinary role, activation and PIN mutations append these
rows transactionally. Even unrelated member audits conservatively stop a
run. These fences rely on the supported write paths and append-only audit
history. They cannot detect arbitrary direct rewrites, a restored database
or configuration changes reversed between observations. Seal before any
operator or configuration change. Never restore or re-enable an open run.

## Snapshot and sequence

The manifest is the lowercase SHA-256 of canonical JSON
`{fixture,rows,policy}`. The fixture object in `convex/bench.ts` pins the
two approved source PNG digests, business ID and sequence. `rows` is the
complete ordered `rosterWorker` wire representation in ascending roster
sequence. `policy` is `C.recognition`. Validate 52 rows, 50 active, one
finite unit reference at sequence 53, matching worker, model, raw float32
digest and full manifest. Reject additional, hidden or malformed templates,
non-default thresholds, required liveness, any eligible PIN, more than
100 active members per eligible role or any outstanding ordinary receipt.
This protocol deliberately refuses other roster sizes or multi-page runs.

Preflight is now a one-time private mutation. Send exactly
`{"ntp":true,"v1":true}` after acquiring the exclusive local claim and
durably recording intent. The first successful request reserves its
owner, stores `reservedAt` and starts the 60-second budget, capped at
`issuedAt + 300000`. No later preflight returns a ticket, even to that
owner. Verify the returned owner, grant, kiosk, worker, device, fixture
digests, manifest, sequence, `reservedAt`, `expiresAt` and `deadline`
against independent expectations before proceeding.

Each of the five effects requires fresh `ntp:true` and `v1:true` assertions
and a `ticket` from the preceding reply. Keep tickets only in memory.
Responses bind `grant,owner,step,result,observedAt,deadline,nextTicket`.
The last ticket is null. Validate every response and stop on any mismatch.

| Operation | Additional fields | Private result |
| --- | --- | --- |
| open | none | Start the already reserved sequence |
| snapshot | full true | Issue one private receipt and return the rows |
| confirm_cache | receipt, sequence, manifestSha | Record private confirmation |
| rejection | key (32 lowercase hex), occurredAt, bestScore, candidateWorkerId, modelVersion, negative, decision rejected_unknown, punchKey null, liveness not_checked | Store exact rejection key, score and event time |
| finish | attemptKey | Close permanently |

The upper bound is `min(issuedAt + 300000, reservedAt + 60000)`.
The server checks its transaction time and signed `at` against the
exclusive deadline and grant expiry. Neither clock may move backwards
relative to its last accepted sample. The rejection's integer `occurredAt`
must be at or after both cache confirmation times (server and signed),
at or before both rejection times, and no more than 5,000 ms old on
**each** clock. For each clock independently require
`confirmation <= occurredAt <= rejection` and
`rejection - occurredAt <= 5000`. The 5,000 ms skew allowance does
not extend either age limit. A payload violation seals without an attempt
or finish ticket. The server never clamps a supplied timestamp.

Each successful effect atomically appends its server observation to
`commits` and the verified request's `at` to `signedCommits`. Both
arrays exclude authorization, reservation, status and stop. Use zero-based
indices 2 and 3 for confirmation and rejection respectively, even after
finish changes `lastSignedAt`. Signed status and privileged reconciliation
return both arrays. These values are persisted observations. They do not
include raw signatures or tickets. Prior private grants lack the required
signed history and cannot be reused. No migration or inference from server
time is supported. These samples cannot establish
physical commit, delivery or image capture times. The client must enforce
its own monotonic deadline even while waiting for a reply.

The receipt never enters `kiosks.pendingReceipt` or the ordinary ack
handler. Confirmation never advances registration sequence or purge.
No attendance, alert, enrollment, exception or scheduler effects occur.
Allow one reservation and five sequential effects. Never retry, redirect,
resume, issue parallel requests, drain an outbox or fall back to ordinary
sync. A failed request or lost reply can follow a committed write.

## Stop and reconciliation

A bad device signature, foreign identity, wrong owner, invalid envelope, spent
ticket or out-of-order request cannot consume another step. Once the
signed preflight or current owner, step and ticket are authenticated,
a failed monitor proof, health assertion, binding check, time check or invalid step
payload seals the grant. The first `stop` holds `reason` and `observedAt`.
Reasons are `health`, `binding`, `payload`, `rollback`, `expired`,
`signed-deadline`, `skew`, `monitor`, `monitor-expired`, `monitor-lost`, `reconcile` or `operator`. A stop never appends
a success or erases prior evidence. Finished grants
remain finished. Even if an error prevents a stop from committing,
the client must stop locally on **every** failure.

Signed `status` takes an empty payload and **seals an unfinished grant**,
including an unreserved one. Use it only for terminal reconciliation.
It cannot supply a continuation ticket. A stale clock or changed pin can
prevent disclosure. After gate shutdown, key loss or an ambiguous request,
an operator can use privileged `bench.seal({grant})` to close the slot.
The independent `bench.reconcile({grant})` query is strictly read-only and
has no clock dependency. It returns persisted absolute times and no
computed `expired` flag. An unsealed record alone never proves usability.
Compare the lease, deadline and expiry to trusted time outside the query.
A backwards jump entirely between observations is undetectable here.

Preserve the private journal, cache and SQLite sidecars. Stop writers,
seal the grant and re-read authoritative evidence after quiescence.
An in-flight transaction can win before sealing. Check `owner`,
`reservedAt`, `issuedAt`, `expiresAt`, `deadline`, `lastSignedAt`,
`stop`, grant ID, manifest and both timestamps for every step against
local intent and the independently retained journal. Verify matching
array lengths, monotonicity, skew, deadlines and both event windows.
Zero steps can mean a reserved owner with a lost reply. Match
the receipt, acknowledgement, exact `attemptKey`, `occurredAt`,
`bestScore` and finish flag. The three attempt fields are null before
rejection. `snapshotMatchesNow` and `ordinaryUnchanged` describe current
snapshot and baseline comparisons. They never override a stop. Compare
ordinary applied, pending and purge evidence separately. Hold on any
divergence, missing evidence or locally pending write. Never resend or
delete evidence to resolve ambiguity.

A future client still needs safe ticket handling, an exclusive durable local
claim and intent journal, pinned fixture bytes, validation of the complete
cache before confirmation, no real camera, one negative encounter, no
punch effects, and fresh uncached clock checks before and after finish.
The server cannot observe the actual image, cache, NTP source or V1.
Require a separate supervised observer bound to device, boot and grant.
Record V1 PID, start time, restart count, watchdog, queue and resource
baseline and installed V2 inactivity. Check at least once a second, fail
on samples older than two seconds, and independently terminate only the
bench on faults or the 60-second deadline. Verify persistent settings
and service state again after exit. A server finish alone is insufficient.

## Local verification

From a clean local `v2` directory with existing dependencies and no live
dotenv files, `python3 -I -B scripts/bench-offline.py` runs TypeScript,
lint, domain digest tests and the backend suite including the guarded client.
Both the default command and `test` require the [synthetic client inputs](BENCH-CLIENT.md).
Use `worker test` to include the separate Python worker checks. The Linux launcher
fails closed without libseccomp. It denies socket creation and network
operations for itself and descendants, leaving local IPC socketpairs for
the test runner. The child environment is allowlisted. No package manager
or Convex CLI runs.

The bench tests sign ephemeral synthetic requests and use `convex-test`
through the actual HTTP router, schema and registered functions. They
exercise competing calls and rebuild a fresh in-memory database from
committed synthetic documents after each deliberately lost reply.
The independent regression driver in `convex/bench.hold.test.ts` uses a
different roster, signer and canonical serializer. It compares all ordinary
schema tables and scheduled jobs against their pre-authorization contents.
The simulator serializes top-level transactions and reconstructs synthetic
rows under deterministic IDs. This checks dependence on persisted state.
Cloud transaction scheduling, actual commit timing, clock behavior,
physical durability, backup restoration, TLS, hardware identity and the
connected Python client remain unverified.
