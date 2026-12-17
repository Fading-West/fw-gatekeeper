# FW Gatekeeper v2: attendance rules

This is the rule book v2 follows. It is written for the owner to approve. Every rule has a stable id
(for example `R-PAIR-04`). Test fixtures in `spec/fixtures/` name the ids they prove. Numbers in
**bold** come from `spec/constants.json`; changing one there changes it everywhere.

Each rule cites where v1 does the same thing (`file:line`, repo root, commit c32bf34). Rules marked
**CHANGED** behave differently from v1 on purpose; the reason is given. Everything else must behave
exactly as v1 does.

Words used below:
- **Punch**: one clock-in or clock-out recorded at a kiosk door (or imported from v1).
- **Factory date**: the calendar day in the factory's time zone (default **America/Chicago**).
- **Effective punches**: the kiosk punches, minus punches a supervisor voided, plus punches a
  supervisor added. Raw kiosk punches are never edited or deleted.
- **Worker-day**: one worker on one factory date.

---

## 1. Time

**R-TIME-01 Instants.** Every punch stores the moment it happened as an exact instant (`occurredAt`)
and the moment the server received it (`receivedAt`). Its factory date is worked out once, when it
arrives, and never changes. v1 stored mixed-format text instead (`convex/schema.ts:133`); this is the
root fix for v1's time-zone bugs. **CHANGED** (storage only; same meaning).

**R-TIME-02 Shift length is real elapsed time.** Durations are measured between instants, so a night
that gains or loses an hour for daylight saving is still measured correctly. v1:
`convex/attendanceShifts.ts:29-32`, `README.md:304-305`.

**R-TIME-03 Schedule times on a date.** A schedule time such as 07:00 on a date is turned into an
instant in the factory time zone. If the clock shows that time twice (autumn change), the first one
counts. If the time does not exist (spring change), the moment the clocks jump forward counts.
v1: `convex/scheduleTimes.ts:12-29` (first occurrence; v1 compared wall text in the gap).

**R-TZ-01 One factory time zone.** There is one time zone setting for the whole system.
v1: `convex/localDate.ts:1`.

**R-TZ-02 Time zone is locked once punches exist.** Because factory dates are fixed at arrival, the
time zone can only be changed before the first punch or correction. **CHANGED**: v1 had no setting.

## 2. Kiosk clocks

**R-CLOCK-01** Every kiosk request carries the kiosk's own clock reading. The server compares it with
its own clock. A difference over **2 minutes** marks the kiosk "clock skew" on the Kiosks page and in
alerts. New in v2 (v1 had no check; audit finding, `pi-kiosk/clock_sync.py:1`).

**R-CLOCK-02** A punch is kept but marked **suspect** when any of these is true: the kiosk said its
clock was not synchronized when it captured the punch; the request's clock difference was over
**2 minutes**; the punch time is more than **2 minutes** in the future; or the punch is more than
**30 days** old when it arrives. Suspect punches still count (they are the best evidence there is),
and each one opens a `clock_suspect` exception so a supervisor can confirm or fix it.

