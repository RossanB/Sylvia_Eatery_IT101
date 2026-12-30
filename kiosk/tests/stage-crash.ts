import fs from "node:fs";
import path from "node:path";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { stageImport } from "../ledger.js";

const dir = process.argv[2];
const fault = process.argv[3] ?? "after-commit";
if (!dir || !process.argv[1]?.endsWith("stage-crash.js")) {
  // Loaded by a test runner. The crash test spawns this file directly.
} else {
  process.env.SYLVIA_KIOSK_RUNTIME = "test";
  process.env.SYLVIA_STAGE_FAULT = fault;
  process.env.SYLVIA_STAGE_EXIT = "1";
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: path.join(process.cwd(), "kiosk", "migrations") });
  const verifier = hashPassword("correct-horse");
  const id = "35000000-0000-4000-8000-000000000099";
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, 'stager', 'stager', 'admin', ?, 1)")
    .run(id, "45000000-0000-4000-8000-000000000099");
  storeCredential(kiosk.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "stager", display_name: "stager", role: "admin" as const, employee_id: "45000000-0000-4000-8000-000000000099", credential_epoch: 1,
  };
  fs.writeFileSync(path.join(dir, "started"), "1");
  stageImport(kiosk.db, session, {
    operationId: "stage-crash",
    importType: "catalog",
    sourceName: "Shelf",
    fileName: "crash.csv",
    delimiter: ",",
    text: "name,code\nCrash snack,00123\n",
    mapping: { name: "name", code: "code" },
    sourceDir: dir,
  });
}
