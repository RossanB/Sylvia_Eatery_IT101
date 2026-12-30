"use client";

import { useEffect, useState } from "react";
import { usePreview } from "@/components/preview-provider";
import { AdminOnly, AppFrame } from "@/components/shell";
import { Badge, Button, ConfirmDialog, Field, PageIntro, Panel, StatusBlock, controlClass } from "@/components/ui";
import type { DeviceRecord, DeviceRegistrationRecord } from "@/domain/types";

type ConfirmState =
  | { kind: "approve"; request: DeviceRegistrationRecord; deviceClass: string; profileId: string; personName: string }
  | { kind: "cancel"; request: DeviceRegistrationRecord }
  | { kind: "refuse"; request: DeviceRegistrationRecord }
  | { kind: "disable"; device: DeviceRecord }
  | { kind: "revoke"; device: DeviceRecord }
  | { kind: "replace"; device: DeviceRecord; label: string }
  | null;

function classLabel(value: string | null) {
  if (value === "admin_android") return "Administrator phone";
  if (value === "staff_android") return "Staff phone";
  if (value === "windows_kiosk") return "Windows kiosk";
  if (value === "unclassified") return "Unclassified phone";
  return value || "Unknown class";
}

function statusLabel(device: DeviceRecord) {
  if (device.revoked) return "Revoked";
  if (device.activationState === "disabled") return "Disabled";
  if (device.activationState === "pending") return "Pending";
  if (device.activationState === "active") return "Active";
  return device.activationState;
}

function statusTone(device: DeviceRecord): "sage" | "honey" | "terracotta" | "line" {
  if (device.revoked || device.activationState === "disabled") return "terracotta";
  if (device.activationState === "pending") return "honey";
  if (device.activationState === "active") return "sage";
  return "line";
}

function formatWhen(value: string | null) {
  if (!value) return "Time not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Time not recorded";
  return new Intl.DateTimeFormat("en-PH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" }).format(date);
}

