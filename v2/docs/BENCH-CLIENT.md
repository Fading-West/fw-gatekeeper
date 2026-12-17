# Provisional synthetic client for fwg-bench-v2

**Connected testing remains on hold pending independent review.** This code
exercises the [offline backend](BENCH-BACKEND.md) at commit
`6b14f48d75be8f1b3b665de2417effe0835d0e3b`. It has no connected transport,
live credential source, physical camera, real model loader, service control
or deployment entry point. Success is labeled `provisional-synthetic-pass`.

## V1 evidence and the connected hold

V1 can return OK with stale or initial zero queue counters and an unknown
clock. Queue updates follow a sync loop with a 30-second sleep. Roster sync
time does not date the counters. Clock state may come from a 30-second cache
or an earlier boot marker. A new HTTP response cannot refresh these sources.
See the separate monitor review at commit
`ff0e271c1c9d13e6793c3c7c7ff0a592c5a90603`, packet
`v1-monitor-C1lpvzsy/DESIGN.md` lines 20–23 and 133–158.

The client uses synthetic callbacks in its own process. Each check requires
a fresh challenge echo and monotonic acquisition times after the challenge,
through the sample time, within a response window under one second. The
direct fixture must provide all five zero counters for queued, retryable and
rejected attendance records plus queued and rejected attempts. Both the
simulated V1 clock and the signing clock must report uncached synchronization
and a known error of 0–100 ms. These are fixture limits only. A failed V1
check latches a hold. Terminal sealing after quiescence can still use the
signing clock when V1 has failed. A failed signing clock blocks signed
status and leaves the separate synthetic operator reconciliation path.

## Required monitor interface for this assembly

Only `synthetic-monitor-v2` is supported. The in-process checks above are
additional reasons to stop. The assembled backend requires a separate proof
even when both device assertions are true. The baseline backend document
describes the device envelope. The following requirements extend it for this
commit. Use the committed router, grant schema, monitor adapter and signer
together. An earlier client or grant is incompatible.

* The operator pins the separate synthetic monitor fingerprint before
  authorization and binds its loss callback to the same grant. The client
  pins the monitor object, fingerprint and attestation function for this
  run. The device and monitor keys must differ. The supervisor must start
  with a valid `baseline` before starting its fixture child.
* After journaling each intent, the device signs the canonical request.
  For preflight and each of the five effects the separate monitor attests
  exactly that request. The adapter verifies the signature. The client
  persists only the observation timestamp and digest in each proof record,
  reads it back, checks age again after the write and refuses reuse. No
  ticket, signed request or header enters the journal.
* The third reserved header is `X-Bench-Monitor`. Its four dot-separated
  fields are the base64 uncompressed P-256 point, 13-digit epoch millisecond
  stamp, lowercase SHA-256 observation digest and base64 P1363 signature.
  The monitor signs the LF-joined UTF-8 fields `fwg-v1-observer-v1`, device
  fingerprint, lowercase SHA-256 of the exact device signing message, stamp
  and digest using ECDSA P-256/SHA-256. No final newline is appended.
  The server verifies both signatures. The signed terminal status has an
  empty payload and carries only the device signature.
* Each accepted observation is nondecreasing, unique by digest, and aged
  from zero through 1,999 ms at admission. The previous lease remains in
  force during signing, observation and the reply wait. The next exclusive
  cutoff is the earlier of the encounter deadline and observation time
  plus 12,000 ms. The client enforces both wall and monotonic limits. Only
  a fresh successful step can advance the observed lease. No poll renews it.
* The observer also checks `after_finish` and `restored` locally. Neither
  is a server effect. A pass requires all six recorded request proofs,
  both final checks, complete matching evidence and a live deadline.
  `independentMonitorAuthenticated` on a pass refers to this isolated
  synthetic signer only. `connectedEligible` is always false. The synthetic
  signer and child are local test processes under the same account. This
  supplies no assurance of physical V1 behavior or hostile-host isolation.

## Compatibility

Base the incremental patch on the exact integration commit above. The
handlers, grant schema, separate monitor and ordinary clients are unchanged
by the patch. Do not apply the older combined patches or reuse old claims.
The URL prefix is `/kiosk/v1` and the device signing domain is `fwg-bench-v2`.

The only transport is the in-process convex-test HTTP router. Test setup
generates an ephemeral P-256 signing key and pins its fingerprint, issued
time and synthetic device registration. The bench also pins deterministic
Convex test IDs, the approved synthetic PNG hashes, model identifier,
specification bytes, manifest, complete wire roster and reference vector.
The Python child verifies and decodes the same negative PNG bytes. The
reference is a generated unit vector. The child uses the fake face pipeline
and existing matcher, kiosk state machine and SQLite store. The older
SQLite contract model in `kiosk/bench/isolation.py` supports separate Python
guard tests. It does not serve any integrated protocol request.

## Boundaries and evidence

* A private, user-owned root and an exclusive grant directory are required.
  A SQLite exclusive transaction protects the supervisor across processes.
  A second lock stays with the Python writer until the cache is closed.
  Orphan recovery takes both locks. No second encounter on an existing
  claim is allowed. The claim includes a random owner, protocol, trusted
  issuance time and binding digest. Each journal record is created once
  and synced with its directory. Record files are private. No ticket,
  private signing key, PNG or signed request body enters the journal.
* Preflight is the first private mutation. Record intent before signing.
  Validate the one-time reservation, owner, device, registration, fixture,
  manifest and timestamps. The exclusive deadline is the earlier of
  issuance plus five minutes and reservation plus 60 seconds. The client
  also imposes a 60-second monotonic budget from local startup and maps
  the returned cutoff back to the preflight intent time. Reply latency
  spends that budget. Neither open nor restart extends it.
