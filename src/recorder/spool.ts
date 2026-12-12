import { appendFileSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { eventHash, eventIdFor } from "../eventChain";
import { redactString, redactValue, sha256 } from "../redaction";
import type { Delivery } from "./delivery";
import type { RawEvent } from "../types";

// Spool writer for the forensic recorder (spec R1.2-R1.5, plan M1.2).
// One append-only JSONL file per session, outside the repo checkout. Each
// record is redacted, privacy-transformed and hash-chained before it is
// written. A per-session lock file serializes concurrent hook processes so
// `seq` stays continuous and the chain stays valid. Nothing here throws to the
// caller: hooks must always exit 0 (R1.4).
//
// Kept free of heavy imports (no SQLite, analyzer or CLI) so the hook entry
// stays inside its latency budget (spike S1).

export type SpoolOptions = {
  /** Private ticket created by the dispatcher for one retryable invocation. */
  deliveryTicket?: string;
  /** Keep file contents and command output instead of length + sha256 (privacy.storeRawPayload). */
  storeRawPayload?: boolean;
  /** Records larger than this have their payload replaced by a digest. */
  maxRecordBytes?: number;
  /** How long to wait for the session lock before giving up. */
  lockTimeoutMs?: number;
  /** A lock older than this is treated as abandoned by a crashed writer. */
  staleLockMs?: number;
  /** Clock override for tests. */
  now?: () => Date;
  /**
   * Repository roots (real path first, then any logical alias the agent used).
   * Paths inside them are stored repo-relative, before redaction would replace
   * an absolute home path with [REDACTED:local-path].
   */
  repoRoots?: string[];
  revision?: { gitHead: string; gitClean: boolean };
  gitCommit?: { sha: string; kind: string };
};

export type AppendResult =
  | { ok: true; path: string; seq: number; hash: string; truncated: boolean }
  | { ok: false; reason: "lock-timeout" | "write-failed" | "invalid-session"; detail: string };

export const SPOOL_RECORD_TYPE = "claude_hook";
export const RECORDER_ERROR_TYPE = "agentops.recorder_error";

const DEFAULTS = { maxRecordBytes: 1024 * 1024, lockTimeoutMs: 250, staleLockMs: 5000 };

// Payload keys whose string values are file contents or command output (R1.3).
const CONTENT_KEYS = new Set(["content", "old_string", "new_string", "originalFile", "oldString", "newString", "stdout", "stderr", "error", "lines"]);
// Private transcript paths are never spooled (spec non-goal: no transcript parsing).
const DROPPED_KEYS = new Set(["transcript_path", "agent_transcript_path"]);
const MAX_LINE_HASHES = 5000;

/** `$AGENTOPS_STATE_DIR`, else `$XDG_STATE_HOME/agentops`, else `~/.local/state/agentops`; spools live in `spool/`. */
export function defaultSpoolDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.AGENTOPS_STATE_DIR || (env.XDG_STATE_HOME ? join(env.XDG_STATE_HOME, "agentops") : join(homedir(), ".local", "state", "agentops"));
  return join(base, "spool");
}

/** Sensitive IDs need a distinct, redaction-safe identity in the chain and SQLite. */
export function recordedSessionId(id: string): string {
  return id.includes("[REDACTED:") || id.startsWith("recorder~") || redactString(id) !== id
    ? `recorder~${sha256(id)}` : id;
}

/** Reserve generated names so a literal session ID cannot identify another spool. */
export function spoolFileName(sessionId: string): string | null {
  if (!sessionId) return null;
  const plain = /^[A-Za-z0-9-]{1,64}$/.test(sessionId) && !/^sid-[a-f0-9]{32}$/i.test(sessionId);
  return plain && recordedSessionId(sessionId) === sessionId ? `${sessionId}.jsonl` : `sid~${sha256(sessionId).slice(0, 32)}.jsonl`;
}

