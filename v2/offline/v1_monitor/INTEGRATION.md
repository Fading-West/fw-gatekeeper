# Kiosk 3 coexistence implementation

The candidate runs only with invented providers, an approved synthetic PNG,
a fake face pipeline and the in-process Convex router. No connected switch
is provided. The earlier [design](DESIGN.md) describes the original
standalone harness. See the [wire contract](../../docs/BENCH-CLIENT.md)
and [server rules](../../docs/BENCH-BACKEND.md).

## Acquisition

The signer starts its own Python observer. The client sends a request,
never the health result. The observer samples while idle every 200 ms and
takes a new sample after each challenge. An observation gap over one second,
clock discontinuity, missing field, contradictory value or invalid ordering
ends the stream. The observer keeps its original 60-second boot-time limit.
Idle data cannot serve a later challenge. Fixture timing limits have no
physical calibration.

* A dedicated SQLite connection is consumed and closed per sample. One
  query checks for any unsynced or malformed attendance and recognition
  sync flags and any unreleased rejection in either table, including
  orphans. Only the all-clear case is accepted. No row data is returned.
  Health counter disagreement vetoes even an empty snapshot. The tests
  create in-memory databases using just these columns. The collector
  requires a trusted factory that opens a fresh read-only database.
  Opening a deployed WAL database, handling locks and limiting query cost
  require separate validation. Query-only mode alone does not establish
  filesystem isolation.
* The Linux LP64 clock reader issues a zero-mode adjtimex query. It requires
  TIME_OK, clear unsynchronized and clock-error flags, and maximum and
  estimated errors in 0–100,000 microseconds. The test stream supplies an
  invented kernel reply. It also compares elapsed wall, monotonic and boot
  clocks. Kernel status alone cannot establish trustworthy absolute time
  or the identity of a time source.
* V1 source exposes two extra health values. The capture exception path
  publishes camera_generation at invalidation. Detection publishes
  detection_generation with last_detection. Sampled generations must
  match each other and the pinned baseline. PID, process generation,
  camera/model health and both monotonic progress timestamps must also
  agree. The collector conservatively translates frame and detection age
  into boot milliseconds. Old binaries without these fields fail closed.
  The scanner, capture policy and V1 service configuration remain intact.
* Service, watchdog, launcher, port, camera holders, competitors, available
  resources and persistent settings use the existing invented profile.
  No operating-system inventory, V1 endpoint or kiosk database is opened.
  Independent, read-only acquisition and continuous event history for these
  sources are still required. Green fixtures cannot demonstrate coexistence.

## Trust and failure boundaries

The operator creates a separate signer process, pins its public fingerprint
before authorizing a grant and binds its loss callback. The ephemeral
private key stays in that process. The signer fixes one device, owner,
grant and kiosk and uses the ordered Python observer. It sees signing
bytes including transient tickets. Neither the observer nor the journal
receives those bytes. The monitor digest commits to the checked state
and challenge. The ledger stores the digest and time, so a reviewer
cannot reconstruct the underlying sample from the ledger alone.

A baseline precedes the worker. Every worker release, including cache
delivery and frame permission, needs another signed observation bound to a
fresh random challenge and the local message digest. These checks never
extend the server lease. A fresh signature is mandatory for each of six
backend writes. Device-only terminal status can seal but cannot advance.
After finish, check once before marking local completion and again after
terminal evidence is available. A failed restoration check leaves a local
hold even if the server already recorded finish.

The worker arms Linux PR_SET_PDEATHSIG and checks the expected parent
before reading the PNG or opening its cache. A parent-loss test keeps its
input pipe open to distinguish the kernel signal from ordinary EOF. A
worker lock excludes recovery while the writer survives. A missing signer
or stream closes admission. The operator callback attempts an owner-bound
stop even during a delayed reply. The client also attempts terminal
reconciliation. The callback shares the local test harness and cannot
survive loss of the entire host. The server's independent lease check
refuses late effects even if the expiry sweep has not run. The sweep can
persist a terminal stop later. No timer guarantees an exact seal time.

An effect admitted before a fault or revocation can still commit. A change
and reversal between samples can escape observation. There is no atomic
transaction spanning V1, local SQLite, host clocks and Convex. Full host
loss can prevent restoration, local evidence persistence and notification.
First-stop and claim records require storage that cannot be rolled back.
Same-account processes, test-only pin enrollment and an in-memory operator
are insufficient for a hostile host. A separately protected authority,
independent key provisioning, immutable run policy, trusted input channels,
hosted expiry and a recovery operator require independent review.

## Verification boundary

The local suites cover source faults, competing processes, real private
HTTP handlers, synthetic cache writes, call races, status loss, reconstructed
stores, terminal divergence, lease expiry and parent death. They do not
measure physical camera ownership or throughput, V1 continuity under load,
clock quality on a Pi, power loss, hosted scheduling, TLS or deployed
access controls. Physical and hosted verification remain separate and
unperformed. Never use this build to authorize a live encounter.
