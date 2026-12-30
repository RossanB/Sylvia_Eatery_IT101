import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const roots = [path.join(process.cwd(), "src"), path.join(process.cwd(), "out")].filter((dir) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
});

const patterns = [
  /from\s+["']better-sqlite3["']/,
  /require\(\s*["']better-sqlite3["']\s*\)/,
  /from\s+["']node:fs["']/,
  /from\s+["']node:path["']/,
  /from\s+["']fs["']/,
  /from\s+["']drizzle-orm["']/,
  /better-sqlite3/,
  /provision-auth/,
  /SERVICE_ROLE_KEY/,
  /sb_secret_/,
];

const hits = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules") continue;
      walk(full);
      continue;
    }
    if (!/\.(ts|tsx|js|mjs|html|css)$/.test(entry)) continue;
    const text = readFileSync(full, "utf8");
    if (full.includes(`${path.sep}scripts${path.sep}`)) continue;
    for (const pattern of patterns) {
      if (pattern.test(text) && !full.endsWith("scan-server-imports.mjs")) {
        hits.push(`${path.relative(process.cwd(), full)} matched ${pattern}`);
      }
    }
  }
}

for (const root of roots) walk(root);

const srcHits = hits.filter((hit) => hit.startsWith("src"));
const outHits = hits.filter((hit) => hit.startsWith("out") && /better-sqlite3|node:fs|drizzle-orm/.test(hit));

if (srcHits.length || outHits.length) {
  console.error([...srcHits, ...outHits].join("\n"));
  process.exit(1);
}
console.log("No server-only imports in src/ or the public bundle.");