/** Exact pre-upgrade name, if still present. */
export function existingLegacyPath(dir: string, sessionId: string): string | undefined {
  const name = /^[A-Za-z0-9-]{1,64}$/.test(sessionId) ? `${sessionId}.jsonl` : `sid-${sha256(sessionId).slice(0, 32)}.jsonl`;
  if (name === spoolFileName(sessionId)) return;
  const path = join(dir, name);
  try {
    if (!lstatSync(path).isFile() || basename(realpathSync.native(path)) !== name) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return path;
}

export function recoverySessionId(sessionId: string): string {
  return `recorder~recovery~${sha256(sessionId)}`;
}

export function recoverySpool(path: string): string {
  return path.replace(/\.jsonl$/, ".recovery.jsonl");
}

export function linksUnavailable(error: unknown): boolean {
  return ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** Inspect without treating the surviving prefix of a damaged spool as proof of exclusive ownership. */
export function legacySpoolOwnership(path: string, sessionId: string): "owned" | "foreign" | "ambiguous" {
  // A missing, unreadable, or mixed historical spool cannot supply proof
  // of exclusive ownership. Propagate read errors so removal cannot claim success.
  const { records, invalidLines } = parseSpool(readFileSync(path, "utf8"));
  const storedId = recordedSessionId(sessionId);
  const matches = records.filter((r) => typeof r.seq === "number" &&
    (r.eventId === eventIdFor(sessionId, r.seq) || (r.sessionId === storedId && r.eventId === eventIdFor(storedId, r.seq)))).length;
  if (!records.length || invalidLines.length || (matches > 0 && matches !== records.length)) return "ambiguous";
  return matches ? "owned" : "foreign";
}

export function spoolPath(dir: string, sessionId: string): string | null {
  const name = spoolFileName(sessionId);
  return name ? join(dir, name) : null;
}

/**
 * Builds the spool record for one hook payload (without chain fields):
 * lifts the identifiers the adapter needs, computes content hashes, then
 * redacts and privacy-transforms the payload.
 */
export function buildSpoolRecord(original: Record<string, unknown>, options: SpoolOptions = {}): RawEvent {
  const now = (options.now ?? (() => new Date()))();
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const roots = (options.repoRoots ?? []).filter((r) => r.startsWith("/") && r.length > 1);
  const payload = roots.length > 0 ? (relativizePaths(original, roots) as Record<string, unknown>) : original;
  const toolInput = isRecord(payload.tool_input) ? payload.tool_input : undefined;
  const toolResponse = isRecord(payload.tool_response) ? payload.tool_response : undefined;

  const record: RawEvent = {
    schemaVersion: "agentops.event.v1",
    type: SPOOL_RECORD_TYPE,
    source: "claude-code",
    timestamp: now.toISOString(),
    hookEventName: str(payload.hook_event_name),
    toolName: str(payload.tool_name),
    toolUseId: str(payload.tool_use_id),
    promptId: str(payload.prompt_id),
    agentId: str(payload.agent_id),
    agentType: str(payload.agent_type),
    cwd: str(payload.cwd)
  };

  if (options.revision) Object.assign(record, options.revision);
  if (options.gitCommit) record.gitCommit = options.gitCommit;
  const exitCode = typeof payload.error === "string" ? /^Exit code (\d+)/.exec(payload.error)?.[1] : undefined;
  if (exitCode !== undefined) record.exitCode = Number(exitCode);

  const written = writtenContent(toolInput, toolResponse);
  if (written !== undefined) record.contentHash = sha256(written.content);
  const addedLines = written?.addedLines ?? [];
  if (addedLines.length > 0) record.addedLineHashes = addedLines.slice(0, MAX_LINE_HASHES).map((line) => sha256(line.replace(/\r$/, "")));
  // Churn and the touched path are kept as plain fields: the patch lines and contents are hashed below.
  const churn = lineChurn(toolInput, toolResponse);
  if (churn) Object.assign(record, churn);
  const path = str(toolInput?.file_path) ?? str(toolInput?.notebook_path) ?? str(toolInput?.path);
  if (path) record.path = path;

  const safePayload = typeof original.session_id === "string" ? { ...payload, session_id: recordedSessionId(original.session_id) } : payload;
  record.payload = transformPayload(safePayload, options.storeRawPayload === true, "");
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return redactValue(record);
}

/**
 * Appends one hook payload to the session's spool. Never throws. On lock
 * timeout or a write failure the record is not chained into the spool; an
 * `agentops.recorder_error` line goes to `<session>.errors.jsonl` instead.
 */
export function appendHookPayload(dir: string, payload: Record<string, unknown>, options: SpoolOptions = {}): AppendResult {
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : "";
  const path = spoolPath(dir, sessionId);
  if (!path) return { ok: false, reason: "invalid-session", detail: "payload has no session_id" };
  let record: RawEvent;
  try {
    record = buildSpoolRecord(payload, options);
  } catch (error) {
    return fail(dir, sessionId, "write-failed", `build: ${message(error)}`);
  }
  return appendRecord(dir, sessionId, record, options);
}

/** Chains and appends an already-built record under the session lock. Never throws. */
export function appendRecord(dir: string, sessionId: string, record: RawEvent, options: SpoolOptions = {}): AppendResult {
  const path = spoolPath(dir, sessionId);
  if (!path) return { ok: false, reason: "invalid-session", detail: "empty session id" };
  const settings = { ...DEFAULTS, ...options };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { ok: false, reason: "write-failed", detail: `mkdir: ${message(error)}` };
  }

  // New writers take the canonical lock first. An older writer uses only its
  // historical lock, so both versions serialize on that lock while the old
  // name exists. Ownership is verified once before publishing a hard link.
  const append = (delivery?: Delivery): AppendResult => {
    const tagged = delivery ? { ...record, deliveryId: delivery.id } : record;
    const write = (target = path) => appendLocked(target, recordedSessionId(sessionId), tagged, settings.maxRecordBytes, delivery);
    const recovery = recoverySpool(path);
    const continuePartial = () => appendLocked(recovery, recoverySessionId(sessionId), tagged, settings.maxRecordBytes, delivery);
    if (statSync(recovery, { throwIfNoEntry: false })) return continuePartial();
    const legacy = existingLegacyPath(dir, sessionId);
    if (!legacy) return write();
    const appendLegacy = () => {
      const old = statSync(legacy, { bigint: true, throwIfNoEntry: false });
      if (!old) return write();
      const current = statSync(path, { bigint: true, throwIfNoEntry: false });
      if (current?.dev === old.dev && current.ino === old.ino) return write();
      const ownership = legacySpoolOwnership(legacy, sessionId);
      if (ownership === "foreign") return write();
      if (ownership === "ambiguous" || current) return continuePartial();
      try {
        linkSync(legacy, path);
      } catch (error) {
        // Both releases already take the historical append lock. A volume
        // without hard links can keep using its single verified spool.
        if (linksUnavailable(error)) return write(legacy);
        throw error;
      }
      return write();
    };
    if (delivery?.lockedLegacy === legacy) return appendLegacy();
    const locked = withSpoolFileLock(legacy, appendLegacy, settings);
    if (locked.ok) return locked.value;
    if (locked.reason === "forgetting") return { ok: false, reason: "lock-timeout", detail: locked.detail };
    return fail(dir, sessionId, locked.reason === "lock-timeout" ? "lock-timeout" : "write-failed", locked.detail);
  };
  try {
    if (options.deliveryTicket !== undefined) {
      // Keep SQLite out of the ordinary hook startup path.
      const { withDelivery, ExpiredDelivery } = require("./delivery") as typeof import("./delivery");
      try {
        return withDelivery(dir, path, options.deliveryTicket, sessionId, settings.lockTimeoutMs, append);
      } catch (error) {
        // A late retry must not recreate even the error sidecar after forget.
        if (error instanceof ExpiredDelivery) return { ok: false, reason: "write-failed", detail: error.message };
        throw error;
      }
    }
    const locked = withSpoolFileLock(path, () => append(), settings);
    if (locked.ok) return locked.value;
    if (locked.reason === "forgetting") return { ok: false, reason: "lock-timeout", detail: locked.detail };
    return fail(dir, sessionId, locked.reason === "lock-timeout" ? "lock-timeout" : "write-failed", locked.detail);
  } catch (error) {
    return fail(dir, sessionId, "write-failed", message(error));
  }
}

function appendLocked(path: string, id: string, record: RawEvent, maxRecordBytes: number, delivery?: Delivery): AppendResult {
  const prior = delivery?.prior(path);
  if (prior) return { ok: true, path, seq: prior.seq, hash: prior.hash, truncated: prior.truncated };
  const tail = readTail(path);
  const seq = tail ? tail.seq + 1 : 1;
  let linked: RawEvent = { ...record, sessionId: id, eventId: eventIdFor(id, seq), seq, prevHash: tail ? tail.hash : null };
  linked.hash = eventHash(linked);
  let line = JSON.stringify(linked);
  let truncated = false;
  if (Buffer.byteLength(line) > maxRecordBytes) {
    const payloadJson = JSON.stringify(record.payload ?? null);
    const { hash: _h, ...rest } = linked;
    linked = { ...rest, truncated: true, payload: { omitted: "payload", bytes: Buffer.byteLength(payloadJson), sha256: sha256(payloadJson) } };
    linked.hash = eventHash(linked);
    line = JSON.stringify(linked);
    truncated = true;
  }
  // Torn bytes from a crashed writer may end the file even when no earlier line
  // is a valid record; start a new line so this record stays readable.
  const prefix = endsMidLine(path) ? "\n" : "";
  const fd = openSync(path, "a", 0o600);
  try {
    const bytes = `${prefix}${line}\n`;
    delivery?.prepare(fd, bytes, seq, linked.hash as string, truncated);
    if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error("short spool write");
  } finally {
    closeSync(fd);
  }
  return { ok: true, path, seq, hash: linked.hash as string, truncated };
}

/**
 * Runs `fn` while holding the lock of the spool file at `spoolFile` (the lock
 * appendRecord takes). Never throws for lock errors; `fn`'s own errors propagate.
 */
export function withSpoolFileLock<T>(
  spoolFile: string,
  fn: () => T,
  options: Pick<SpoolOptions, "lockTimeoutMs" | "staleLockMs"> = {}
): { ok: true; value: T } | { ok: false; reason: "forgetting" | "lock-timeout" | "lock-failed"; detail: string } {
  const settings = { ...DEFAULTS, ...options };
  const lockPath = `${spoolFile}.lock`;
  const lock = acquireLock(lockPath, settings.lockTimeoutMs, settings.staleLockMs);
  if (lock === "forgetting") return { ok: false, reason: "forgetting", detail: "session is being forgotten" };
  if (lock === "timeout") return { ok: false, reason: "lock-timeout", detail: `lock not acquired within ${settings.lockTimeoutMs} ms` };
  if (lock !== "acquired") return { ok: false, reason: "lock-failed", detail: lock.error };
  try {
    return { ok: true, value: fn() };
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * Identifies one spool generation: the hash of its first record line. A spool
 * started again after `recorder forget` begins with a different first record.
 */
export function spoolGeneration(content: string): string | null {
  const first = content.split("\n").find((line) => line.trim() !== "");
  return first === undefined ? null : sha256(first);
}

/**
 * Generations of this spool that `recorder forget` removed; imports of them are
 * skipped. Named by a hash of the spool's file name, so the marker that outlives
 * the spool never carries the session id.
 */
export function forgottenPath(spoolFile: string): string {
  // The folder's real path, so forget and an import that reached the spool
  // through a symlinked state folder agree on one marker.
  let dir = dirname(spoolFile);
  try {
    dir = realpathSync(dir);
  } catch {
    // Missing folder: keep the path as given.
  }
  return join(dir, `forgotten-${sha256(basename(spoolFile)).slice(0, 32)}`);
}

/** Removes one generation from a spool's forgotten marker (a forget that failed before deleting anything). */
export function unforget(spoolFile: string, generation: string): void {
  const path = forgottenPath(spoolFile);
  try {
    const kept = readFileSync(path, "utf8").split("\n").filter((line) => line !== "" && line !== generation);
    if (kept.length === 0) unlinkSync(path);
    else writeFileSync(path, `${kept.join("\n")}\n`, { mode: 0o600 });
  } catch {
    // Nothing recorded for it.
  }
}

export function isForgotten(spoolFile: string, generation: string): boolean {
  try {
    return readFileSync(forgottenPath(spoolFile), "utf8").split("\n").includes(generation);
  } catch {
    return false;
  }
}

/** Reads a spool file: parsed records in order, plus the 1-based line numbers that failed to parse. */
export function readSpool(path: string): { records: RawEvent[]; invalidLines: number[] } {
  try {
    return parseSpool(readFileSync(path, "utf8"));
  } catch {
    return { records: [], invalidLines: [] };
  }
}

function parseSpool(text: string): { records: RawEvent[]; invalidLines: number[] } {
  const records: RawEvent[] = [];
  const invalidLines: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) records.push(parsed as RawEvent);
      else invalidLines.push(i + 1);
    } catch {
      invalidLines.push(i + 1);
    }
  });
  return { records, invalidLines };
}

