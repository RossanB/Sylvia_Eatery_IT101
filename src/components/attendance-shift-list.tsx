"use client";

import { Button } from "@/components/ui";
import { confirmationLabel, formatDuration, formatManilaTime, groupAttendanceShifts, shiftDateLabel, type AttendanceShiftView } from "@/domain/attendance";
import { formatManila } from "@/domain/catalog";
import type { AttendanceEvent } from "@/domain/types";

export function AttendanceShiftList({
  events,
  shifts,
  names,
  canConfirm = false,
  onConfirm,
}: {
  events: AttendanceEvent[];
  shifts?: AttendanceShiftView[];
  names?: Record<string, string>;
  canConfirm?: boolean;
  onConfirm?: (shift: { id: string; recordVersion: number }) => void;
}) {
  const grouped = groupAttendanceShifts(events, shifts, names);
  if (grouped.length === 0) return null;
  return (
    <ul className="grid gap-3">
      {grouped.map((shift) => (
        <li data-shift={shift.status} key={shift.id} className="rounded-[20px] bg-paper px-3 py-3 ring-1 ring-line">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-semibold break-words">{shift.employeeName}</p>
              <p className="text-sm text-ink">{shiftDateLabel(shift)}</p>
            </div>
            <span className={`shrink-0 rounded-full px-2 py-1 text-[11px] font-semibold ${shift.status === "confirmed" ? "bg-sage/15 text-sage" : shift.status === "waiting" ? "bg-honey/40 text-espresso" : "bg-blush text-ink"}`}>
              {confirmationLabel(shift.status)}
            </span>
          </div>
          <dl className="mt-2 grid gap-1 text-sm">
            <div className="flex justify-between gap-2"><dt className="shrink-0 text-ink">Clock in</dt><dd className="text-right">{shift.clockIn ? formatManila(shift.clockIn) : "Not recorded"}</dd></div>
            <div className="flex justify-between gap-2"><dt className="shrink-0 text-ink">Clock out</dt><dd className="text-right">{shift.clockOut ? formatManila(shift.clockOut) : "Still open"}</dd></div>
            {shift.breaks.length > 0 ? shift.breaks.map((item) => (
              <div key={`${item.start}-${item.end ?? "open"}`} className="flex justify-between gap-2">
                <dt className="shrink-0 text-ink">Break</dt>
                <dd className="text-right">{formatManilaTime(item.start)}{item.end ? ` to ${formatManilaTime(item.end)}` : " · still open"}</dd>
              </div>
            )) : <div className="flex justify-between gap-2"><dt className="text-ink">Break</dt><dd>None recorded</dd></div>}
            <div className="flex justify-between gap-2"><dt className="text-ink">Break time</dt><dd>{formatDuration(shift.breakMinutes) ?? "Not determined"}</dd></div>
            <div className="shift-worked flex justify-between gap-2"><dt className="text-ink">Worked</dt><dd>{formatDuration(shift.workedMinutes) ?? "Not determined"}</dd></div>
          </dl>
          {shift.overnight ? <p className="mt-2 text-xs text-ink">This shift crosses midnight.</p> : null}
          {shift.confirmedAt ? <p className="mt-2 text-xs text-ink">Confirmed {formatManila(shift.confirmedAt)}</p> : null}
          {canConfirm && shift.status === "awaiting" && onConfirm ? (
            <Button type="button" className="mt-3 w-full" onClick={() => onConfirm({ id: shift.id, recordVersion: shift.recordVersion })}>
              Confirm this shift
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
