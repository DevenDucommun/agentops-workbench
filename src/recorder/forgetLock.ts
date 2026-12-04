import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spoolGeneration, unforget } from "./spool";

type LockResult<T> = { ok: true; value: T } | { ok: false; reason: "lock-timeout" | "lock-failed"; detail: string };

function gate(dir: string, timeout: number): Database {
  const db = new Database(join(dir, ".forget-locks.sqlite"), { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Only called while holding the OS-backed lease. A stopped forget still owns
// it. If the writer died before unlinking the spool, undo its import marker.
function recover(lock: string): void {
  if (!statSync(lock, { throwIfNoEntry: false })?.isDirectory()) return;
  const journal = join(lock, "generation");
  const spool = lock.slice(0, -".lock".length);
  if (existsSync(journal) && existsSync(spool)) {
    const generation = readFileSync(journal, "utf8");
    if (spoolGeneration(readFileSync(spool, "utf8")) === generation) unforget(spool, generation);
  }
  rmSync(journal, { force: true });
  rmSync(join(lock, "writer"), { force: true });
  rmdirSync(lock);
}

// A directory distinguishes deletion from append locks atomically. SQLite holds
// the deletion lease across all phases and releases it on process death. Normal
// appends never open SQLite unless they encounter a deletion lock.
export function recoverAbandonedForgetLock(lock: string): boolean {
  let db: Database;
  try {
    db = gate(dirname(lock), 0);
  } catch {
    return false;
  }
  try {
    recover(lock);
    return true;
  } finally {
    db.close();
  }
}

// When hard links are unavailable, delivery locks use the same OS-backed
// lease as forget. Publish a nonempty directory atomically so every hook can
// distinguish a live writer from deletion, including at process-death boundaries.
export function withRecorderLocks<T>(dir: string, paths: string[], waitMs: number, fn: () => T, ticketDir?: string): LockResult<T> {
  const deadline = Date.now() + waitMs;
  let db: Database;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    db = gate(dir, waitMs);
  } catch (error) {
    return { ok: false, reason: (error as { code?: string }).code === "SQLITE_BUSY" ? "lock-timeout" : "lock-failed", detail: String(error) };
  }
  const held: string[] = [];
  const prepared = ticketDir && join(ticketDir, "prepared-lock");
  try {
    for (const path of paths) {
      const lock = path + ".lock";
      recover(lock);
      if (prepared) {
        mkdirSync(prepared, { recursive: true, mode: 0o700 });
        writeFileSync(join(prepared, "writer"), "", { mode: 0o600 });
      }
      for (;;) {
        try {
          if (prepared) renameSync(prepared, lock);
          else mkdirSync(lock, { mode: 0o700 });
          held.push(lock);
          break;
        } catch (error) {
          if (!["EEXIST", "ENOTDIR", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) return { ok: false, reason: "lock-failed", detail: String(error) };
          if (Date.now() >= deadline) return { ok: false, reason: "lock-timeout", detail: "session spool is locked" };
          Bun.sleepSync(3);
        }
      }
    }
    return { ok: true, value: fn() };
  } finally {
    try {
      for (const lock of held) {
        if (prepared) rmSync(join(lock, "writer"), { force: true });
        rmSync(join(lock, "generation"), { force: true });
        rmdirSync(lock);
      }
    } finally {
      db.close();
    }
  }
}
