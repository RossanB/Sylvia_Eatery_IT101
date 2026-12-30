import type { AttendanceEvent } from "@/domain/types";
import { formatManila, workedMinutes } from "@/domain/catalog";

export type AttendanceShiftView = {
  id: string;
  employeeId: string;
  employeeName?: string;
  clockIn: string | null;
  clockOut: string | null;
  recordVersion?: number;
  confirmed?: boolean;
  confirmedAt?: string | null;
  pendingSync?: boolean;
};

export type GroupedShift = {
  id: string;
  employeeId: string;
  employeeName: string;
  clockIn: string | null;
  clockOut: string | null;
  recordVersion: number;
  confirmed: boolean;
  confirmedAt: string | null;
  pendingSync: boolean;
  incomplete: boolean;
  overnight: boolean;
  events: AttendanceEvent[];
  breaks: Array<{ start: string; end: string | null }>;
  breakMinutes: number | null;
  workedMinutes: number | null;
  status: "waiting" | "awaiting" | "confirmed" | "incomplete" | "open";
};

function manilaDate(iso: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date(iso));
}

export function formatManilaTime(iso: string): string {
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function formatDuration(minutes: number | null): string | null {
  if (minutes === null || !Number.isFinite(minutes) || minutes < 0) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} hr`;
  return `${hours} hr ${rest} min`;
}

export function confirmationLabel(status: GroupedShift["status"]): string {
  if (status === "waiting") return "Waiting to sync";
  if (status === "confirmed") return "Confirmed";
  if (status === "incomplete") return "Incomplete";
  if (status === "open") return "Open shift";
  return "Awaiting confirmation";
}

function breakPeriods(events: AttendanceEvent[]) {
  const chronological = [...events].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  const breaks: Array<{ start: string; end: string | null }> = [];
  let open: string | null = null;
  for (const event of chronological) {
    if (event.kind === "break-start") open = event.at;
    if (event.kind === "break-end" && open) {
      breaks.push({ start: open, end: event.at });
      open = null;
    }
  }
  if (open) breaks.push({ start: open, end: null });
  return breaks;
}

function breakMinutes(breaks: Array<{ start: string; end: string | null }>): number | null {
  if (breaks.some((item) => !item.end)) return null;
  return Math.floor(breaks.reduce((total, item) => {
    const start = Date.parse(item.start);
    const end = Date.parse(item.end ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return total;
    return total + (end - start) / 60000;
  }, 0));
}

export function groupAttendanceShifts(
  events: AttendanceEvent[],
  shifts: AttendanceShiftView[] | undefined,
  names: Record<string, string> = {},
): GroupedShift[] {
  const source = shifts && shifts.length > 0
    ? shifts
    : inferShifts(events);
  return source.map((shift) => {
    const related = events.filter((event) => {
      if ("shiftId" in event && typeof (event as { shiftId?: string }).shiftId === "string") {
        return (event as { shiftId?: string }).shiftId === shift.id;
      }
      const at = Date.parse(event.at);
      const start = shift.clockIn ? Date.parse(shift.clockIn) : Number.NaN;
      const end = shift.clockOut ? Date.parse(shift.clockOut) : Number.POSITIVE_INFINITY;
      return Number.isFinite(at) && Number.isFinite(start) && at >= start && at <= end;
    }).sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
    const usable = related.length > 0 ? related : eventsForWindow(events, shift);
    const breaks = breakPeriods(usable);
    const pendingSync = Boolean(shift.pendingSync) || usable.some((event) => event.reason === "Waiting to sync");
    const incomplete = Boolean(shift.clockIn && !shift.clockOut) || breaks.some((item) => !item.end);
    const confirmed = Boolean(shift.confirmed) && !pendingSync && !incomplete;
    const overnight = Boolean(shift.clockIn && shift.clockOut && manilaDate(shift.clockIn) !== manilaDate(shift.clockOut));
    const newestFirst = [...usable].sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
    const worked = shift.clockIn
      ? workedMinutes(newestFirst, shift.clockOut ? Date.parse(shift.clockOut) : Date.now())
      : null;
    let status: GroupedShift["status"] = "awaiting";
    if (pendingSync) status = "waiting";
    else if (!shift.clockOut || breaks.some((item) => !item.end)) status = shift.clockOut ? "incomplete" : "open";
    else if (confirmed) status = "confirmed";
    return {
      id: shift.id,
      employeeId: shift.employeeId,
      employeeName: shift.employeeName || names[shift.employeeId] || "Employee",
      clockIn: shift.clockIn,
      clockOut: shift.clockOut,
      recordVersion: shift.recordVersion ?? 1,
      confirmed,
      confirmedAt: shift.confirmedAt ?? null,
      pendingSync,
      incomplete,
      overnight,
      events: usable,
      breaks,
      breakMinutes: breakMinutes(breaks),
      workedMinutes: Number.isFinite(worked) ? worked : null,
      status,
    };
  }).sort((left, right) => Date.parse(right.clockIn ?? "") - Date.parse(left.clockIn ?? ""));
}

function eventsForWindow(events: AttendanceEvent[], shift: AttendanceShiftView) {
  const start = shift.clockIn ? Date.parse(shift.clockIn) : Number.NaN;
  const end = shift.clockOut ? Date.parse(shift.clockOut) : Number.POSITIVE_INFINITY;
  return events.filter((event) => {
    const at = Date.parse(event.at);
    return Number.isFinite(at) && Number.isFinite(start) && at >= start - 1000 && at <= end + 1000;
  }).sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

function inferShifts(events: AttendanceEvent[]): AttendanceShiftView[] {
  const chronological = [...events].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  const shifts: AttendanceShiftView[] = [];
  let current: AttendanceShiftView | null = null;
  for (const event of chronological) {
    if (event.kind === "in") {
      current = { id: event.id, employeeId: "self", clockIn: event.at, clockOut: null, pendingSync: event.reason === "Waiting to sync" };
      shifts.push(current);
    } else if (current && event.kind === "out") {
      current.clockOut = event.at;
      current = null;
    }
  }
  return shifts;
}

export function shiftDateLabel(shift: GroupedShift): string {
  if (!shift.clockIn) return "Date unavailable";
  const start = formatManila(shift.clockIn);
  if (!shift.clockOut) return start;
  if (!shift.overnight) return start;
  return `${start} to ${formatManila(shift.clockOut)}`;
}
