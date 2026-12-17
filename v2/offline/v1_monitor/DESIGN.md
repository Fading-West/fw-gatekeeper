# Kiosk 3 coexistence monitor • offline review only

**Decision — connected use remains blocked.** This directory exercises a
proposed monitor and a local supervisor with an inert child. It contains no
V1 collector, guarded client, device key, signer, HTTP transport, service
manager, hardware access or remote seal capability. It makes no changes
to the existing runtime, backend or protocol. All fixture identities,
policies, queue values, timestamps and event counters are invented.

## Evidence from the pinned source tree

Paths and lines refer to commit `0754fed225ab18e7124484cbd0e85cb4dc285d2c`.
No V1 or V2 process was inspected on a device. The active installation
and its configuration are unknown.

| Source | Implication for review |
| --- | --- |
| `pi-kiosk/setup.sh` 218–236, 259–308 | The direct service runs Python with automatic camera selection and restarts after five seconds. The enabled watchdog timer invokes a oneshot every 30 seconds to restart an inactive unit. A waiting timer and an inactive successful oneshot can be normal. Neither demonstrates scanner progress. |
| `pi-kiosk/update.sh` 143–170 and `pi-kiosk/tools/kiosk_release.py` 103–156, 222–247 | The effective unit can launch a wrapper. The child can be replaced while the wrapper survives. Pin both PID/start pairs, unit invocation, cgroup membership, parent relation, release and launch marker. The marker may be missing. Refuse ambiguity or a trial. The prototype models only this wrapper topology. A direct unit would need a separately validated profile. |
| `pi-kiosk/app.py` 68–89, 159–178, 307–314, 443–476 and `pi-kiosk/config.py` 58–59, 73–84 | UI and scanner share a process. A green health status does not certify fresh frames, empty queues, synchronization or ownership. Loopback port 5555 is a default, subject to overrides. Verify effective configuration and all listener owners independently. |
| `pi-kiosk/main.py` 68–121, 438–465, 700–736 | Camera selection can use Picamera2 or USB. Reconnection can occur within a single PID. Internal camera generation is not exposed by health. Detection can advance without a face. Idle inference is not a reliable heartbeat. Frame and detection times use monotonic seconds, not Unix or boot milliseconds. |
| `pi-kiosk/clock_sync.py` 10–60 | Best-effort clock state can be cached for 30 seconds or inferred from a marker created earlier in the boot. Neither supplies a fresh synchronization measurement or an error bound. |
| `pi-kiosk/sync.py` 798–854, `pi-kiosk/config.py` 11 and `pi-kiosk/database.py` 1529–1553, 1600–1625 | Queue counters are refreshed around a sync loop with a 30-second sleep. Initial zero is ambiguous. Attendance includes quarantine, while queued recognition attempts count retryable records. Check both rejection counters separately. Last roster sync is not a queue timestamp. |
| `v2/kiosk/deploy/fwg-kiosk.service`, `fwg-kiosk-display.service`, `fwg-kiosk.desktop`, `launch-display.sh` and `v2/kiosk/src/fwg_kiosk/config.py` 36 | Installed V2 also defaults to port 5555. Its display unit wants the service and a desktop launcher can run outside systemd. Check both units, autostart, process inventory, listeners, camera holders and update activity. |
| `v2/convex/http.ts` 71–109 and `v2/convex/bench.ts` 30–40, 114–144, 174–218, 239–297 | The offline gate checks the synthetic origin. One device signature covers the canonical request. The server enforces the grant, owner, ticket, step, time window and two booleans. It cannot distinguish truthful independent observations from a signer asserting true. |

## What is exercised

The supervisor creates a permanent exclusive claim in a private temporary
test directory before starting any child. The initial durable decision is
HOLD. An existing, empty or abandoned claim blocks another process, even
with a different owner. There is no reset or resume. The tests intentionally
use a new directory per synthetic encounter. A future deployment would
need one protected, rollback-resistant device-wide claim shared by all
launch paths. A client-selected path offers no exclusion.

The observer runs in a separate Python process with an empty environment,
anonymous pipes and its own synthetic source. It has no dependency on
guarded client code. The supervisor owns the only return pipe. The inert
bench child has no observer pipe and can only consume dummy bytes. Each
successful simulated dispatch writes one period to this child. No wire
request, successful server reply or server state is fabricated.

The observer wakes independently at 250 ms idle intervals and samples
again for every challenge. It permanently refuses a missing, extra,
malformed, contradictory, stale, future or regressing observation. The
maximum continuous sampling gap is one second. The oldest raw progress
evidence must be at most two seconds old at consumption. Frame and detection
may legitimately precede a challenge. Every source acquisition, including
the clock check, must be strictly newer than the challenge. Re-fetching a
cached value cannot establish source freshness.

The fixture pins an empty queue and no quarantine, healthy policy and sync,
exact launcher and scanner identities, timer progression, exclusive expected
listener and camera owners, no competitors, inactive installed V2, persistent
settings and monotone fault generations. Resource floors, temperature,
CPU, clock uncertainty and timer tolerances are test examples only. Real
thresholds require measured baselines, worst-case interference budgets and
independent approval. A legitimate V1 queue change must stop the bench
without changing, draining or blocking V1.

### Per-effect boundary

1. Bind the device, host boot, grant, kiosk registration, cache owner,
   monitor and bench launch epochs, protocol, manifest, approved pins,
   start and exclusive deadline in a run digest. Journal intent before
   requesting each check. The prototype hashes a synthetic operation
   descriptor. A trusted future signer must bind the exact immutable
   origin, method, path, canonical body including ticket, operation and
   ordinal. Keep tickets and body contents out of evidence logs.