* Before preflight and each of open, snapshot, confirm_cache, rejection
  and finish, check the simulated clock and V1 sources above. Recheck after
  signing and at reply handling. The supervisor schedules checks every
  100 ms while the worker runs. It latches missing or stale samples,
  identity or restart changes, clock rollback or excessive drift, queue
  growth, lost watchdog, resource pressure or V2 activation. It may kill
  only its own fixture child. A dispatched request can still commit.
* Each effect consumes the preceding ticket once. Validate ordered
  transaction observations and the unchanged deadline. Confirm the
  private receipt only after full snapshot validation and SQLite readback
  of 52 synthetic rows, 50 active, one template and zero supervisors.
  At most four frames and one unknown rejection are allowed. Punch
  effects and SQL punch writes are denied. Validate the exact UUID key,
  integer event time and score across intent, private cache and ledger.
  Event time must fall between both confirmation and rejection samples
  on both clocks and be no more than five seconds old. Never round a score
  or clamp an event time to make it pass.
* Maximum seven signed calls, comprising one reservation, five effects
  and one terminal status. No retry, redirection, polling, normal roster
  sync, enrollment, outbox replay, parallel effect or resume. A local
  failure before reservation intent makes no status call because status
  could seal an unused slot.

## Terminal handling

Stop and quiesce the worker and any dispatched handler first. A timeout
alone cannot prove a transaction ended. If quiescence cannot be established
within the bounded wait, hold unresolved. Once quiescent, durably reserve
the one terminal status call. Signed status has an empty payload and seals
an unfinished grant, including an unreserved grant. Never use it to inspect
a running encounter. A lost status cannot be resent.

An HTTP 404 can conceal a binding stop or leave a valid ticket outstanding.
Never infer a seal from the response. Monitor loss can independently invoke
`bench.monitorLost` with the pinned grant, owner and monitor. Admission
checks the lease even if the separate `bench.expire` cleanup is late.
These internal operations are outside the device request budget.

The test operator in `convex/benchClient.test.ts` independently reads
`bench.reconcile` after terminal handling. Only if the original owner
matches and work is unfinished and unsealed can that separate test actor
reserve one privileged seal and re-read the result. Maximum two operator
queries and one operator seal, separate from the seven signed calls.
Operator access is never passed to the Python child. A foreign claim is
never sealed by this fallback. Missing proof, operator failure or lost
signed evidence cannot yield a pass.

Compare terminal reply and independent records, issuance, reservation,
deadline, last accepted signed time, first stop, monitor, observations,
lease cutoff, ordered server `commits` and device `signedCommits`,
receipt and confirmation, exact event tuple, finish, local journal prefix,
current snapshot and ordinary receipt, applied and purge state. A reserved
owner can have zero commits. The query does not provide an expiry flag.
The client evaluates the absolute cutoff independently. A clean pass also
requires a healthy final check, the finished marker, no pending attempt
and a complete checked cache. The outcome includes an evidence digest
and the stop, if present. The simulator's transaction timestamps cannot
prove physical capture, durable commit or delivery time.

| Outcome | Handling |
| --- | --- |
| provisional-synthetic-pass | Local evidence agreed for this fixture. Keep connected testing disabled. |
| blocked / claimed | No new run. The gate failed or the claim already exists. |
| hold-lost-reply | The backend accepted a reservation or effect beyond the last local acknowledgment. |
| hold-committed-pending | A matching private rejection is still pending locally. Never resend it. |
| hold-incomplete | The run stopped, health failed, or signed completion evidence was unavailable. |
| hold-divergent | Binding, cache, terminal state or journal disagrees. |
| hold-unresolved | Quiescence or authoritative evidence could not be established. |

Preserve the claim, journal, SQLite databases and sidecars as a unit.
Recovery only reconciles. It cannot pass, issue a ticket or reset a budget.
Do not share a cache with a service or delete a claim to clear a hold.
Synthetic test teardown disposes only its own temporary directories.

## Local reproduction

From a clean isolated `v2` checkout with existing Node 22, Linux libseccomp,
unprivileged network namespaces and existing development dependencies, supply
absolute paths to the development interpreter and the approved synthetic
`unregistered-test.png`. The package omits the fixture and dependencies.

```bash
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME=/nonexistent \
  KIOSK_DEV_PYTHON="$KIOSK_DEV_PYTHON" FWG_NEGATIVE_PNG="$FWG_NEGATIVE_PNG" \
  unshare --user --map-root-user --net -- \
  python3 -I -B scripts/bench-offline.py types lint bench client
```

For just the integrated client tests use `client` as the only suite name.
The launcher checks socket denial for IPv4, IPv6 and Unix sockets and
passes an allowlisted environment to descendants. IPC socketpairs remain
available for local pipes. The worker adds an audit hook. The explicit
client suite is required for this assembly.
Check for `benchClient.test.ts` in the results. Node may warn about its
experimental SQLite binding.

## Independent review still needed

The V1 inputs, NTP, operator and authority are synthetic. The clock comparisons
assume a shared simulator clock. The simulator serializes top-level
transactions. Restart cases reconstruct selected committed documents with
deterministic IDs or use copied journal boundaries. They do not test device
power loss, filesystem rollback, key persistence, hosted conflict retries
or an independently deployed watchdog. Changes fully reversed between
samples and direct rewrites can evade observation. The journal is not
tamper-proof against its owner.

A future connected design would require independent review of this protocol,
new authorization and verified model and site scope, protected device keys,
approved roster and fixture provenance, isolated staging and notification
boundaries, secure transport, independent bounded hardware clock and V1
monitoring, and an authorized operator recovery channel. No such build,
configuration, grant or hardware approval is supplied here.
