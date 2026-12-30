import fs from "node:fs";
import path from "node:path";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { postReceipt, saveDraft } from "../ledger.js";

const dir = process.argv[2];
if (!dir || !process.argv[1]?.endsWith("hold-after-commit.js")) {
  // Loaded by a test runner. The durability test spawns this file directly.
} else {
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: path.join(process.cwd(), "kiosk", "migrations") });
  const verifier = hashPassword("correct-horse");
  const id = "34000000-0000-4000-8000-000000000099";
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, 'holder', 'holder', 'admin', ?, 1)")
    .run(id, "44000000-0000-4000-8000-000000000099");
  storeCredential(kiosk.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "holder", display_name: "holder", role: "admin" as const, employee_id: "44000000-0000-4000-8000-000000000099", credential_epoch: 1,
  };
  const productId = "64000000-0000-4000-8000-000000000099";
  saveDraft(kiosk.db, session, { operationId: "hold-draft", productId, name: "Held crackers", sourceLabel: "Held crackers" });
  postReceipt(kiosk.db, session, { operationId: "hold-receipt", productId, quantity: 3, note: "committed" });
  fs.writeFileSync(path.join(dir, "ready"), "1");
  setInterval(() => undefined, 1000);
}
