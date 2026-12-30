"use client";

import Link from "next/link";
import { useState } from "react";
import { ClipboardCheck, Clock3, LogOut, PackagePlus, Warehouse } from "lucide-react";
import { enrollOperationalPhone, operationalEnrollmentState } from "@/adapters/android-admin-store";
import { AttendanceShiftList } from "@/components/attendance-shift-list";
import { usePreview } from "@/components/preview-provider";
import { ShopActions } from "@/components/shop-actions";
import { AppFrame } from "@/components/shell";
import { Button, Field, PageIntro, StatusBlock, controlClass } from "@/components/ui";
import { manilaDayPart, adminGreeting } from "@/domain/android-admin-ui";
import { currentShiftMinutes, formatManila, shiftState } from "@/domain/catalog";
import { formatDuration, formatManilaTime, groupAttendanceShifts } from "@/domain/attendance";
import { ShopOpening } from "@/components/shop-opening";
import { useEffect } from "react";

function manilaDateLabel() {
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date());
}

function shiftTone(state: "off" | "on" | "break", pending: boolean, completed: boolean) {
  if (pending) return "bg-honey/40 text-espresso";
  if (state === "break") return "bg-honey text-espresso";
  if (state === "on") return "bg-sage text-cream";
  if (completed) return "bg-paper text-espresso ring-1 ring-line";
  return "bg-espresso text-cream";
}

function shiftLabel(state: "off" | "on" | "break", pending: boolean, completed: boolean, awaiting: boolean, confirmed: boolean) {
  if (pending) return "Waiting to sync";
  if (state === "break") return "On break";
  if (state === "on") return "Working";
  if (confirmed) return "Confirmed";
  if (awaiting) return "Awaiting confirmation";
  return completed ? "Completed" : "Not clocked in";
}

