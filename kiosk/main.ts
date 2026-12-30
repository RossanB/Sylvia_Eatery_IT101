import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudFromCredential } from "./cloud.js";
import { openKiosk, type KioskRuntime } from "./db.js";
import { createKioskServer, setSyncRunner } from "./http.js";
import { startSyncSchedule } from "./sync.js";

const runtime = (process.env.SYLVIA_KIOSK_RUNTIME ?? "development") as KioskRuntime;
const dataDir = process.env.SYLVIA_DATA_DIR ?? (runtime === "production" ? "C:\\SylviaEateryData\\prod" : path.join(process.cwd(), "kiosk-data"));
const port = Number(process.env.SYLVIA_KIOSK_PORT ?? 3000);
const credentialPath = process.env.SYLVIA_DEVICE_CREDENTIAL
  ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "SylviaEatery", "device-credential.json");
const ready: { handle: ReturnType<typeof openKiosk> | null } = { handle: null };
const server = createKioskServer(ready, port, path.join(process.cwd(), "out"));
let schedule: ReturnType<typeof startSyncSchedule> | null = null;
let stopping = false;
let accepting = true;

server.listen(port, "127.0.0.1", () => {
  try {
    ready.handle = openKiosk({ dataDir, runtime, migrationsDir: path.join(process.cwd(), "kiosk", "migrations") });
    const cloud = fs.existsSync(credentialPath) ? cloudFromCredential(credentialPath) : null;
    if (cloud) schedule = startSyncSchedule(ready.handle.db, cloud);
    const database = ready.handle.db;
    setSyncRunner(async () => {
      if (!accepting || !schedule) {
        if (!schedule) database.prepare("update device_state set sync_phase = 'unconfigured', sync_error = ? where id = 1").run("This kiosk has no device credential.");
        return;
      }
      await schedule.run(true);
    }, Boolean(schedule), cloud);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The kiosk could not start.");
  }
});

function shutdown(): void {
  if (stopping) return;
  stopping = true;
  accepting = false;
  schedule?.stop();
  const finish = () => {
    server.close(() => {
      ready.handle?.close();
      process.exit(0);
    });
  };
  void (schedule?.drain() ?? Promise.resolve()).finally(finish);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
