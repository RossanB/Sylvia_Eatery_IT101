import fs from "node:fs";
import path from "node:path";
import { fileHash } from "./import-csv.js";

const jobFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.csv(?:\.partial)?$/i;
const ownerFileName = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.owner$/i;

export type OwnerManifest = {
  jobId: string;
  operationId: string;
  sourceHash: string;
};

export function importDir(dataDir: string): string {
  return path.join(dataDir, "import-sources");
}

export function sourceFile(dataDir: string, jobId: string): string {
  return path.join(importDir(dataDir), `${jobId}.csv`);
}

export function partialFile(dataDir: string, jobId: string): string {
  return path.join(importDir(dataDir), `${jobId}.csv.partial`);
}

export function ownerFile(dataDir: string, jobId: string): string {
  return path.join(importDir(dataDir), `${jobId}.owner`);
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value).replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function insideImportDir(dataDir: string, candidate: string): boolean {
  let root = comparablePath(importDir(dataDir));
  try {
    root = comparablePath(fs.realpathSync.native(importDir(dataDir)));
  } catch {
    // The import directory may not exist yet.
  }
  const resolved = comparablePath(candidate);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function regularOwnedPath(dataDir: string, candidate: string): boolean {
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const real = fs.realpathSync.native(candidate);
    return insideImportDir(dataDir, real);
  } catch {
    return false;
  }
}

function safeRemove(dataDir: string, candidate: string): void {
  if (!regularOwnedPath(dataDir, candidate)) return;
  fs.rmSync(candidate, { force: true });
}

export function writeOwner(dataDir: string, jobId: string, operationId: string, sourceHash: string): void {
  const dir = importDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = ownerFile(dataDir, jobId);
  const body = JSON.stringify({ jobId, operationId, sourceHash } satisfies OwnerManifest);
  const handle = fs.openSync(target, "w");
  try {
    fs.writeFileSync(handle, body, { encoding: "utf8" });
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

export function readOwner(dataDir: string, jobId: string): OwnerManifest | null {
  const target = ownerFile(dataDir, jobId);
  if (!regularOwnedPath(dataDir, target)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Partial<OwnerManifest>;
    if (parsed.jobId !== jobId || !parsed.operationId || !parsed.sourceHash) return null;
    return { jobId, operationId: parsed.operationId, sourceHash: parsed.sourceHash };
  } catch {
    return null;
  }
}

export function writePartial(dataDir: string, jobId: string, text: string): void {
  const dir = importDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = partialFile(dataDir, jobId);
  const handle = fs.openSync(target, "w");
  try {
    fs.writeFileSync(handle, text, { encoding: "utf8" });
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

export function finishRename(dataDir: string, jobId: string): void {
  const partial = partialFile(dataDir, jobId);
  const finalPath = sourceFile(dataDir, jobId);
  if (!fs.existsSync(partial)) return;
  if (!regularOwnedPath(dataDir, partial)) return;
  if (fs.existsSync(finalPath)) {
    if (!regularOwnedPath(dataDir, finalPath)) return;
    const partialHash = fileHash(fs.readFileSync(partial, "utf8"));
    const finalHash = fileHash(fs.readFileSync(finalPath, "utf8"));
    if (partialHash === finalHash) safeRemove(dataDir, partial);
    return;
  }
  fs.renameSync(partial, finalPath);
}

export function removeJobFiles(dataDir: string, jobId: string): void {
  safeRemove(dataDir, partialFile(dataDir, jobId));
  safeRemove(dataDir, sourceFile(dataDir, jobId));
  safeRemove(dataDir, ownerFile(dataDir, jobId));
}

export function readJobFile(dataDir: string, jobId: string): string | null {
  const finalPath = sourceFile(dataDir, jobId);
  try {
    if (fs.existsSync(finalPath)) {
      if (!regularOwnedPath(dataDir, finalPath)) return null;
      return fs.readFileSync(finalPath, "utf8");
    }
  } catch {
    return null;
  }
  const partial = partialFile(dataDir, jobId);
  try {
    if (fs.existsSync(partial) && regularOwnedPath(dataDir, partial)) return fs.readFileSync(partial, "utf8");
  } catch {
    return null;
  }
  return null;
}

export function reconcileImportFiles(db: KioskSqlite, dataDir: string): void {
  const dir = importDir(dataDir);
  if (!fs.existsSync(dir)) return;
  const jobs = db.prepare("select id, file_hash, status, source_state from import_jobs").all() as Array<{ id: string; file_hash: string; status: string; source_state: string }>;
  const byId = new Map(jobs.map((job) => [job.id, job]));
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (!insideImportDir(dataDir, fs.realpathSync.native(full))) continue;
    if (ownerFileName.test(name)) continue;
    if (!jobFile.test(name)) continue;
    const jobId = name.replace(/\.csv(?:\.partial)?$/, "");
    const job = byId.get(jobId);
    if (!job) {
      const owner = readOwner(dataDir, jobId);
      if (owner && name.endsWith(".csv.partial")) safeRemove(dataDir, full);
      continue;
    }
    if (job.status === "cancelled") {
      safeRemove(dataDir, full);
      safeRemove(dataDir, ownerFile(dataDir, jobId));
    }
  }
  for (const name of fs.readdirSync(dir)) {
    if (!ownerFileName.test(name)) continue;
    const jobId = name.replace(/\.owner$/, "");
    if (byId.has(jobId)) continue;
    const owner = readOwner(dataDir, jobId);
    if (!owner) continue;
    if (fs.existsSync(partialFile(dataDir, jobId)) || fs.existsSync(sourceFile(dataDir, jobId))) continue;
    safeRemove(dataDir, ownerFile(dataDir, jobId));
  }
  for (const job of jobs) {
    if (job.status !== "ready") continue;
    const partial = partialFile(dataDir, job.id);
    const finalPath = sourceFile(dataDir, job.id);
    if (fs.existsSync(partial) && regularOwnedPath(dataDir, partial)) {
      try {
        const text = fs.readFileSync(partial, "utf8");
        if (fileHash(text) === job.file_hash) finishRename(dataDir, job.id);
      } catch {
        db.prepare("update import_jobs set source_state = 'reselect' where id = ?").run(job.id);
      }
    }
    const saved = readJobFile(dataDir, job.id);
    if (!saved || fileHash(saved) !== job.file_hash) {
      db.prepare("update import_jobs set source_state = 'reselect' where id = ?").run(job.id);
    } else if (job.source_state !== "present") {
      db.prepare("update import_jobs set source_state = 'present' where id = ?").run(job.id);
    }
    if (fs.existsSync(partial) && fs.existsSync(finalPath) && regularOwnedPath(dataDir, partial) && regularOwnedPath(dataDir, finalPath)) {
      const partialHash = fileHash(fs.readFileSync(partial, "utf8"));
      const finalHash = fileHash(fs.readFileSync(finalPath, "utf8"));
      if (partialHash === job.file_hash && finalHash === job.file_hash) safeRemove(dataDir, partial);
    }
    if (fs.existsSync(finalPath) && regularOwnedPath(dataDir, finalPath)) safeRemove(dataDir, ownerFile(dataDir, job.id));
  }
}
