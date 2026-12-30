import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { secretFindings } from "./scan-secrets.mjs";

const root = path.join(process.cwd(), "out");
const markers = ["DRAFT-001", "Mr Milk Strawberry", "kiosk_catalog_draft", "SYLVIA_PRIVATE_CANARY_9f3a"];
const hits = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    const text = readFileSync(full);
    const asText = text.toString("utf8");
    for (const marker of markers) {
      if (asText.includes(marker)) hits.push(`${path.relative(root, full)} contains a private catalog marker`);
    }
    for (const finding of secretFindings(asText)) {
      hits.push(`${path.relative(root, full)} matched ${finding}`);
    }
  }
}

walk(root);
if (hits.length > 0) {
  console.error(hits.join("\n"));
  process.exit(1);
}
console.log("Public out/ directory has no private catalog markers or recognizable secrets.");