**R-CLOCK-03** A punch is refused (kept in the kiosk's quarantine list, never silently lost) only
when its time is impossible: more than **24 hours** in the future, or before **2020-01-01**.

## 3. Punches

**R-PUNCH-01 Evidence is permanent.** Punches are never edited or deleted. Fixes are corrections
(section 8). v1: `vision.md` principle 1, `convex/attendance.ts:113-155`.

**R-PUNCH-02 No double counting.** Each punch carries a unique key made by the kiosk when the punch
happens. Sending the same punch again is harmless. Reusing a key for a different punch is refused.
v1: `convex/attendance.ts:178-189`. **CHANGED**: v1 built the key from worker, second and action
(`pi-kiosk/sync.py:37-42`), so two real punches in the same second could merge; v2 uses a random id.

**R-PUNCH-03 Deactivated workers.** A punch by a worker who has been deactivated is still accepted
and kept (and raises R-EXC-INACTIVE). v1: `convex/attendance.ts:178`.

**R-PUNCH-04 Manual punches.** A supervisor can record a punch at a kiosk with their own PIN. It is
stored as "manual", names that supervisor, and has no recognition score. **CHANGED**: v1 used one
shared PIN and stored manual punches with confidence 1.0 (`pi-kiosk/database.py:1352-1355`).
The kiosk sends the PIN with the punch, sealed so only the server can read it and so it vouches for
that one punch at that one kiosk; the kiosk never stores the PIN itself. The server accepts the punch
only if the named member is an admin or supervisor who was active when the punch was made (one
deactivated or made a viewer afterwards still counts for **30 days**, so an offline punch that uploads
late is kept; a punch dated while they had no rights never counts, even after they are made a
supervisor again) and the PIN is theirs. A PIN replaced after the punch still counts for punches made
before the change, for **30 days**. Otherwise the punch is refused with the reason (wrong PIN, not
allowed), and that reason shows on the Kiosks page (R-KIOSK-05). A punch the server cannot check yet
(PIN locked at that kiosk, no sealing key) is not refused: the kiosk keeps it and sends it again later,
waiting longer each time. A manual punch never carries a liveness result or model version.
**CHANGED**: before this rule, the server accepted any member named by the kiosk and never checked the
PIN, so a stolen kiosk credential could record punches for anyone; and with the sealing key unset,
manual punches are refused at the kiosk and the server (fail closed), with a notice on the Kiosks page.
**CHANGED** (security review): a deactivated supervisor's PIN used to prove backdated punches with no
time limit, reactivation used to open the inactive period to backdated punches, and a locked or
unchecked PIN used to refuse the punch for good.

**R-PUNCH-05 Direction.** An "in" kiosk records clock-ins, an "out" kiosk records clock-outs. An
"auto" kiosk records a clock-out if this worker's last punch at that kiosk was a clock-in less than
**16 hours** ago, otherwise a clock-in. v1: `pi-kiosk/database.py:1232-1260`.

**R-PUNCH-06 Repeat scans.** The same worker recognized again at the same kiosk within **5 minutes**
is shown "already recorded" and no new punch is made. v1: `pi-kiosk/config.py:51`.

## 4. Pairing punches into shifts (the hours engine)

There is exactly one pairing engine in v2. It follows v1 `convex/attendanceShifts.ts`.

**R-PAIR-01 Window.** To judge a worker-day, look at that worker's effective punches on the day
before, the day itself, and the day after, in time order. Ties at the same instant are ordered by
punch id. v1: `convex/attendanceShifts.ts:36-45`, `convex/shiftExceptions.ts:456-459`.

**R-PAIR-02 Clock-ins wait.** A clock-in opens a shift. Further clock-ins before any clock-out join
the same open shift; the first one is kept as the start. v1: `convex/attendanceShifts.ts:72-77`.

**R-PAIR-03 New day, new shift.** A clock-in on a later factory date than the open clock-in does not
continue it: the older clock-in is left unclosed. v1: `convex/attendanceShifts.ts:73-76`.

**R-PAIR-04 Closing a shift.** A clock-out closes the open shift if it is no more than **16 hours**
after the first open clock-in. The shift runs from that first clock-in to this clock-out.
v1: `convex/attendanceShifts.ts:78-81`.

**R-PAIR-05 Too long.** If that clock-out is more than **16 hours** later, no shift is made, the
clock-in is dropped, and the clock-out is marked "overlong". v1: `convex/attendanceShifts.ts:82-85`.

**R-PAIR-06 Orphan clock-out.** A clock-out with no open clock-in is unpaired.
v1: `convex/attendanceShifts.ts:78`.

**R-PAIR-07 Repeats.** A punch of the same type as the punch just before it (in the window) is a
"repeat". v1: `convex/attendanceShifts.ts:70`.

**R-PAIR-08 Shifts belong to their start day.** A completed shift counts on the factory date of its
clock-in, even when the clock-out is the next morning. That next-day clock-out is not an orphan.
v1: `README.md:302-304`, `src/lib/attendance-hours.ts:94-96`.

**R-PAIR-09 "Could pair" evidence.** Separately from the pairing above, a clock-in "could pair" if
the next clock-out at or after it is within **16 hours**; a clock-out "could pair" if the latest
clock-in at or before it is within **16 hours**. This never changes hours; it only stops the system
from suggesting a destructive fix (R-EXC-SEQ-03, R-EXC-MCO-02). v1: `convex/attendanceShifts.ts:46-67`.

## 5. Hours

**R-HOURS-01** A worker-day's hours are the total length of the shifts that start on that date.
v1: `src/lib/attendance-hours.ts:94-96`.

**R-HOURS-02 Withheld, not guessed.** If any of the following is true, the whole day's hours are
withheld (blank, "needs review"), even the parts that look fine:
- an unpaired clock-out on that date (`orphan_out`),
- a repeated clock-in on that date (`repeated_in`),
- a clock-in on that date with no clock-out yet, including when the next clock-in came first
  (`unclosed_in`),
- a shift starting that date longer than **16 hours** (`overlong`).
v1: `src/lib/attendance-hours.ts:60-104`, `README.md:337-345`.

**R-HOURS-03 Overnight note.** A worker whose only punch on a date is the clock-out of the previous
night's shift gets a row with 0.00 hours and a note naming the date where those hours count.
v1: `src/lib/attendance-hours.ts:96`, `README.md:330-336`.

**R-HOURS-04 Export.** The hours CSV has one row per worker-day with a punch, for a date range of up
to **31 days**, and is protected against spreadsheet formula injection. v1: `src/lib/csv.ts`.
**CHANGED**: v1 exported one day computed in the browser with a second pairing engine; v2 exports the
stored server result, so the CSV and the Review screen can never disagree. The server sends it in pages
of at most **500** rows that the dashboard joins, so the export stays complete at any headcount.

**R-HOURS-05 Still clocked in.** A worker-day whose only reason for withheld hours is a clock-in
without a clock-out yet, while the worker is still in (R-ATT-04: under **16 hours**) and no "still
clocked in" exception was raised (R-EXC-MCO-01: the scheduled end has not passed), is a shift in
progress: its row says "still clocked in; hours not final" and is not counted as needing review before
payroll. Once the scheduled end passes (or, without a schedule, **16 hours** pass) it is "needs review"
as in R-HOURS-02. Hours stay blank either way. **CHANGED** (v2 review, Dec 2026): the export labelled
today's open shifts "needs review" while people were still at work. v1 had no live export.

## 6. Schedules

**R-SCHED-01 Same day only.** A schedule starts and ends on the same day, end after start, times as
HH:MM. Overnight and 24-hour schedules cannot be created. Imported v1 schedules that break this are
kept, shown with a warning, and raise R-EXC-SCHED. v1: `convex/scheduleTimes.ts:6-10`, `README.md:10`.

**R-SCHED-02 Which schedule applies.** For a worker on a date, look at active schedules for that
weekday. If any match the worker's department (case and spaces ignored), use those; otherwise use
schedules with no department. v1: `convex/scheduleAssignment.ts:16-22`.

**R-SCHED-03 No guessing between schedules.** If exactly one schedule applies, it is used. If none
applies, the worker is "unscheduled". If more than one applies, nothing is picked ("ambiguous");
schedule-based checks are switched off for that worker-day. v1: `convex/scheduleAssignment.ts:22-24`.

**R-SCHED-04 Edits apply forward.** Editing or removing a schedule recomputes today and later dates;
past days keep the schedules they were computed with, even when a late punch, a correction or the
5-minute recompute recomputes them (until an admin runs a recompute for them). **CHANGED**: v1
computed everything at read time, so schedule edits silently rewrote past days.

## 7. Who is expected, present, late, missing

**R-ROSTER-01 New starters.** A worker who joined after their shift's start time on a date is not
judged for that date: no "missing" or "late". If they did punch, their punches are kept but arrival
is not judged. v1: `convex/rosterMembership.ts:14-41`.

**R-ATT-01 Not yet due.** A scheduled worker with no clock-in, before the scheduled start has passed,
is "not yet due". v1: `convex/shiftBriefing.ts:479-495`.

**R-ATT-02 Missing.** After the scheduled start has passed (strictly after, no grace minutes) with no
clock-in that date, the worker is "missing". v1: `convex/scheduleTimes.ts:25`.

**R-ATT-03 Late.** Minutes late = first clock-in minus scheduled start, both cut to the whole minute.
More than 0 is late. v1: `convex/scheduleTimes.ts:45-56`.

**R-ATT-04 Present / clocked out.** "In" means the worker's most recent effective punch is a clock-in
less than **16 hours** old (this covers night shifts that started yesterday). v1 briefing:
`convex/shiftBriefing.ts:489-500`. **CHANGED**: v1 looked only at the selected date's punches.

**R-ATT-05 Department coverage.** For each department+schedule group: "covered"; "short" if anyone
is missing or late; "critical" if nobody due is present and someone is missing or the shift has not
ended; "not yet due" if nobody is due yet. v1: `convex/shiftBriefing.ts:632-645`.

## 8. Exceptions (things a supervisor must look at)

### 8.1 How every exception behaves

**R-EXC-01 Stable identity.** Each exception has a fixed identity: date + type + worker (+ the punch,
for punch-level types). The same problem is the same row every time it is recomputed, so a review
stays attached to it. v1 lost reviews when later punches arrived (fixed several times, e.g. #336);
this is the fix. **CHANGED** (storage).

**R-EXC-02 When it is recomputed.** A worker's exceptions for a date are recomputed when a punch or
correction for that worker lands on that date or a neighbouring date, when schedules change
(R-SCHED-04), and every **5 minutes** for today and yesterday so time-based checks (missing,
still clocked in) appear on time. A recompute that changes nothing writes nothing; the 5-minute pass
records, per date, when it last looked at every row, and that counts as the rows' last check.
Deactivating or reactivating a worker recomputes their yesterday the way the 5-minute pass covers it
from then on (every row of an active worker, a still-open clock-in of an inactive one), so a pass
already under way never counts a row it skipped as checked.
**CHANGED** (v2 review, Dec 2026): every pass used to rewrite every row with a new timestamp.

**R-EXC-03 Cleared automatically.** If new evidence means the problem no longer exists (for example
the missing clock-in arrived), the exception becomes "cleared". If it comes back with the same
evidence, its previous review status comes back too.

**R-EXC-04 Reviews reopen only on relevant change.** A reviewed or ignored exception reopens only if
the evidence that matters for that type changes:
- late and missing arrival: the schedule and the day's clock-ins;
- still clocked in: the schedule, punches on the day before and the day, and next-day punches within
  **16 hours** of the open clock-in;
- schedule problems: the schedule candidates only (punches never reopen them);
- punch-level types: that punch only.
v1: `convex/shiftExceptions.ts:371-385`, `:854-884`.

**R-EXC-05 Statuses.** People set open, reviewed, or ignored (with an optional note). The system sets
cleared. Order shown: open first, then critical, warning, info, then by time.
v1: `convex/shiftExceptions.ts:890-899`.

### 8.2 Exception types

**R-EXC-MA Missing arrival** (critical). Arrival is "missing" (R-ATT-02) and the worker is fully on
the roster (R-ROSTER-01). Suggested fix: add a clock-in at the scheduled start.
v1: `convex/shiftExceptions.ts:551-574`, `:262-276`.

**R-EXC-LA Late arrival** (warning; critical at **30** or more minutes). Suggested fix: review only;
the kiosk clock-in is the evidence. v1: `convex/shiftExceptions.ts:576-607`, `:324-334`.

**R-EXC-MCO-01 Still clocked in** (warning). The worker has a unique supported schedule, the last
effective punch on the date is a clock-in that was not paired, and the scheduled end has passed.
No schedule means no exception. v1: `convex/shiftExceptions.ts:609-612`.

**R-EXC-MCO-02** If that clock-in "could pair" (R-PAIR-09), suggest review only: a later clock-out
might close it. v1: `convex/shiftExceptions.ts:613-615`.

**R-EXC-MCO-03 Possibly still working.** The clock-in could run past midnight when, in factory wall
time, it is at or after the scheduled end, or clock-in + the longer of (scheduled length, **8 hours**)
reaches midnight. Such a shift, within **16 hours** of its clock-in, "may still be in progress":
review only, and closeout needs an acknowledgement note. v1: `convex/shiftExceptions.ts:103-128`,
`:616-619`, `README.md:314-322`.

**R-EXC-MCO-04** Otherwise: if the clock-in is after the scheduled end, review only (the scheduled
end would be before the clock-in); else suggest adding a clock-out at the scheduled end.
v1: `convex/shiftExceptions.ts:620-657`, `README.md:323-325`.

**R-EXC-SEQ-01 Bad scan sequence**, one per punch on the date that is: a repeat (R-PAIR-07); the
date's first punch being an unpaired clock-out; or an overlong clock-out (R-PAIR-05).
v1: `convex/shiftExceptions.ts:661-667`.

**R-EXC-SEQ-02** Critical when it is the date's first punch and an unpaired clock-out, or overlong;
otherwise warning. v1: `convex/shiftExceptions.ts:684`.

**R-EXC-SEQ-03** Suggested fix: void that punch, except review only when the punch is overlong,
"could pair" (R-PAIR-09), is a repeat whose earlier punch is on another date, or was itself added by
a correction (reverse the correction instead). v1: `convex/shiftExceptions.ts:668-674`, `:294-322`.

**R-EXC-SCHED Schedule problems.** `ambiguous_schedule` (critical) when more than one schedule
applies; `unsupported_schedule` (critical) when the one schedule breaks R-SCHED-01; schedule-based
checks are off for that worker-day. `unassigned_schedule` (warning) when none applies **and the
worker has punches that day**. Review only, link to schedules. v1: `convex/shiftExceptions.ts:519-549`.
**CHANGED**: v1 raised "unassigned" for every active worker on every day without a schedule
(weekends included); v2 raises it only when the worker actually came in.

**R-EXC-INACTIVE Deactivated worker scanned** (critical). A kiosk face punch from a worker who is
deactivated, at or after the deactivation time. Review only (access review).
v1: `convex/inactiveWorkerScans.ts:115-186`. **CHANGED**: v1 reconstructed the deactivation time
from the audit log; v2 stores it on the worker.

**R-EXC-CLOCK Suspect kiosk time** (warning). One per suspect punch (R-CLOCK-02). Review only. New.

**R-EXC-RECOG Recognition review** (warning). A recognition attempt that was accepted with a margin
of **0.08** or less, or was a near miss. Review only, link to the Kiosks recognition view.
v1: `convex/shiftExceptions.ts:755-835`. **CHANGED**: v1 also raised an "info" exception for every
rejected/unknown face; v2 keeps those only as recognition statistics on the Kiosks page, because an
unknown face is not an attendance record and was noise in the closeout checklist.

## 9. Corrections

**R-CORR-01 Kinds.** Add a clock-in, add a clock-out, or void a punch. A reason is required (up to
**1000** characters). v1: `convex/attendanceCorrections.ts:110-130`.

**R-CORR-02 Added punches.** The time must fall on the correction's date and must not be more than
**1 minute** in the future. v1: `convex/attendanceCorrections.ts:199-210`.

**R-CORR-03 Voids.** Only a raw kiosk punch of the same worker on the same date can be voided, and
only once while the void is active. Punches added by corrections are removed by reversing their
correction. v1: `convex/attendanceCorrections.ts:176-198`.

**R-CORR-04 From an exception.** A correction started from an exception is accepted only if the
exception's evidence has not changed since the supervisor looked at it, and the action matches the
suggested action (and, for a void, the same punch). v1: `convex/attendanceCorrections.ts:166-174`.

**R-CORR-05 Reversal.** Any correction can be reversed once, with a reason. The effective record
returns to what it was. Nothing is deleted. v1: `convex/attendanceCorrections.ts:227-265`.

**R-CORR-06 Audit.** Every correction and reversal records who, when, and why, and is in the audit
log. v1: `vision.md` principle 4.

**R-CORR-07 Closed days.** Corrections on a completed closeout date are allowed; the closeout then
shows "attendance changed since signing" (R-CLOSE-07). v1: `convex/signedAttendanceEvidence.ts:89-107`.

## 10. Closeout (signing off a day)

**R-CLOSE-01** One closeout per factory date: open, completed, or reopened. Each save raises its
revision; a save based on an old revision is refused. v1: `convex/shiftCloseouts.ts:604-611`.

**R-CLOSE-02 Blockers.** A day has blockers when any of these exist:
1. workers with schedule problems (R-EXC-SCHED) that day, even if reviewed;
2. workers not yet due (signing before the shift started);
3. open critical exceptions;
4. open "still clocked in" exceptions;
5. kiosks with warnings right now (not online, device fault, punches waiting to upload, clock skew);
6. open recognition reviews.
v1: `convex/shiftCloseouts.ts:123-226`, `:634-641`.

**R-CLOSE-03 Acknowledging.** With blockers, completing needs an explicit acknowledgement and a note.
The acknowledgement is tied to the exact blockers seen; if they change, it no longer counts and must
be given again. v1: `convex/shiftCloseouts.ts:431-453`, `:643-655`.

**R-CLOSE-04 Complete.** Completing stores the day's counts and an evidence fingerprint (R-CLOSE-06)
and a history entry with who and when. A new completion requires the reviewed date, counts,
blockers and version 3 attendance evidence to match at submission, even if the last blocker
cleared. Reject missing or stale review evidence without writing. Completing an already
completed day at its current revision does nothing. Completing
today or yesterday is refused for a few minutes after a scheduled start or end passes, until the
recompute (R-EXC-02) has caught up, so the stored counts never predate a missing arrival. It is also
refused while the recompute after a schedule change is still running, including each worker's recompute
of later dates (one of which can become today across factory midnight), and for a day that has not
started yet. "Running" means its next step is waiting or in progress: a recompute that failed or was
canceled no longer holds up completing (R-SYS-01). **CHANGED** (v2 review, Dec 2026): a failed
recompute used to block every closeout until someone edited the database.
v1: `convex/shiftCloseouts.ts:612-616`, `:657-699`.

**R-CLOSE-05 Reopen.** Only a completed day can be reopened; this clears the acknowledgement and adds
a history entry. Notes cannot be changed while completed. v1: `convex/shiftCloseouts.ts:617-622`.

**R-CLOSE-06 Evidence fingerprint.** Every new completion stores version 3. The SHA-256 covers
each raw punch and correction on that factory date, including reversals, and next-day clock-outs
that close that date’s shifts. It also covers each hours row’s worker ID, first in, last out,
elapsed milliseconds or withheld value, withholding reasons and overnight attribution. These
values capture prior-day changes that affect the day’s hours even when the raw counts match.
Roster display fields and recomputation timestamps are excluded.

**R-CLOSE-07 Changed since signing.** Compare with the stored version. A matching version 3
digest verifies the covered fields. A matching version 2 digest cannot verify prior-day effects
on hours. Report that limitation, and still report known changes when a version 2 digest differs.
Missing evidence cannot verify a completed day. Reading or retrying an existing completion
never upgrades it. A subsequent explicit reopen and completion retains the original history.

## 11. Kiosk health and alerts

**R-KIOSK-01 Status.** From the last authenticated contact: online within **15 minutes**, stale
within **60 minutes**, offline after that, or never. v1: `src/lib/kiosk-sync-status.ts:2-11`.

**R-KIOSK-02 Device fault.** Camera or model not working, or one of these reported problems: camera
error, model error, no roster, model version mismatch, anti-photo check required but unavailable.
v1: `convex/shiftBriefing.ts:145-157`.

**R-KIOSK-03 Warnings.** A kiosk has a warning if it is not online, has a device fault, has punches
waiting to upload, or has clock skew (R-CLOCK-01). One kiosk counts once.
v1: `convex/shiftBriefing.ts:159-166`.

**R-KIOSK-04 Quiet contact.** Every kiosk request records the kiosk's clock (R-CLOCK-01), and a
heartbeat also records last contact and health, but the stored kiosk changes only when something shown
changes: status or warnings, clock synchronization, a clock difference that moved by **1 second** or
more, or a health value other than the last scan time and waiting match records. Otherwise last contact
and the other times are refreshed at most once a **minute**, so "last contact" on the dashboard is
accurate to within a minute and status (R-KIOSK-01) is unaffected. **CHANGED** (v2 review, Dec 2026):
every request (several a minute per kiosk) rewrote the kiosk and refreshed every open dashboard.

**R-KIOSK-05 Refused punches.** A kiosk reports how many punches the server refused, by reason, for as
long as it keeps them (**90 days**). The Kiosks page shows each reason (for example "3 manual punches
refused: wrong supervisor PIN"), and Today's kiosk card shows those from the last 7 days, so the office
can add a correction for a real punch. They are not R-KIOSK-03 warnings and never block a closeout.
A punch the server asked to send again later (R-PUNCH-04) is waiting to upload, not refused, and is
counted once, as refused, only if the server later refuses it.
**CHANGED** (new): refused punches were only a count in the kiosk's health details, without reasons.

**R-ALERT-01** Every **15 minutes** the server checks active kiosks for: offline, never synced, device
fault, stale, **50**+ punches waiting, clock skew (new). Offline and stale never fire together.
v1: `convex/alerts.ts:117-157`, `convex/crons.ts:9`.

**R-ALERT-02** An alert email is sent when a condition starts, repeated every **6 hours** while it
lasts, and one recovery email when it clears. v1: `convex/alerts.ts:160-235`.
**CHANGED**: email only; v1's generic webhook has no cited consumer.

**R-ALERT-03 Delivery never silently drops an alert.** Each alert email is stored before it is sent
and carries a stable idempotency key, so a retry is never sent twice. Network errors, "too many
requests" (429) and provider errors (5xx) are retried with backoff (1, 2, 4 … 60 minutes; at most
**8** tries, about two hours). Any other rejection (4xx) is not retried. An email that is given up
on is written to the server log with its full text. Sent and given-up emails are deleted after
**30** days. Without email settings, alerts are only written to the log and nothing is stored.
v1 marked a kiosk alert as sent only after delivery, so the next check tried again
(`convex/alerts.ts:546-613`), and sent people alerts with an idempotency key
(`convex/peopleAlerts.ts:101-110`). **CHANGED**: v2 retries the stored email itself, with backoff.

## 11a. System health and retention

**R-SYS-01 A stopped recompute is shown, not hidden.** If the recompute after a schedule change (or a
worker's recompute of later dates) fails or is canceled, Today shows "Attendance stopped updating after
a schedule change" (critical, listed first) and Settings explains it; days can still be signed off
(R-CLOSE-04). An admin's "Recompute again" restarts each stopped recompute where it stopped (in batches
of **100**), and is audited when it restarted something. New in v2 (v2 review, Dec 2026).

**R-RETAIN-01 Recognition attempts are kept 90 days.** A daily job deletes recognition attempts whose
factory date is more than **90 days** ago (the same 90 days kiosks keep refused scans), a batch at a
time. Punches, corrections, exceptions, closeouts and the audit log are never deleted. A recognition
review exception keeps its own facts after its attempt is gone. New in v2 (v2 review, Dec 2026); the
bound matches the kiosk's `kioskProtocol.quarantineRetentionDays`.

## 12. Faces and biometric data

**R-BIO-01 Consent.** A face can only be saved with a consent acknowledgement made in the last
**10 minutes**; the server records when and by whom. v1: `src/lib/biometric-consent.ts:1-37`,
`RETENTION.md`.

**R-BIO-02 What is stored.** Only a 512-number face template per worker, with the model version it
was made with. **No photos are stored anywhere** and nothing is ever sent to kiosks except templates.
**CHANGED**: v1 stored up to 6 photos and sent one to every kiosk (`convex/workers.ts:528`).

**R-BIO-03 Roster counter.** Every change to a worker (new, edit, face saved, deactivated, purged)
raises one shared counter in the same step. v1: `convex/rosterSequence.ts:16-30`.

**R-BIO-04 Purge.** An admin can purge a worker's face data with a reason. The template is deleted,
the worker is deactivated, and it is audited. Kiosk enrollments for the worker that are still waiting
for approval (R-PIN-04) are cancelled in the same step: their face scans are deleted, each cancellation
is audited, and they can never be approved, even after the worker is reactivated. The purge is
"confirmed" only when every active kiosk has acknowledged a roster that includes it. v1: `convex/workers.ts:437-490`, `RETENTION.md`.
A kiosk overwrites a removed template in its database file and clears it from the database's
write-ahead log as it applies the roster. **CHANGED**: v2 kiosks used to only blank the field, which
left the old bytes in free space and in the log. A kiosk upgraded from that software rewrites its
database once (VACUUM), so space freed before the change is scrubbed too.

**R-BIO-05 Model versions never mix.** A template made with a different model version is never used
for matching; that worker shows "needs re-enrollment". v1: `pi-kiosk/embeddings.py:5`.

## 13. Recognition at the door

**R-MATCH-01 Threshold.** The best match must score at least **0.45**. v1: `pi-kiosk/config.py:134`.

**R-MATCH-02 Margin.** When two or more workers are enrolled, the best must beat the second best by
more than **0.08**. v1: `pi-kiosk/matching.py:7-14`.

**R-MATCH-03 Steady match.** A worker is accepted after **3** consecutive frames that each pass
R-MATCH-01/02 on their own, with no gap over **2 seconds**; averaging can never rescue a frame that
failed. v1: `pi-kiosk/matching.py:28-87`.

**R-MATCH-04 Fresh frames only.** A result older than **5 seconds** is thrown away.
v1: `pi-kiosk/scan_freshness.py:4-10`.

**R-MATCH-05 Labels.** Accepted; near miss (within **0.08** below the threshold); ambiguous (margin
too small); unknown. v1: `pi-kiosk/main.py:566-575`.

**R-MATCH-06 Anti-photo check.** Off by default; can be turned on per kiosk. When on and the check
fails, no punch is recorded. When on but unavailable, the kiosk reports a device fault and offers
manual punch only. v1: `pi-kiosk/config.py:126`, `convex/shiftBriefing.ts:145-151`.

**R-ENROLL-01 Good photo.** Exactly one clear face: no face, or a second face at least **40%** the
size of the largest, or a face smaller than **80** pixels, is rejected with the reason shown.
v1: `face-service/enrollment_quality.py:22`, `:68-75` (size rule is new).

**R-ENROLL-02 Consistent photos.** Capture **3** frames; every pair must be at least **0.6** similar.
If not, drop the single worst frame and check once more. At least **2** must remain.
v1: `face-service/enrollment_quality.py:95-133`.

**R-ENROLL-03 Template.** The saved template is the normalized average of the kept frames.
v1: `face-service/main.py` `/encode`.

**R-ENROLL-04 Where.** Enrollment works at a kiosk (supervisor PIN) or in the dashboard browser,
with the same models and the same processing. **CHANGED**: v1 used a separate server (Haar detector)
for enrollment and a different detector at the door (audit finding).

## 14. People and access

**R-AUTH-01 Roles.** Admin (everything), supervisor (review, correct, close out, add workers,
enroll faces), viewer (read only). Only an admin can change an existing worker's name, employee ID
or department; a supervisor's save that leaves all three unchanged is accepted.
v1: `convex/workers.ts:336-342`. **CHANGED** name: v1 "enrollment" role is v2 "supervisor"
(same permissions, `convex/shiftCloseouts.ts:586`).

**R-AUTH-02 Accounts are invite only.** Only an admin creates accounts, with a temporary password
that must be changed at first sign-in. The last active admin cannot be removed or demoted.
v1: `convex/auth.ts:57-60`, `convex/access.ts:92-96`.

**R-AUTH-03 Sign-outs are real.** Disabling an account or changing a password ends every existing
session at once. v1: `convex/access.ts:51-68`.

**R-PIN-01 Kiosk PINs.** Each admin or supervisor can set a personal kiosk PIN (**6-8** digits). Kiosks
receive only a lossy check value (**12** bits from a separately salted hash), so a PIN works offline:
it turns away about 4095 of every 4096 wrong PINs, but someone who steals a kiosk and tries every PIN
is left with hundreds (6 digits) to tens of thousands (8 digits) of candidates, not the PIN. Rarely a
wrong PIN passes the kiosk's check, or one PIN fits two supervisors (the kiosk then asks who it is);
everything that matters is checked again by the server against the full hash (R-PUNCH-04, R-PIN-04).
**CHANGED**: v1 used one shared PIN per kiosk; and earlier v2 kiosks received the full hash, which a
stolen kiosk gave up in minutes. PINs set before this change must be set again (the dashboard says so);
kiosks ignore them until then.

**R-PIN-02 Lockout.** **5** wrong PINs lock that kiosk's PIN pad for **5 minutes**.
v1: `pi-kiosk/kiosk_ui_auth.py:20-22`. The server counts wrong PINs it checks (manual punches and
kiosk enrollment) per supervisor **per kiosk**: **5** lock that supervisor at that kiosk for 5 minutes,
doubling with each lockout in a row up to **24 hours**; the right PIN resets it. A punch refused for
another reason (unknown worker, invalid, not allowed) is never counted, and a replaced PIN that proves
an older punch does not count either (but does not end a lockout). **CHANGED**: the
server's count was per supervisor across all kiosks, so a stolen kiosk could lock a supervisor out
everywhere; and the doubling keeps a stolen kiosk from trying its candidate PINs quickly.
**CHANGED** (security review): those rows and the replaced PIN used to count as wrong tries, so right
PINs could lock a supervisor out.

**R-PIN-03** A PIN is needed for: manual punch, kiosk enrollment, viewing the kiosk's local admin page.
When one PIN fits two supervisors (R-PIN-01), the kiosk holds it in memory only while it asks who it
is, for at most **30 seconds**; the kiosk's page never gets the PIN back, and the kiosk service never
writes a core dump.

**R-PIN-04** Kiosk enrollment also sends the PIN to the server, which checks it again (and applies
the same lockout), so a stolen kiosk credential without a supervisor's PIN cannot enroll faces.
A stolen kiosk narrows a PIN to a list of candidates (R-PIN-01) that can be tried against the server,
slowly (R-PIN-02), so a kiosk enrollment that passes every check is only saved as **waiting for
approval**: it is not on the roster and is never used for matching, and a worker being re-enrolled
keeps their current face until then. An admin or supervisor other than the one whose PIN was used
approves it in the dashboard, which adds the worker or replaces the face exactly as the kiosk would
have; anyone who can approve may reject it instead (the PIN's owner may reject their own), which
deletes the face scans. Unapproved enrollments expire after **7 days** and their scans are deleted.
Every submit, approval, rejection and expiry is audited with its kiosk and supervisor. Enrollment
in the dashboard by a signed-in admin or supervisor takes effect at once.
