import { copyFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const root = path.join(process.cwd(), "out");
let copied = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    if (entry !== "__PAGE__.txt") continue;
    const segments = [];
    let cursor = dir;
    while (!path.basename(cursor).startsWith("__next")) {
      segments.unshift(path.basename(cursor));
      const parent = path.dirname(cursor);
      if (parent === cursor) return;
      cursor = parent;
    }
    segments.unshift(path.basename(cursor));
    cursor = path.dirname(cursor);
    const target = path.join(cursor, `${segments.join(".")}.__PAGE__.txt`);
    if (target === full) continue;
    copyFileSync(full, target);
    copied += 1;
  }
}

walk(root);
console.log(`Copied ${copied} static flight files to the names the browser requests.`);