// --- privacy transform -------------------------------------------------------

function transformPayload(value: unknown, keepRaw: boolean, key: string): unknown {
  if (Array.isArray(value)) {
    if (!keepRaw && key === "lines" && value.every((v) => typeof v === "string")) return digest(value.join("\n"));
    return value.map((item) => transformPayload(item, keepRaw, ""));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (DROPPED_KEYS.has(k)) continue;
      // PostToolBatch repeats each result as model-facing text (spike S1).
      if (!keepRaw && k === "tool_response" && typeof v === "string") {
        out[k] = digest(v);
        continue;
      }
      out[k] = transformPayload(v, keepRaw, k);
    }
    return out;
  }
  if (!keepRaw && typeof value === "string" && CONTENT_KEYS.has(key)) return digest(value);
  return value;
}

const PATH_KEYS = new Set(["cwd", "file_path", "filePath", "notebook_path", "path"]);

/** Rewrites path-valued fields inside any of `roots` as repo-relative ("." for the root itself). */
function relativizePaths(value: unknown, roots: string[], key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => relativizePaths(item, roots));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = relativizePaths(v, roots, k);
    return out;
  }
  if (typeof value === "string" && PATH_KEYS.has(key)) {
    for (const root of roots) {
      if (value === root) return ".";
      if (value.startsWith(`${root}/`)) return value.slice(root.length + 1);
    }
  }
  return value;
}

