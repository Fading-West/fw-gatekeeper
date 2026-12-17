# Gatekeeper V2 local candidate

Read `REVISION` for the exact source commit and verify `sha256sum -c SHA256SUMS` in the packet root. This is a disconnected engineering build. It has no credentials, model weights, private roster, live backend or site configuration.

- `source.tar.gz` contains the committed V2 source, schema, generated API declarations, lock files, deployment scripts, documentation and synthetic tests.
- `dashboard/` is the regular React SPA built with a deliberately invalid backend address, the pinned upstream enrollment loader and optional warnings off. It cannot sign into an operational service. Build for the authorized target separately. Never publish these files as a hosted dashboard.
- `backend/` contains compiled JavaScript modules for local execution. The synthetic bench gate is disabled in these modules. The ordinary kiosk HTTP handlers and dashboard APIs run together using the included schema in the product test. The deployed Convex compiler, hosted auth and scheduler are separate verification steps. Use the source for a future hosted build.
- `fwg-kiosk-*.tar.gz` is the device software with its lock file, installer, face pipeline and matching constants. It excludes the test adapter and private configuration. It requires approved, hash-verified model files and device provisioning before use.

## Reproduce

From the committed Git checkout under `v2`, use Node 22, the locked development dependencies, an existing Python kiosk environment with its face library dependencies, Linux user and network namespaces and loopback support. Set `KIOSK_DEV_PYTHON` to that interpreter. Run `npm run build:candidate -- /absolute/new/output-directory`. The script uses an external temporary directory, a clean environment and loopback only. It never runs the Convex deployment CLI. A failed check prevents publication of a candidate directory.

The product check imports the explicit decisions in a fictional fixture. These decisions do not describe any employee. It uses a synthetic admin session, a disposable in-memory device token and a temporary SQLite database. A generated noise frame replaces the physical camera and inference. The released matcher, clock-in state machine, outbox, client and sync loop communicate with the compiled backend through a loopback adapter. One successful upload loses its response. A restarted client must reconcile the duplicate, then clock out. A server render of Today uses the returned session and snapshot. Reviewed deactivation must remove recognition on the next acknowledged roster update while retaining history. Revocation must reject the next heartbeat. The expected network error and unauthorized warning are fault injections.

The synthetic observer under `offline/` is separate. Ordinary clock-in uses the normal device routes and does not need a bench grant. No V1 process is changed. Keep the documented attendance source and reconciliation safeguards in place until cutover is authorized. Owner roster, status, schedule, payroll and cutover decisions remain open.
