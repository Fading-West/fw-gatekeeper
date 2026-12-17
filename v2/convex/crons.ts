// Crons (CONTRACT 10). Owner: builder A.
import { cronJobs } from "convex/server";
import { C } from "../domain/constants";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("engine recompute", { minutes: C.engine.recomputeCronMinutes }, internal.engine.tick, {});
crons.interval("kiosk status", { minutes: C.engine.recomputeCronMinutes }, internal.kiosks.refreshStatus, {});
crons.interval("kiosk alerts", { minutes: C.kioskHealth.alertCronMinutes }, internal.alerts.check, {});
crons.interval("kiosk enrollment expiry", { hours: 1 }, internal.kioskEnrollments.expire, {});
crons.interval("session expiry", { minutes: 1 }, internal.access.expireSessions, {});
crons.daily("recognition attempt retention", { hourUTC: C.retention.pruneHourUtc, minuteUTC: 0 }, internal.retention.pruneAttempts, {});
// Only the isolated simulation registers this job. No production activation.
if (process.env.VITEST === "true") {
  crons.interval("expire isolated bench", { seconds: 5 }, internal.bench.expire, {});
}
export default crons;