/** Lines added and removed by a Write or Edit, from its structured patch (or the written content for a new file). */
function lineChurn(input: Record<string, unknown> | undefined, response: Record<string, unknown> | undefined): { linesAdded: number; linesRemoved: number } | undefined {
  const patch = Array.isArray(response?.structuredPatch) ? response.structuredPatch : undefined;
  if (patch === undefined) return undefined;
  const lines = patch.flatMap((hunk) => (isRecord(hunk) && Array.isArray(hunk.lines) ? hunk.lines : [])).filter((l): l is string => typeof l === "string");
  if (lines.length === 0 && response?.type === "create" && typeof input?.content === "string") {
    const text = input.content;
    return { linesAdded: text === "" ? 0 : text.replace(/\n$/, "").split("\n").length, linesRemoved: 0 };
  }
  return { linesAdded: lines.filter((l) => l.startsWith("+")).length, linesRemoved: lines.filter((l) => l.startsWith("-")).length };
}

function digest(text: string) {
  return { omitted: "content", bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

/** Full file content after a Write or Edit, when the payload allows rebuilding it. */
function writtenContent(input: Record<string, unknown> | undefined, response: Record<string, unknown> | undefined): { content: string; addedLines: string[] } | undefined {
  if (!input) return undefined;
  if (typeof input.content === "string" && typeof input.file_path === "string") {
    return { content: input.content, addedLines: input.content.split("\n").filter((l, i, a) => !(i === a.length - 1 && l === "")) };
  }
  const original = response?.originalFile;
  if (typeof original === "string" && typeof input.old_string === "string" && typeof input.new_string === "string" && original.includes(input.old_string)) {
    const replacement = input.new_string;
    const content = input.replace_all === true ? original.split(input.old_string).join(replacement) : original.replace(input.old_string, () => replacement);
    const patch = Array.isArray(response?.structuredPatch) ? response.structuredPatch : [];
    const addedLines = patch.flatMap((hunk) => (isRecord(hunk) && Array.isArray(hunk.lines) ? hunk.lines : []))
      .filter((l): l is string => typeof l === "string" && l.startsWith("+"))
      .map((l) => l.slice(1));
    return { content, addedLines };
  }
  return undefined;
}

// --- tail recovery -----------------------------------------------------------

/** True when the file is non-empty and its last byte is not a newline. */
function endsMidLine(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Last chained record in the file (scanning back past torn or foreign lines). */
function readTail(path: string): { seq: number; hash: string } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return null;
    for (let chunk = 64 * 1024; ; chunk *= 2) {
      const start = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString("utf8").split("\n");
      if (start > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (isRecord(parsed) && Number.isSafeInteger(parsed.seq) && typeof parsed.hash === "string") {
            return { seq: parsed.seq as number, hash: parsed.hash };
          }
        } catch {
          // Torn line from a crashed writer; keep scanning back.
        }
      }
      if (start === 0) return null;
    }
  } finally {
    closeSync(fd);
  }
}