2. Follow exactly `baseline → preflight → open → snapshot → confirm_cache
   → rejection → finish → after_finish → restored`. Preflight is itself
   a reservation write. Require a new unpredictable challenge, new clock
   and fresh V1 observations before **each** of the six dispatches. A
   successful future client must additionally validate every server reply
   before the next step. There is no retry or concurrent request.
3. Echo the run, ordinal, operation, challenge, issuance time and intent
   digest with the sampled state, check time, oldest contributing time,
   pinned baseline digest and deadline. The supervisor verifies the
   outstanding challenge once, rechecks the synthetic record, and rejects
   substitutions, late responses, missing fields, invalid order or replay.
   Digests check consistency. They provide no authentication. The prototype
   trusts the private pipe and both local programs, with no protection
   against a hostile same-user process or privileged host.
4. Check observer and dummy liveness, sample age, response time below one
   second and the exclusive deadline immediately before the simulated
   dispatch. The observer owns the between-request history. No previous
   green result is reusable. The test clock uses elapsed CLOCK_BOOTTIME
   with synthetic monotonic and wall samples. The local cap starts before
   baseline and is at most 60 seconds. A real broker must shorten its own
   deadline to the earliest of this cap, verified grant expiry and the
   returned server deadline, accounting conservatively for skew, sampling
   uncertainty and transport delay. Never extend the cap. Stop if the
   mapping is untrusted, the clock steps, the host suspends or progress stalls.
5. Require another fresh uncached check after finish, exit the inert child,
   then independently recheck the baseline, V1 progress, watchdog, resource
   bounds, persistent settings, camera, listener, queues, competitors and
   installed V2 inactivity. A post-finish failure is still a local HOLD.
   Restoration here means checking for drift. The monitor never repairs
   settings or restarts anything. Missing exit evidence requires review.

### Failure and reconciliation

A failed sample, dead observer, stalled response, partial pipe message,
interrupted child, deadline or evidence error closes the local path. The
supervisor reaps only its own test children. It never signals a PID from an
observation. On failure it records HOLD, remote UNKNOWN and restoration
UNVERIFIED when possible. The original claim remains even if the final
write is lost. A torn journal or unexplained exit stays on hold. Success
is labeled SYNTHETIC_ONLY. Test directories are discarded after assertions.

A future independent supervisor would need exclusive ownership of the
bench process group, a protected signer and outbound transport, and a
separate continuous deadline/watchdog mechanism during blocking work.
It must withdraw signing and egress, stop only the bench, retain the
journal and cache including sidecars, and report uncertainty on any loss.
This test supervisor is synchronous. It does not establish a bounded
response under blocked storage, scheduler starvation or supervisor death.

**Local HOLD cannot seal the remote grant.** Under the revised protocol,
signed `status` with the original owner is terminal for incomplete runs.
It is not a periodic health read. An authorized independent operator can
use `bench.seal` and read-only `bench.reconcile` when key access or the gate
is lost. No such authority is present here. Do not synthesize a failed
effect, reuse a ticket, retry a lost request or use ordinary routes to
force closure. Quiesce writers, require authoritative terminal evidence,
and compare all step observations, receipt, attempt key/time/score, finish
and stop against the journal. Missing or inconsistent evidence stays on
hold. A finished grant cannot be retroactively stopped.

## Open requirements for independent review

- **Source freshness.** V1 lacks fresh, atomic, independently timestamped
  queue, synchronization and camera-generation evidence. The fixture's
  health, settings and resource fault epochs are proposed inputs, not
  existing V1 fields. A trusted minimal read-only aggregate interface,
  complete process and device inventory, uncached clock sample with error
  bound, and an independently provisioned baseline are prerequisites.
  Do not infer health from port availability, open the camera to test it,
  trust a cached response, or inspect raw attendance or credential material.
- **Enforcement.** A separate process is insufficient if the client retains
  the device key or another route to send. A reviewed, isolated broker
  would have to be the sole signer and sender. For independent server
  enforcement a new protocol must bind a separately trusted monitor
  attestation to the run, exact intent, sequence, deadline and freshness,
  checked atomically with each grant transition. V2 accepts exact payloads
  and has no such field, monitor key, revocation channel or server lease.
  This prototype makes no extension to v2 and cannot certify coexistence.
- **Races and host loss.** V1 may fail after a sample, during signing,
  in transport or after the server begins a transaction. An in-flight
  request may commit before a seal. No local observation is atomic with
  remote commit. Even an attestation would bound age, not eliminate the
  interval. Short faults between samples may be invisible without trusted
  persistent generations. Power loss, a frozen host, compromised clock,
  storage rollback or loss of both monitor and supervisor can prevent
  local cleanup and remote sealing. Independent off-host expiry or
  revocation and subsequent reconciliation are still necessary.

## Offline reproduction

From this directory on Linux with the existing Python, unshare and
libseccomp, run the following command.

```sh
env -i HOME=/nonexistent PATH=/usr/bin:/bin unshare -Urn python3 -I -B offline.py
```

The launcher checks denial of socket creation before importing the suite.
A child test independently checks IPv4, IPv6, Unix sockets and socketpairs.
The process tests exercise private pipe startup, independent idle failure,
monitor exit and timeout, truncated evidence, process contention, abandoned
claims, bench interruption and late restoration faults. The virtual-time
tests exercise the full deadline, rollback, suspension and stale inputs.
No tests inspect actual services, ports, cameras, queues, NTP or Pi resources.
The result is evidence about this simulation only.
