import type { AttendanceWithWorker } from './types';
import { createAttendanceClock } from './attendance-time';
import { getFactoryLocalDateString } from './date';

// Payroll policy: longer intervals cannot safely be inferred from punches.
export const MAX_PLAUSIBLE_SHIFT_HOURS = 16;

export interface HoursExportRow {
  workerId: string; employeeId: string;
  name: string; department: string; firstIn: string; lastOut: string;
  hours: string; note: string; ambiguous: boolean;
}

export function buildHoursExportRows(
  events: AttendanceWithWorker[],
  boundaryEvents: AttendanceWithWorker[],
  date: string,
  previousEvents: AttendanceWithWorker[] = [],
): HoursExportRow[] {
  const clock = createAttendanceClock();
  const eventTimes = new Map<AttendanceWithWorker, { day: string; instant: number }>();
  const eventTime = (event: AttendanceWithWorker) => {
    const cached = eventTimes.get(event);
    if (cached) return cached;
    const instant = clock.instantMs(event);
    const day = Number.isFinite(instant) ? getFactoryLocalDateString(new Date(instant)) : event.timestamp.slice(0, 10);
    const time = { day, instant };
    eventTimes.set(event, time);
    return time;
  };
  const byWorker = new Map<string, { name: string; department: string; employeeId: string; events: AttendanceWithWorker[] }>();
  const orderedEvents = [...previousEvents, ...events, ...boundaryEvents].sort(clock.compare);
  // Anchor row order and labels to this day's punches. Neighboring history
  // supplies pairing evidence without changing an otherwise normal CSV row.
  for (const event of orderedEvents) {
    if (eventTime(event).day !== date || byWorker.has(event.worker_id)) continue;
    byWorker.set(event.worker_id, {
      name: event.worker_name || event.worker_id,
      department: event.worker_department || '',
      employeeId: event.worker_employee_id || '',
      events: [],
    });
  }
  for (const event of orderedEvents) {
    byWorker.get(event.worker_id)?.events.push(event);
  }

  const rows: HoursExportRow[] = [];
  for (const [workerId, entry] of byWorker) {
    let totalMs = 0;
    const reviewReasons = new Set<string>();
    const notes = new Set<string>();
    let firstIn: string | null = null;
    let lastOut: string | null = null;
    let openIn: AttendanceWithWorker | null = null;
    const openReasons = new Set<string>();
    // Unresolvable legacy punches sort after valid neighboring-day events.
    // Flag selected-day rows before the pairing loop can stop at that boundary.
    if (entry.events.some(event => {
      const { day, instant } = eventTime(event);
      return day === date && !Number.isFinite(instant);
    })) {
      reviewReasons.add('invalid interval timestamps');
    }
    for (const event of entry.events) {
      const { day, instant } = eventTime(event);
      if (!Number.isFinite(instant)) continue;
      const startsOnSelectedDate = openIn && eventTime(openIn).day === date;
      // Next-day evidence only closes (or invalidates) this day's open shift.
      if (day > date && !startsOnSelectedDate) break;
      if (event.event_type === 'clock_in') {
        if (day > date) {
          reviewReasons.add('next-day clock-in before clock-out');
          openIn = null;
          break;
        }
        if (day === date && !firstIn) firstIn = event.timestamp;
        if (openIn) {
          openReasons.add('repeated clock-in before clock-out');
          if (day === date) {
            openReasons.forEach((reason) => reviewReasons.add(reason));
            // A new day cannot safely continue yesterday's unclosed shift.
            if (!startsOnSelectedDate) openIn = event;
          }
        } else {
          openIn = event;
          openReasons.clear();
        }
      } else if (event.event_type === 'clock_out') {
        // Preserve the actual last exit even when it cannot be paired.
        if (day === date || startsOnSelectedDate) lastOut = event.timestamp;
        if (!openIn) {
          if (day === date) reviewReasons.add('clock-out without clock-in');
          continue;
        }
        const durationMs = instant - eventTime(openIn).instant;
        if (day === date || startsOnSelectedDate) {
          openReasons.forEach((reason) => reviewReasons.add(reason));
          if (!Number.isFinite(durationMs) || durationMs < 0) {
            reviewReasons.add('invalid interval timestamps');
          } else if (durationMs > MAX_PLAUSIBLE_SHIFT_HOURS * 3_600_000) {
            reviewReasons.add(`interval exceeds ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour maximum shift`);
          }
          // Completed shifts are paid on their start date, never twice.
          if (startsOnSelectedDate) totalMs += durationMs;
          else notes.add(`overnight shift hours counted on ${eventTime(openIn).day}`);
        }
        openIn = null;
        openReasons.clear();
      }
    }
    if (openIn && eventTime(openIn).day === date) {
      reviewReasons.add('clock-in without clock-out (still clocked in)');
    }
    const ambiguous = reviewReasons.size > 0;
    const hours = totalMs > 0 ? (totalMs / 3_600_000).toFixed(2) : '0.00';
    rows.push({
      workerId, employeeId: entry.employeeId,
      name: entry.name, department: entry.department, firstIn: firstIn || '',
      lastOut: lastOut || '', hours: ambiguous ? '' : hours, ambiguous,
      // Withhold the entire row, including otherwise valid partial intervals.
      note: ambiguous ? `needs review: ${[...reviewReasons].join('; ')}; hours withheld` : [...notes].join('; '),
    });
  }

  return rows;
}