// --- locking -----------------------------------------------------------------

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

function acquireLock(lockPath: string, timeoutMs: number, staleMs: number): "acquired" | "timeout" | "forgetting" | { error: string } {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return "acquired";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { error: message(error) };
    }
    try {
      const owner = statSync(lockPath);
      if (owner.isDirectory()) {
        const { recoverAbandonedForgetLock } = require("./forgetLock") as typeof import("./forgetLock");
        if (recoverAbandonedForgetLock(lockPath)) continue;
        if (!existsSync(join(lockPath, "writer"))) return "forgetting";
      } else if (Date.now() - owner.mtimeMs > staleMs) {
        unlinkSync(lockPath);
        continue;
      }
    } catch {
      if (Date.now() >= deadline) return "timeout";
      continue; // Lock vanished between open and stat; retry at once.
    }
    if (Date.now() >= deadline) return "timeout";
    sleepMs(1 + Math.floor(Math.random() * 3));
  }
}

function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone (stale-lock cleanup by another writer).
  }
}

// --- errors ------------------------------------------------------------------

function fail(dir: string, sessionId: string, reason: "lock-timeout" | "write-failed", detail: string): AppendResult {
  writeRecorderError(dir, sessionId, reason, detail);
  return { ok: false, reason, detail };
}

/** Best-effort, unchained error line in `<session>.errors.jsonl`. Never throws. */
export function writeRecorderError(dir: string, sessionId: string, reason: string, detail: string): void {
  const path = spoolPath(dir, sessionId);
  if (path) writeSpoolError(path, reason, detail);
}

export function writeSpoolError(path: string, reason: string, detail: string): void {
  try {
    const line = JSON.stringify({ schemaVersion: "agentops.event.v1", type: RECORDER_ERROR_TYPE, timestamp: new Date().toISOString(), reason, detail: redactValue(detail).slice(0, 500) });
    appendFileSync(path.replace(/\.jsonl$/, ".errors.jsonl"), `${line}\n`, { mode: 0o600 });
  } catch {
    // Nowhere left to report; the hook still exits 0.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