export function Devices() {
  const { mode, people, store, sessionStatus } = usePreview();
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [requests, setRequests] = useState<DeviceRegistrationRecord[]>([]);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [label, setLabel] = useState("");
  const [profileId, setProfileId] = useState("");
  const [deviceClass, setDeviceClass] = useState("staff_android");
  const [approveClass, setApproveClass] = useState<Record<string, string>>({});
  const [approveProfile, setApproveProfile] = useState<Record<string, string>>({});
  const [replaceLabel, setReplaceLabel] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const hosted = mode === "local" || mode === "production";
  const canManage = Boolean(store.listDevices && store.listDeviceRegistrations);

  async function reload() {
    if (!store.listDevices || !store.listDeviceRegistrations) return;
    const [deviceResult, requestResult] = await Promise.all([store.listDevices(), store.listDeviceRegistrations()]);
    if (!deviceResult.ok) {
      setLoadError(deviceResult.error);
      return;
    }
    if (!requestResult.ok) {
      setLoadError(requestResult.error);
      return;
    }
    setLoadError("");
    setDevices(deviceResult.devices);
    setRequests(requestResult.requests);
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!store.listDevices || !store.listDeviceRegistrations) return;
      if (mode !== "preview" && sessionStatus !== "ready") return;
      const [deviceResult, requestResult] = await Promise.all([store.listDevices(), store.listDeviceRegistrations()]);
      if (cancelled) return;
      if (!deviceResult.ok) {
        setLoadError(deviceResult.error);
        return;
      }
      if (!requestResult.ok) {
        setLoadError(requestResult.error);
        return;
      }
      setLoadError("");
      setDevices(deviceResult.devices);
      setRequests(requestResult.requests);
    })();
    return () => {
      cancelled = true;
    };
  }, [store, sessionStatus, mode]);

  const pending = requests.filter((request) => request.status === "pending");
  const closed = requests.filter((request) => request.status !== "pending");
  const activePeople = people.filter((person) => !person.disabled);

  async function runConfirm() {
    if (!confirm) return;
    if (confirm.kind === "approve") {
      const result = await store.approveDeviceRegistration?.(confirm.request.id, confirm.deviceClass, confirm.profileId);
      setMessage(result?.ok ? `${confirm.request.label} is approved.${confirm.deviceClass === "admin_android" ? " This administrator phone can record shop stock after it reconnects." : " This staff phone can record authorized employee work after it reconnects."}` : result && "error" in result ? result.error : "The phone was not approved.");
    }
    if (confirm.kind === "cancel") {
      const result = await store.cancelDeviceRegistration?.(confirm.request.id);
      setMessage(result?.ok ? `${confirm.request.label} was cancelled. That pairing code cannot be used again.` : result && "error" in result ? result.error : "The registration was not cancelled.");
    }
    if (confirm.kind === "refuse") {
      const result = await store.refuseDeviceRegistration?.(confirm.request.id);
      setMessage(result?.ok ? `${confirm.request.label} was refused. That pairing code cannot be used again.` : result && "error" in result ? result.error : "The registration was not refused.");
    }
    if (confirm.kind === "disable") {
      const result = await store.disableDevice?.(confirm.device.id);
      setMessage(result?.ok ? `${confirm.device.label} is disabled. It cannot load shop records.` : result && "error" in result ? result.error : "The device was not disabled.");
    }
    if (confirm.kind === "revoke") {
      const result = await store.revokeDevice?.(confirm.device.id);
      setMessage(result?.ok ? `${confirm.device.label} is revoked. A disconnected phone learns this only after it next reaches the server.` : result && "error" in result ? result.error : "The device was not revoked.");
    }
    if (confirm.kind === "replace") {
      const result = await store.replaceDevice?.(confirm.device.id, confirm.label);
      if (result?.ok) {
        setPairingCode(result.pairingCode);
        setMessage(`${confirm.device.label} is revoked. Give the pairing code to the replacement phone.`);
      } else if (result && "revokedDeviceId" in result && result.revokedDeviceId) {
        setMessage(`${confirm.device.label} was revoked, but the replacement registration was not created. Create a new registration for that person.`);
      } else {
        setMessage(result && "error" in result ? result.error : "The device was not replaced.");
      }
    }
    setConfirm(null);
    await reload();
  }

  if (!canManage) {
    return (
      <AppFrame>
        <AdminOnly>
          <PageIntro eyebrow="System" title="Devices" text="Device approval stays online. This computer does not manage phone registration." />
          <StatusBlock title="Use the hosted administrator app" text="Open Devices from the home computer or the owner's phone while signed in as an administrator. The shop process does not need to be running." />
        </AdminOnly>
      </AppFrame>
    );
  }

  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro
          eyebrow="System"
          title="Devices"
          text={mode === "preview"
            ? "Labeled sample devices are shown so the screen can be reviewed. Nothing here is saved."
            : mode === "android-admin"
              ? "Approve or revoke phones while this phone is online. A disconnected phone keeps working until it next reaches the server."
              : "Approve, cancel, refuse, disable, replace, or revoke phones online. An approved administrator phone can record shop stock. An approved staff phone can record authorized employee work. A disconnected phone is not revoked until it next reaches the server."}
        />
        {mode === "preview" ? <p className="mb-3 text-sm">Labeled sample devices. These rows are not shop phones.</p> : null}
        {hosted ? <p className="mb-3 text-sm">This page uses the online administrator records. The shop kiosk process does not need to be running.</p> : null}
        {hosted || mode === "android-admin" ? <p className="mb-3 text-sm">Device changes need a connection.</p> : null}
        {loadError ? <p className="mb-3 text-sm text-terracotta">{loadError}</p> : null}
        {message ? <p className="mb-3 text-sm">{message}</p> : null}
        {pairingCode ? (
          <Panel className="mb-3">
            <h2 className="font-display text-2xl">Pairing code</h2>
            <p className="mt-2 text-sm">Show this code once to the phone that should claim the registration. The unused code lasts 15 minutes. The code is not stored in the device list.</p>
            <p className="mt-3 font-display text-3xl tracking-wide">{pairingCode}</p>
            <Button type="button" tone="quiet" className="mt-3" onClick={() => setPairingCode("")}>Hide pairing code</Button>
          </Panel>
        ) : null}

        <Panel className="mb-3 grid gap-3">
          <h2 className="font-display text-2xl">Create a registration</h2>
          <p className="text-sm text-ink">Name the person and the phone class. The server checks that the class matches the account role. An unused pairing code lasts 15 minutes from creation. Approval lasts 24 hours from creation, including after the phone claims it.</p>
          <Field label="Device name">
            <input className={controlClass} value={label} onChange={(event) => setLabel(event.target.value)} />
          </Field>
          <Field label="Person">
            <select className={controlClass} value={profileId} onChange={(event) => setProfileId(event.target.value)}>
              <option value="">Choose a person</option>
              {activePeople.map((person) => (
                <option key={person.profileId} value={person.profileId}>{person.displayName}{person.role ? ` · ${person.role}` : ""}</option>
              ))}
            </select>
          </Field>
          <Field label="Phone class">
            <select className={controlClass} value={deviceClass} onChange={(event) => setDeviceClass(event.target.value)}>
              <option value="staff_android">Staff phone</option>
              <option value="admin_android">Administrator phone</option>
            </select>
          </Field>
          <Button
            type="button"
            onClick={() => {
              void store.createDeviceRegistration?.(profileId, deviceClass, label).then((result) => {
                if (result?.ok) {
                  setPairingCode(result.pairingCode);
                  setMessage("Registration created. The phone still needs to claim the pairing code within 15 minutes.");
                  setLabel("");
                  void reload();
                } else {
                  setMessage(result && "error" in result ? result.error : "The registration was not created.");
                }
              });
            }}
          >
            Create registration
          </Button>
        </Panel>

        <Panel className="mb-10 grid gap-3">
          <h2 className="font-display text-2xl">Waiting for approval</h2>
          {pending.length === 0 ? <p className="text-sm">No phone is waiting for approval.</p> : null}
          {pending.map((request) => {
            const chosenClass = approveClass[request.id] ?? request.requestedClass ?? "staff_android";
            const chosenProfile = approveProfile[request.id] ?? request.intendedProfileId ?? "";
            const personName = people.find((person) => person.profileId === chosenProfile)?.displayName ?? request.intendedDisplayName ?? "the chosen person";
            return (
              <div key={request.id} className="grid gap-2 border-t border-line pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold">{request.label}</p>
                  <Badge tone="honey">Pending</Badge>
                  <Badge tone="line">{request.requestOrigin}</Badge>
                </div>
                <p className="text-sm">{request.claimed ? "The phone has claimed this registration." : "The phone has not claimed this registration yet."}</p>
                <p className="text-sm">{request.intendedDisplayName ? `Intended person: ${request.intendedDisplayName}` : "No person is bound yet. Choose the account this phone belongs to."}</p>
                <p className="text-sm">{request.claimed ? `Approval expires ${formatWhen(request.approvalExpiresAt)}.` : `Pairing code expires ${formatWhen(request.pairingExpiresAt)}.`}</p>
                <Field label="Phone class">
                  <select
                    className={controlClass}
                    value={chosenClass}
                    disabled={Boolean(request.requestedClass)}
                    onChange={(event) => setApproveClass((current) => ({ ...current, [request.id]: event.target.value }))}
                  >
                    <option value="staff_android">Staff phone</option>
                    <option value="admin_android">Administrator phone</option>
                  </select>
                </Field>
                <Field label="Person">
                  <select
                    className={controlClass}
                    value={chosenProfile}
                    disabled={Boolean(request.intendedProfileId)}
                    onChange={(event) => setApproveProfile((current) => ({ ...current, [request.id]: event.target.value }))}
                  >
                    <option value="">Choose a person</option>
                    {activePeople.map((person) => (
                      <option key={person.profileId} value={person.profileId}>{person.displayName}{person.role ? ` · ${person.role}` : ""}</option>
                    ))}
                  </select>
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    disabled={!request.claimed || !chosenProfile}
                    onClick={() => setConfirm({ kind: "approve", request, deviceClass: chosenClass, profileId: chosenProfile, personName })}
                  >
                    Approve phone
                  </Button>
                  <Button type="button" tone="quiet" onClick={() => setConfirm({ kind: "cancel", request })}>Cancel registration</Button>
                  <Button type="button" tone="quiet" onClick={() => setConfirm({ kind: "refuse", request })}>Refuse registration</Button>
                </div>
              </div>
            );
          })}
        </Panel>

        {closed.length > 0 ? (
          <Panel className="mb-3 grid gap-3">
            <h2 className="font-display text-2xl">Closed registrations</h2>
            <p className="text-sm">Cancelled, refused, expired, and approved requests stay in this history. They cannot be reused.</p>
            {closed.map((request) => (
              <div key={request.id} className="grid gap-1 border-t border-line pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold">{request.label}</p>
                  <Badge tone={request.status === "approved" ? "sage" : "line"}>{request.status}</Badge>
                </div>
                <p className="text-sm">{request.intendedDisplayName ? `Intended person: ${request.intendedDisplayName}` : "No person was bound."}</p>
              </div>
            ))}
          </Panel>
        ) : null}

        <Panel className="grid gap-3 pb-4">
          <h2 className="font-display text-2xl">Device list</h2>
          {devices.length === 0 ? <p className="text-sm">No devices are listed.</p> : null}
          {devices.map((device) => {
            const android = device.deviceClass === "admin_android" || device.deviceClass === "staff_android";
            return (
              <div key={device.id} className="grid gap-2 border-t border-line pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold">{device.label}</p>
                  <Badge tone={statusTone(device)}>{statusLabel(device)}</Badge>
                  <Badge tone="line">{classLabel(device.deviceClass)}</Badge>
                </div>
                <p className="text-sm">{device.boundDisplayName ? `Bound to ${device.boundDisplayName}` : "Not bound to a person"}</p>
                <p className="text-sm">{device.originEnabled ? (device.deviceClass === "admin_android" ? "This administrator phone can record shop stock." : device.deviceClass === "windows_kiosk" ? "This Windows kiosk can originate shop events." : device.deviceClass === "staff_android" ? "This staff phone can record authorized employee work." : "This device can originate shop events.") : "Origin stays off for this device."}</p>
                {android && !device.revoked && device.activationState === "active" ? (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" tone="quiet" onClick={() => setConfirm({ kind: "disable", device })}>Disable</Button>
                    <Button type="button" tone="quiet" onClick={() => setConfirm({ kind: "revoke", device })}>Revoke</Button>
                  </div>
                ) : null}
                {android && !device.revoked ? (
                  <div className="grid gap-2">
                    <Field label="Replacement name">
                      <input
                        className={controlClass}
                        value={replaceLabel[device.id] ?? ""}
                        onChange={(event) => setReplaceLabel((current) => ({ ...current, [device.id]: event.target.value }))}
                      />
                    </Field>
                    <Button
                      type="button"
                      tone="quiet"
                      disabled={(replaceLabel[device.id] ?? "").trim() === ""}
                      onClick={() => setConfirm({ kind: "replace", device, label: (replaceLabel[device.id] ?? "").trim() })}
                    >
                      Replace phone
                    </Button>
                  </div>
                ) : null}
                {device.deviceClass === "windows_kiosk" ? (
                  <p className="text-sm">The Windows kiosk stays on its accepted origin path. This screen does not disable or replace it.</p>
                ) : null}
              </div>
            );
          })}
        </Panel>

        <ConfirmDialog
          open={confirm !== null}
          title={
            confirm?.kind === "approve" ? "Approve this phone?"
              : confirm?.kind === "cancel" ? "Cancel this registration?"
                : confirm?.kind === "refuse" ? "Refuse this registration?"
                  : confirm?.kind === "disable" ? "Disable this phone?"
                    : confirm?.kind === "replace" ? "Replace this phone?"
                      : "Revoke this device?"
          }
          text={confirm?.kind === "approve"
            ? `Approve ${confirm.request.label} for ${confirm.personName} as a ${classLabel(confirm.deviceClass).toLowerCase()}.${confirm.deviceClass === "admin_android" ? " This administrator phone can record shop stock." : " This staff phone can record authorized employee work."}`
            : confirm?.kind === "cancel"
              ? `${confirm.request.label} will be cancelled. The pairing code will stop working. You can create a new registration afterwards.`
              : confirm?.kind === "refuse"
                ? `${confirm.request.label} will be refused. The pairing code will stop working. You can create a new registration afterwards.`
                : confirm?.kind === "disable"
                  ? `${confirm.device.label} will stop loading shop records. This screen cannot turn it back on.`
                  : confirm?.kind === "replace"
                    ? `${confirm.device.label} will be revoked and a new pending registration named ${confirm.label} will be created. Other phones for the same person stay as they are.`
                    : confirm?.kind === "revoke"
                      ? `${confirm.device.label} will be revoked. A disconnected phone keeps working until it next reaches the server.`
                      : ""}
          confirmLabel={
            confirm?.kind === "approve" ? "Approve phone"
              : confirm?.kind === "cancel" ? "Cancel registration"
                : confirm?.kind === "refuse" ? "Refuse registration"
                  : confirm?.kind === "disable" ? "Disable phone"
                    : confirm?.kind === "replace" ? "Replace phone"
                      : "Revoke device"
          }
          onConfirm={() => { void runConfirm(); }}
          onCancel={() => setConfirm(null)}
        />
      </AdminOnly>
    </AppFrame>
  );
}