export function StaffAndroidHome() {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const shift = shiftState(preview.attendance.events);
  const pendingAttendance = (preview.pendingEvents ?? []).some((event) => event.eventType.startsWith("attendance_"));
  const pending = preview.pendingEvents?.length ?? 0;
  const offline = /this phone is offline/i.test(`${preview.syncBanner ?? ""} ${preview.notice ?? ""}`);
  // The shift card already announces a single pending attendance action.
  const showSyncBanner = offline || pending > 1 || (pending === 1 && !pendingAttendance);
  const grouped = groupAttendanceShifts(preview.attendance.events, preview.attendance.shifts);
  const latest = grouped[0];
  const open = grouped.find((item) => !item.clockOut);
  const current = open ?? latest;
  const clockIn = current?.clockIn ?? null;
  const elapsed = shift === "off" ? current?.workedMinutes ?? null : currentShiftMinutes(preview.attendance.events, now);
  const runClock = (work: () => unknown) => {
    setBusy(true);
    setError("");
    void Promise.resolve(work()).then((result) => {
      if (result && typeof result === "object" && "ok" in result && result.ok === false && "error" in result) {
        setError(String(result.error));
      }
    }).finally(() => setBusy(false));
  };
  useEffect(() => {
    if (shift === "off") return;
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [shift]);
  if (preview.sessionStatus === "loading") {
    return (
      <AppFrame>
        <ShopOpening message="Opening your shift…" />
      </AppFrame>
    );
  }
  if (preview.sessionStatus !== "ready") {
    return (
      <div className="sylvia-android-frame">
        <main className="sylvia-android-shell mx-auto grid min-h-screen w-full max-w-md content-center gap-4 px-4 pt-3 pr-[var(--sylvia-safe-right)] pb-[var(--sylvia-safe-bottom)] pl-[var(--sylvia-safe-left)]">
          <PageIntro eyebrow="Sylvia's Eatery" title="Sign in required" text={preview.notice ?? "Sign in with your employee account."} />
          <Link href="/login" className="inline-flex min-h-11 items-center justify-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Sign in</Link>
        </main>
      </div>
    );
  }
  const completed = Boolean(current?.clockOut);
  const label = shiftLabel(shift, pendingAttendance, completed, current?.status === "awaiting", current?.status === "confirmed");
  const dayPart = manilaDayPart();
  return (
    <AppFrame>
      <header data-period={dayPart} className="shop-welcome mb-3">
        <p className="text-sm text-ink">{manilaDateLabel()}</p>
        <h1 className="mt-1 font-display text-[1.7rem] leading-tight font-semibold tracking-tight text-espresso">{adminGreeting(preview.displayName || "", dayPart)}</h1>
      </header>
      {showSyncBanner ? (
        <p role="status" className="mb-3 rounded-2xl bg-blush px-3 py-2 text-sm text-espresso">
          {offline ? "This phone is offline. " : ""}
          {pending > 0 ? `${pending} ${pending === 1 ? "change is" : "changes are"} waiting to sync.` : ""}
        </p>
      ) : null}
      <section data-state={pendingAttendance ? "pending" : completed ? current?.status : shift} className={`shop-shift mb-4 rounded-[24px] p-3.5 ${shiftTone(shift, pendingAttendance, completed)}`}>
        <p className="text-xs font-semibold tracking-wide uppercase opacity-80">{completed ? "Last shift" : "Current shift"}</p>
        <p role="status" className="mt-1 font-display text-[2rem] leading-none">{label}</p>
        <p className="mt-3 text-sm">
          {clockIn && current?.clockOut
            ? `${formatManila(clockIn)} to ${current.overnight ? formatManila(current.clockOut) : formatManilaTime(current.clockOut)}`
            : clockIn ? `Started ${formatManila(clockIn)}` : "Clock in when your shift starts."}
        </p>
        {elapsed !== null && (shift !== "off" || completed) ? (
          <p className="mt-1 text-sm">{shift === "break" ? "Enjoy your break! Work time is paused." : `Worked ${formatDuration(elapsed) ?? `${elapsed} min`}`}</p>
        ) : null}
        {current?.breakMinutes !== null && current?.breakMinutes !== undefined && current.breaks.length > 0 ? (
          <p className="mt-1 text-sm">Break {formatDuration(current.breakMinutes) ?? "recorded"}</p>
        ) : null}
        <div className="mt-3 grid gap-2">
          {shift === "off" ? (
            <Button type="button" className="min-h-14 w-full bg-cream text-base text-espresso" disabled={busy} onClick={() => runClock(() => preview.store.clock("in"))}>Clock in</Button>
          ) : (
            <>
              <Button type="button" className="min-h-14 w-full text-base" tone="quiet" disabled={busy} onClick={() => runClock(() => preview.store.toggleBreak())}>{shift === "break" ? "End break" : "Start break"}</Button>
              <Button type="button" className="min-h-14 w-full bg-cream text-base text-espresso" disabled={busy || shift !== "on"} onClick={() => runClock(() => preview.store.clock("out"))}>Clock out</Button>
            </>
          )}
        </div>
        {error ? <p className="mt-2 text-sm">{error}</p> : null}
      </section>
      <h2 className="shop-rays font-display mb-2">Quick actions</h2>
      <ShopActions staff />
    </AppFrame>
  );
}

export function StaffAndroidAttendance({ history = false }: { history?: boolean }) {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shift = shiftState(preview.attendance.events);
  const runClock = (work: () => unknown) => {
    setBusy(true);
    setError("");
    void Promise.resolve(work()).then((result) => {
      if (result && typeof result === "object" && "ok" in result && result.ok === false && "error" in result) {
        setError(String(result.error));
      }
    }).finally(() => setBusy(false));
  };
  return (
    <AppFrame>
      <header className="mb-4">
        <h1 className="font-display text-3xl font-semibold tracking-tight">{history ? "Your shifts" : "Attendance"}</h1>
        <p className="mt-1 text-sm text-ink">Your own clock events. Times are shown in Manila.</p>
      </header>
      {history ? null : (
      <section className="mb-4 rounded-[22px] bg-paper p-4 ring-1 ring-line">
        <div className="grid gap-2">
          {shift === "off" ? <Button type="button" className="min-h-12 w-full" disabled={busy} onClick={() => runClock(() => preview.store.clock("in"))}>Clock in</Button> : null}
          {shift !== "off" ? <Button type="button" className="min-h-12 w-full" tone="quiet" disabled={busy} onClick={() => runClock(() => preview.store.toggleBreak())}>{shift === "break" ? "End break" : "Start break"}</Button> : null}
          {shift === "on" ? <Button type="button" className="min-h-12 w-full" tone="sage" disabled={busy} onClick={() => runClock(() => preview.store.clock("out"))}>Clock out</Button> : null}
        </div>
        {error ? <p className="mt-2 text-sm text-terracotta">{error}</p> : null}
      </section>
      )}
      {preview.attendance.events.length === 0 ? <StatusBlock title="No attendance yet" text="Clock in when your shift starts." /> : (
        <AttendanceShiftList events={preview.attendance.events} shifts={preview.attendance.shifts} names={Object.fromEntries((preview.attendance.shifts ?? []).map((shift) => [shift.employeeId, preview.displayName || "You"]))} />
      )}
      {history && preview.attendance.events.length > 0 ? (
        <details className="mt-4 rounded-2xl bg-paper px-3 py-3 text-sm ring-1 ring-line">
          <summary className="min-h-11 cursor-pointer font-semibold">Original clock events</summary>
          <ul className="mt-2 grid gap-2">
            {preview.attendance.events.map((event) => (
              <li key={event.id}>{event.kind === "in" ? "Clock in" : event.kind === "out" ? "Clock out" : event.kind === "break-start" ? "Start break" : "End break"} · {formatManila(event.at)}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </AppFrame>
  );
}

export function StaffAndroidMore() {
  const preview = usePreview();
  const rows = [
    ["/stock/receive", "Receive stock", PackagePlus],
    ["/stock/remove", "Damage or spoilage", Warehouse],
    ["/stocktakes", "Count stock", ClipboardCheck],
    ["/attendance/history", "Attendance history", Clock3],
  ] as const;
  return (
    <AppFrame>
      <header className="mb-4">
        <h1 className="font-display text-3xl font-semibold tracking-tight">More</h1>
      </header>
      <div className="grid gap-2">
        {rows.map(([href, label, Icon]) => (
          <Link key={href} href={href} className="sylvia-more-row font-semibold">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-blush text-terracotta"><Icon aria-hidden="true" size={18} /></span>
            <span className="flex-1">{label}</span>
          </Link>
        ))}
      </div>
      <div className="mt-6 rounded-[20px] bg-paper p-4 ring-1 ring-line">
        <p className="text-xs font-semibold tracking-wide text-ink uppercase">Account</p>
        <p className="mt-2 font-semibold">{preview.displayName || "Employee"}</p>
        <p className="mt-1 text-sm text-ink">{preview.syncBanner}</p>
        <Button type="button" className="mt-3 w-full" tone="quiet" onClick={() => preview.store.signOut()}>
          <LogOut aria-hidden="true" className="mr-2 inline h-4 w-4" />
          Sign out
        </Button>
      </div>
    </AppFrame>
  );
}

export function StaffAndroidEnroll() {
  const preview = usePreview();
  const [label, setLabel] = useState("Employee phone");
  const [status, setStatus] = useState<"needed" | "pending" | "ready" | "blocked" | "loading">("loading");
  const [error, setError] = useState("");
  useEffect(() => {
    void operationalEnrollmentState().then(setStatus).catch(() => setStatus("blocked"));
  }, [preview.sessionStatus, preview.notice]);
  if (preview.sessionStatus !== "ready") {
    return (
      <div className="sylvia-android-frame">
        <main className="sylvia-android-shell mx-auto grid min-h-screen w-full max-w-md content-start gap-4 px-4 pt-3">
          <h1 className="font-display text-3xl">Sign in first</h1>
          <Link href="/login" className="inline-flex min-h-11 items-center justify-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Sign in</Link>
        </main>
      </div>
    );
  }
  return (
    <AppFrame>
      <PageIntro eyebrow="This phone" title="Enroll this phone" text="This phone cannot approve itself. After enrollment, an administrator must approve it from Devices." />
      {status === "ready" ? <StatusBlock title="This phone is approved" text="Your employee records can be downloaded." action={<Link href="/dashboard" className="font-semibold text-terracotta">Open home</Link>} /> : null}
      {status === "pending" ? <StatusBlock title="Waiting for administrator approval" text="An administrator must approve this phone. This phone cannot approve itself." /> : null}
      {status === "blocked" ? <StatusBlock title="This phone cannot use the shop records" text={preview.notice ?? "Pending local work is kept."} /> : null}
      {status === "needed" || status === "loading" ? (
        <form className="grid max-w-xl gap-3" onSubmit={(event) => {
          event.preventDefault();
          setError("");
          void enrollOperationalPhone(label).then((result) => {
            if (!result.ok) { setError(result.error); return; }
            setStatus("pending");
            preview.store.syncNow?.();
          });
        }}>
          <Field label="Phone name"><input className={controlClass} value={label} onChange={(event) => setLabel(event.target.value)} /></Field>
          {error ? <p className="text-sm text-terracotta">{error}</p> : null}
          <Button type="submit">Enroll this phone</Button>
        </form>
      ) : null}
      {status === "pending" ? <Button type="button" className="mt-3" onClick={() => { void operationalEnrollmentState().then(setStatus); preview.store.syncNow?.(); }}>Check approval</Button> : null}
    </AppFrame>
  );
}
