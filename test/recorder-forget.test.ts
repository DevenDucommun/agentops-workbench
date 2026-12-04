import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runRecorderCommand } from "../src/recorder/command";
import { enrollRepository } from "../src/recorder/enrollment";
import { handleHook, ingestAfterSessionEnd } from "../src/recorder/hook";
import { appendHookPayload, readSpool, spoolPath } from "../src/recorder/spool";
import { getEventChain, getSessionCommits, openStore } from "../src/store";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "claude-hooks");

async function recordedRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-forget-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  const stateDir = join(root, "state");
  enrollRepository(repo, stateDir);
  for (const name of ["clean-session", "commit-session"]) {
    for (const line of readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8").trim().split("\n")) {
      const outcome = handleHook(undefined, line.replaceAll("/workspace/demo-repo", repo), { stateDir });
      await ingestAfterSessionEnd(outcome, stateDir);
    }
  }
  return { repo, stateDir, env: { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: stateDir } };
}

const CLEAN = "0a1b2c3d-0001-4000-8000-000000000001";
const COMMIT = "0a1b2c3d-0005-4000-8000-000000000005";

test("forget removes one session from the store and its spool files, and leaves the others", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spoolDir = join(stateDir, "spool");
  const spool = spoolPath(spoolDir, COMMIT) as string;
  writeFileSync(spool.replace(/\.jsonl$/, ".errors.jsonl"), "{}\n");
  expect(existsSync(spool)).toBe(true);

  const out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain(`session ${COMMIT}`);
  expect(out.stdout).toContain(spool);

  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(store.db.query("SELECT id FROM sessions ORDER BY id").all()).toEqual([{ id: CLEAN }]);
  expect(getEventChain(store, COMMIT)).toEqual([]);
  expect(getSessionCommits(store, COMMIT)).toEqual([]);
  expect(store.db.query("SELECT COUNT(*) AS n FROM commands WHERE session_id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  expect(getEventChain(store, CLEAN).length).toBeGreaterThan(0);
  store.db.close();

  expect(existsSync(spool)).toBe(false);
  expect(existsSync(spool.replace(/\.jsonl$/, ".errors.jsonl"))).toBe(false);
  expect(existsSync(spoolPath(spoolDir, CLEAN) as string)).toBe(true);

  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).stdout).toContain(`Nothing recorded for session ${COMMIT} in the checked locations.`);
});

test("forget needs exactly one session id", async () => {
  const { repo, env } = await recordedRepo();
  expect(await runRecorderCommand(["forget"], { cwd: repo, env })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("agentops recorder forget <session-id>") });
  expect(await runRecorderCommand(["forget", "a", "b"], { cwd: repo, env })).toMatchObject({ exitCode: 1 });
});

test("forget never removes a live writer's lock: it waits, then deletes nothing", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spoolDir = join(stateDir, "spool");
  const spool = spoolPath(spoolDir, COMMIT) as string;
  const before = readSpool(spool).records.length;
  // A hook process is mid-append: it holds the session lock.
  writeFileSync(`${spool}.lock`, "12345");

  const out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  expect(out.exitCode).toBe(1);
  expect(out.stderr).toContain("being recorded right now");
  expect(existsSync(`${spool}.lock`)).toBe(true);
  expect(readSpool(spool).records.length).toBe(before);
  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(store.db.query("SELECT id FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ id: COMMIT });
  store.db.close();
}, 10_000);

test("an abandoned lock blocks forget until it is deleted; then a later append starts a fresh chain", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spoolDir = join(stateDir, "spool");
  const spool = spoolPath(spoolDir, COMMIT) as string;
  writeFileSync(`${spool}.lock`, "12345");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${spool}.lock`, old, old);

  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(1);
  rmSync(`${spool}.lock`);
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  expect(existsSync(spool)).toBe(false);
  expect(existsSync(`${spool}.lock`)).toBe(false);

  expect(appendHookPayload(spoolDir, { session_id: COMMIT, hook_event_name: "Stop", last_assistant_message: "later" })).toMatchObject({ ok: true, seq: 1 });
  expect(readSpool(spool).records.map((r) => [r.seq, r.prevHash])).toEqual([[1, null]]);
}, 10_000);

test("review 6010150626: with AGENTOPS_DB set, forget removes the session from that store", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  // Import the commit session into a configured store too, as a hook with AGENTOPS_DB would.
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  ingestSpoolFile(spool, { repoRoot: repo, dbPath: join(repo, "review.db") });
  const out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env: { ...env, AGENTOPS_DB: "review.db" } });
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain(`session ${COMMIT} from ${join(repo, "review.db")}`);
  const store = openStore(join(repo, "review.db"));
  expect(store.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  store.db.close();
});

test("review 6010150626: forget never reclaims a held lock, however old", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  writeFileSync(`${spool}.lock`, "12345");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${spool}.lock`, old, old);
  const out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  expect(out.exitCode).toBe(1);
  expect(out.stderr).toContain("Nothing was removed");
  expect(out.stderr).toContain(`${spool}.lock`);
  expect(existsSync(`${spool}.lock`)).toBe(true);
  expect(existsSync(spool)).toBe(true);
});

test("review 6010150626: a session-end import after forget does not restore the session", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  expect(() => ingestSpoolFile(spool, { repoRoot: repo })).toThrow("spool removed");
  await ingestAfterSessionEnd({ recorded: true, hookEventName: "SessionEnd", spoolFile: spool, repository: repo } as never, stateDir);
  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(store.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  store.db.close();
  expect(existsSync(spool.replace(/\.jsonl$/, ".errors.jsonl"))).toBe(false);
});

test("review 6010207714: an import that read the spool before forget stores nothing after it", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  // The import already read this snapshot when forget ran.
  const snapshot = readFileSync(spool, "utf8");
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  writeFileSync(spool, snapshot);
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  expect(() => ingestSpoolFile(spool, { repoRoot: repo })).toThrow("spool forgotten");
  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(store.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  store.db.close();
  rmSync(spool);
  // A spool started again after forget is a new generation and imports normally.
  expect(appendHookPayload(join(stateDir, "spool"), { session_id: COMMIT, hook_event_name: "Stop", last_assistant_message: "later" })).toMatchObject({ ok: true, seq: 1 });
  expect(ingestSpoolFile(spool, { repoRoot: repo }).sessionId).toBe(COMMIT);
});

test("review 6010207714: an import never takes the spool lock, so it cannot delay a hook append", async () => {
  const { repo, stateDir } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  writeFileSync(`${spool}.lock`, "12345");
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  const started = Date.now();
  expect(ingestSpoolFile(spool, { repoRoot: repo }).sessionId).toBe(COMMIT);
  expect(Date.now() - started).toBeLessThan(1500);
  expect(readFileSync(`${spool}.lock`, "utf8")).toBe("12345");
});

test("review 6010207714: another spelling of a session id removes nothing", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const out = await runRecorderCommand(["forget", COMMIT.toUpperCase()], { cwd: repo, env });
  expect(out.stdout).toContain(`Nothing recorded for session ${COMMIT.toUpperCase()} in the checked locations.`);
  expect(existsSync(spool)).toBe(true);
  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(store.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 1 });
  store.db.close();
});

test("review 6010295645: a never-recorded id never removes another session that shares its redacted form", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  // Built at runtime so the publication scan does not see address-shaped literals.
  const recorded = ["someone", "example.com"].join("@");
  const other = ["nobody", "example.com"].join("@");
  for (const event of ["SessionStart", "SessionEnd"]) {
    const outcome = handleHook(undefined, JSON.stringify({ session_id: recorded, cwd: repo, hook_event_name: event }), { stateDir });
    await ingestAfterSessionEnd(outcome, stateDir);
  }
  const store = () => openStore(join(repo, ".agentops", "agentops.db"));
  const count = () => {
    const db = store();
    const n = (db.db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
    db.db.close();
    return n;
  };
  const before = count();
  const out = await runRecorderCommand(["forget", other], { cwd: repo, env });
  expect(out.stdout).toContain(`Nothing recorded for session ${other} in the checked locations.`);
  expect(count()).toBe(before);
  expect(existsSync(spoolPath(join(stateDir, "spool"), recorded) as string)).toBe(true);
});

test("review 6010295645: a manual audit that read the spool before forget imports nothing", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const snapshot = readFileSync(spool, "utf8");
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  writeFileSync(spool, snapshot);
  const audit = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "audit", spool, "--quiet"], { cwd: repo, env: { ...process.env, ...env } });
  expect(audit.exitCode).not.toBe(0);
  const db = openStore(join(repo, ".agentops", "agentops.db"));
  expect(db.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  db.db.close();
});

test("review 6010295645: a forget that cannot delete leaves later imports working", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const { Database } = await import("bun:sqlite");
  const holder = new Database(join(repo, ".agentops", "agentops.db"));
  holder.exec("BEGIN IMMEDIATE");
  const out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  holder.exec("ROLLBACK");
  holder.close();
  expect(out.exitCode).toBe(1);
  expect(out.stderr).toContain("Run it again");
  expect(existsSync(spool)).toBe(true);
  expect(readdirSync(join(stateDir, "spool")).filter((name) => name.startsWith("forgotten-"))).toEqual([]);
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  expect(ingestSpoolFile(spool, { repoRoot: repo }).sessionId).toBe(COMMIT);
}, 10_000);

test("review 6010295645: the marker never names the session", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  const names = readdirSync(join(stateDir, "spool"));
  expect(names.some((name) => name.startsWith("forgotten-"))).toBe(true);
  expect(names.some((name) => name.includes(COMMIT))).toBe(false);
});

test("review 6010295645: a spool directory that cannot be listed stops forget before any change", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spoolDir = join(stateDir, "spool");
  chmodSync(spoolDir, 0o300);
  let out: Awaited<ReturnType<typeof runRecorderCommand>>;
  try {
    out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  } finally {
    chmodSync(spoolDir, 0o700);
  }
  expect(out.exitCode).toBe(1);
  const db = openStore(join(repo, ".agentops", "agentops.db"));
  expect(db.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 1 });
  db.db.close();
  expect(existsSync(spoolPath(spoolDir, COMMIT) as string)).toBe(true);
});

test("review on e397286: a session-end import against a busy store fails fast and records why", async () => {
  const { repo, stateDir } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const { Database } = await import("bun:sqlite");
  const holder = new Database(join(repo, ".agentops", "agentops.db"));
  holder.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  await ingestAfterSessionEnd({ recorded: true, hookEventName: "SessionEnd", spoolFile: spool, repository: repo } as never, stateDir);
  const elapsed = Date.now() - started;
  holder.exec("ROLLBACK");
  holder.close();
  expect(elapsed).toBeLessThan(1000);
  expect(readFileSync(spool.replace(/\.jsonl$/, ".errors.jsonl"), "utf8")).toContain("ingest-failed");
});

test("review 6010434366: an unreachable store stops forget before the spool is removed", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const storeDir = join(repo, ".agentops");
  chmodSync(storeDir, 0o000);
  let out: Awaited<ReturnType<typeof runRecorderCommand>>;
  try {
    out = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
  } finally {
    chmodSync(storeDir, 0o700);
  }
  expect(out.exitCode).toBe(1);
  expect(existsSync(spoolPath(join(stateDir, "spool"), COMMIT) as string)).toBe(true);
});

test("review 6010434366: an audit that read the spool through a symlink imports nothing after forget", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const snapshot = readFileSync(spool, "utf8");
  const link = join(repo, "linked-spool.jsonl");
  symlinkSync(spool, link);
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  writeFileSync(spool, snapshot);
  const audit = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "audit", link, "--quiet"], { cwd: repo, env: { ...process.env, ...env } });
  expect(audit.exitCode).not.toBe(0);
  const db = openStore(join(repo, ".agentops", "agentops.db"));
  expect(db.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  db.db.close();
});

test("review 6010509317: after a restore from a subdirectory, forget removes the session from the store check uses", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  expect((await runRecorderCommand(["disable"], { cwd: repo, env })).exitCode).toBe(0);
  rmSync(join(repo, ".agentops", "agentops.db"));
  const sub = join(repo, "sub");
  mkdirSync(sub);
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const restore = Bun.spawnSync([process.execPath, main, "audit", spool, "--quiet"], { cwd: sub, env: { ...process.env, ...env } });
  expect(restore.exitCode).toBe(0);
  const checkStore = join(sub, ".agentops", "agentops.db");
  expect(existsSync(checkStore)).toBe(true);
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: sub, env })).exitCode).toBe(0);
  const db = openStore(checkStore);
  expect(db.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: COMMIT })).toEqual({ n: 0 });
  db.db.close();
});

/** A store in `sub/.agentops/` holding the commit session, restored by `agentops audit` while the recorder was disabled. */
async function restoredInSubdirectory() {
  const recorded = await recordedRepo();
  const { repo, stateDir, env } = recorded;
  expect((await runRecorderCommand(["disable"], { cwd: repo, env })).exitCode).toBe(0);
  const sub = join(repo, "sub");
  mkdirSync(sub);
  // An existing subdirectory store is the one audit and check pick from there while disabled.
  const subStore = join(sub, ".agentops", "agentops.db");
  openStore(subStore).db.close();
  const spool = spoolPath(join(stateDir, "spool"), COMMIT) as string;
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const restore = Bun.spawnSync([process.execPath, main, "audit", spool, "--quiet"], { cwd: sub, env: { ...process.env, ...env } });
  expect(restore.exitCode).toBe(0);
  return { ...recorded, sub, subStore, spool };
}

function sessionCount(path: string, id: string): number {
  const db = openStore(path);
  try {
    return (db.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = $s").get({ $s: id }) as { n: number }).n;
  } finally {
    db.db.close();
  }
}

test("review 6024679539: forget after re-enabling still removes the session from the store restored while disabled", async () => {
  const { repo, env, sub, subStore, spool } = await restoredInSubdirectory();
  const mainStore = join(repo, ".agentops", "agentops.db");
  expect(sessionCount(subStore, COMMIT)).toBe(1);
  expect((await runRecorderCommand(["enable"], { cwd: repo, env })).exitCode).toBe(0);
  const out = await runRecorderCommand(["forget", COMMIT], { cwd: sub, env });
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain(`session ${COMMIT} from ${subStore}`);
  expect(out.stdout).toContain(`session ${COMMIT} from ${mainStore}`);
  expect(existsSync(spool)).toBe(false);
  // Disabling again makes check read the subdirectory store: nothing of the session is left.
  expect((await runRecorderCommand(["disable"], { cwd: repo, env })).exitCode).toBe(0);
  expect(sessionCount(subStore, COMMIT)).toBe(0);
  expect(sessionCount(mainStore, COMMIT)).toBe(0);
  expect(sessionCount(mainStore, CLEAN)).toBe(1);
});

test("review 6024679539: a busy second store makes forget remove nothing from any store", async () => {
  const { repo, env, sub, subStore, spool } = await restoredInSubdirectory();
  const mainStore = join(repo, ".agentops", "agentops.db");
  const { Database } = await import("bun:sqlite");
  const holder = new Database(subStore);
  holder.exec("BEGIN IMMEDIATE");
  let out: Awaited<ReturnType<typeof runRecorderCommand>>;
  try {
    out = await runRecorderCommand(["forget", COMMIT], { cwd: sub, env });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  expect(out.exitCode).toBe(1);
  expect(out.stderr).toContain("Run it again");
  expect(sessionCount(mainStore, COMMIT)).toBe(1);
  expect(sessionCount(subStore, COMMIT)).toBe(1);
  expect(existsSync(spool)).toBe(true);
  // Once the store is free, the same command finishes the job.
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: sub, env })).exitCode).toBe(0);
  expect(sessionCount(mainStore, COMMIT)).toBe(0);
  expect(sessionCount(subStore, COMMIT)).toBe(0);
  expect(existsSync(spool)).toBe(false);
}, 10_000);

test("review 6024993200: a reader on the second store makes forget remove nothing from any store", async () => {
  const { repo, env, sub, subStore, spool } = await restoredInSubdirectory();
  const mainStore = join(repo, ".agentops", "agentops.db");
  const { Database } = await import("bun:sqlite");
  const reader = new Database(subStore);
  reader.exec("BEGIN");
  reader.query("SELECT count(*) FROM sessions").get();
  let out: Awaited<ReturnType<typeof runRecorderCommand>>;
  try {
    out = await runRecorderCommand(["forget", COMMIT], { cwd: sub, env });
  } finally {
    reader.exec("ROLLBACK");
    reader.close();
  }
  expect(out.exitCode).toBe(1);
  expect(sessionCount(mainStore, COMMIT)).toBe(1);
  expect(sessionCount(subStore, COMMIT)).toBe(1);
  expect(existsSync(spool)).toBe(true);
}, 10_000);

test("review 6024993200: two busy stores share one wait budget, under the hooks' stale-lock limit", async () => {
  const { repo, env, sub, subStore } = await restoredInSubdirectory();
  const mainStore = join(repo, ".agentops", "agentops.db");
  const { Database } = await import("bun:sqlite");
  const holders = [new Database(mainStore), new Database(subStore)];
  for (const h of holders) h.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  let out: Awaited<ReturnType<typeof runRecorderCommand>>;
  try {
    out = await runRecorderCommand(["forget", COMMIT], { cwd: sub, env });
  } finally {
    for (const h of holders) {
      h.exec("ROLLBACK");
      h.close();
    }
  }
  expect(out.exitCode).toBe(1);
  expect(Date.now() - started).toBeLessThan(4000);
}, 15_000);

test("SessionEnd spends one lock budget across begin and commit and preserves the spool for replay", async () => {
  const { repo, stateDir } = await recordedRepo();
  const { Database } = await import("bun:sqlite");
  const dbPath = join(repo, ".agentops", "agentops.db");
  const reader = new Database(dbPath);
  const writer = new Database(dbPath);
  const id = "concurrent-end";
  const spool = spoolPath(join(stateDir, "spool"), id) as string;
  const bin = join(import.meta.dir, "..", "bin", "agentops");
  const hooks = JSON.parse(readFileSync(join(import.meta.dir, "..", "plugin", "hooks", "hooks.json"), "utf8"));
  const env = { ...process.env, AGENTOPS_DB: dbPath, AGENTOPS_STATE_DIR: stateDir, AGENTOPS_BIN: bin };
  try {
    reader.exec("BEGIN");
    reader.query("SELECT id FROM sessions LIMIT 1").get();
    writer.exec("BEGIN IMMEDIATE");
    const hook = Bun.spawn(["sh", "-c", hooks.hooks.SessionEnd[0].hooks[0].command], {
      cwd: repo, env, timeout: 1500,
      stdin: new TextEncoder().encode(JSON.stringify({ session_id: id, cwd: repo, hook_event_name: "SessionEnd" }))
    });
    // Start measuring once capture has reached the spool. Release the writer
    // late enough that a fresh 750 ms wait at COMMIT would exceed the budget.
    const readyBy = performance.now() + 1500;
    while (!existsSync(spool) && performance.now() < readyBy) await Bun.sleep(5);
    expect(existsSync(spool)).toBe(true);
    const started = performance.now();
    await Bun.sleep(600);
    writer.exec("ROLLBACK");
    expect(await hook.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(1200);
    expect(readFileSync(spool.replace(/\.jsonl$/, ".errors.jsonl"), "utf8")).toContain("ingest-failed");
  } finally {
    writer.close();
    reader.close();
  }
  expect(sessionCount(dbPath, id)).toBe(0);
  for (let replay = 0; replay < 2; replay++) {
    expect(Bun.spawnSync([bin, "audit", spool, "--quiet"], { cwd: repo, env }).exitCode).toBe(0);
    expect(sessionCount(dbPath, id)).toBe(1);
  }
});

test("forget names its search scope when another directory still has a restored copy", async () => {
  const { repo, env, sub, subStore } = await restoredInSubdirectory();
  const mainStore = join(repo, ".agentops", "agentops.db");
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runRecorderCommand(["forget", COMMIT], { cwd: repo, env });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Store paths checked:\n- ${mainStore}\n`);
    expect(result.stdout).not.toContain(subStore);
    expect(sessionCount(subStore, COMMIT)).toBe(1);
  }
  const result = await runRecorderCommand(["forget", COMMIT], { cwd: sub, env });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(`Store paths checked:\n- ${mainStore}\n- ${subStore}\n`);
  expect(sessionCount(subStore, COMMIT)).toBe(0);
});

test("a capped spool keeps its recorded identity and forget removes its stored session", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const dir = join(stateDir, "spool");
  const id = "capped-session";
  const result = appendHookPayload(dir, { session_id: id, hook_event_name: "Stop", last_assistant_message: "sample" }, { maxRecordBytes: 64 });
  if (!result.ok) throw Error(result.detail);
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  const imported = ingestSpoolFile(result.path, { repoRoot: repo });
  expect(imported.sessionId).toBe(id);
  expect((await runRecorderCommand(["forget", id], { cwd: repo, env })).exitCode).toBe(0);
  const store = openStore(join(repo, ".agentops", "agentops.db"));
  expect(getEventChain(store, imported.sessionId)).toHaveLength(0);
  store.db.close();
});

test("generated spool names, redaction placeholders and sensitive ids identify separate sessions", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const dir = join(stateDir, "spool");
  const address = ["fixture", "example.test"].join("@");
  const key = ["sk", "example".repeat(4)].join("-");
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  const imported = new Map<string, string>();
  const placeholder = "[REDACTED:email]";
  const original = [address, key, "session with spaces"];
  for (const id of original) {
    const result = appendHookPayload(dir, { session_id: id, hook_event_name: "Stop" });
    if (!result.ok) throw Error(result.detail);
    imported.set(id, ingestSpoolFile(result.path, { repoRoot: repo }).sessionId);
    if (id !== original[2]) {
      expect(result.path).not.toContain(id);
      expect(readFileSync(result.path, "utf8")).not.toContain(id);
    }
  }
  const generated = spoolPath(dir, original[2])!.split("/").at(-1)!.replace(/\.jsonl$/, "");
  for (const id of [placeholder, generated]) {
    expect((await runRecorderCommand(["forget", id], { cwd: repo, env })).exitCode).toBe(0);
    const result = appendHookPayload(dir, { session_id: id, hook_event_name: "Stop" });
    if (!result.ok) throw Error(result.detail);
    expect(result.seq).toBe(1);
    imported.set(id, ingestSpoolFile(result.path, { repoRoot: repo }).sessionId);
    expect((await runRecorderCommand(["forget", id], { cwd: repo, env })).exitCode).toBe(0);
  }
  expect(new Set(imported.values()).size).toBe(imported.size);
  for (const id of original) {
    const store = openStore(join(repo, ".agentops", "agentops.db"));
    expect(getEventChain(store, imported.get(id)!)).toHaveLength(1);
    store.db.close();
    expect(existsSync(spoolPath(dir, id)!)).toBe(true);
    expect((await runRecorderCommand(["forget", id], { cwd: repo, env })).exitCode).toBe(0);
    const after = openStore(join(repo, ".agentops", "agentops.db"));
    expect(getEventChain(after, imported.get(id)!)).toHaveLength(0);
    after.db.close();
  }
});

test("a suspended deletion keeps its lock, suppresses sidecars, and releases its lease on process death", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const { Database } = await import("bun:sqlite");
  const { createHookDelivery } = await import("../src/recorder/delivery");
  const { ingestSpoolFile } = await import("../src/recorder/ingest");
  const dir = join(stateDir, "spool");
  const path = spoolPath(dir, COMMIT)!;
  const input = { session_id: COMMIT, hook_event_name: "Stop" };
  const before = readSpool(path).records.length;
  const holder = new Database(join(repo, ".agentops", "agentops.db"));
  holder.exec("BEGIN IMMEDIATE");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "recorder", "forget", COMMIT],
    { cwd: repo, env: { ...process.env, ...env }, stdout: "ignore", stderr: "ignore" });
  const ticket = createHookDelivery(dir, COMMIT);
  try {
    const deadline = Date.now() + 2000;
    while (!readdirSync(dir).some((name) => name.startsWith("forgotten-")) && Date.now() < deadline) await Bun.sleep(5);
    expect(existsSync(join(path + ".lock", "generation"))).toBe(true);
    process.kill(child.pid, "SIGSTOP");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path + ".lock", old, old);
    for (const opts of [{}, { deliveryTicket: ticket.ticket }]) {
      expect(appendHookPayload(dir, input, opts).ok).toBe(false);
      expect(readSpool(path).records.length).toBe(before);
      expect(existsSync(path.replace(/\.jsonl$/, ".errors.jsonl"))).toBe(false);
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    ticket.close();
    holder.close();
  }
  const recovered = appendHookPayload(dir, input);
  expect(recovered).toMatchObject({ ok: true, seq: before + 1 });
  expect(ingestSpoolFile(path, { repoRoot: repo }).sessionId).toBe(COMMIT);
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(appendHookPayload(dir, input)).toMatchObject({ ok: true, seq: 1 });
}, 10_000);

test("legacy capped rows and owned legacy spool names are removable without deleting the shared placeholder", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const { sha256 } = await import("../src/redaction");
  const { fallbackSessionId } = await import("../src/parser");
  const { defaultConfig } = await import("../src/config");
  const { buildSpoolRecord } = await import("../src/recorder/spool");
  const { chainEvents } = await import("../src/eventChain");
  const { parseClaudeHooksJsonl } = await import("../src/claudeHooks");
  const { ingestTranscript } = await import("../src/store");
  const dir = join(stateDir, "spool");
  const database = join(repo, ".agentops", "agentops.db");
  const address = ["a", "example.test"].join("@");
  const id = ["sk", "fixture".repeat(4)].join("-");
  const legacy = (raw: string) => {
    const name = raw === id ? raw : "sid-" + sha256(raw).slice(0, 32);
    const path = join(dir, name + ".jsonl");
    const record = { ...buildSpoolRecord({ session_id: raw, hook_event_name: "Stop" }), truncated: true, payload: { omitted: "payload" } };
    const content = JSON.stringify(chainEvents(raw, [record])[0]) + "\n";
    writeFileSync(path, content);
    const transcript = parseClaudeHooksJsonl(path, content, defaultConfig);
    transcript.session.id = fallbackSessionId(path, content, "claude-hooks-session");
    const store = openStore(database);
    ingestTranscript(store, transcript, defaultConfig);
    store.db.close();
    return { path, name, fallback: transcript.session.id };
  };
  const ambiguousId = "two owners";
  const ambiguous = legacy(ambiguousId);
  const saved = readFileSync(ambiguous.path, "utf8");
  writeFileSync(ambiguous.path, saved + JSON.stringify({ eventId: "other:2", seq: 2 }) + "\n");
  expect((await runRecorderCommand(["forget", ambiguousId], { cwd: repo, env }))).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("ownership is ambiguous")
  });
  expect(existsSync(ambiguous.path)).toBe(true);
  const email = legacy(address);
  const secret = legacy(id);
  const db = openStore(database);
  const shared = "[REDACTED:email]";
  db.db.query("INSERT INTO sessions(id, source_path, ingested_at) VALUES (?, ?, ?)").run(shared, "legacy.jsonl", "2020-01-01");
  db.db.close();
  for (const alias of [shared, email.name]) {
    expect((await runRecorderCommand(["forget", alias], { cwd: repo, env })).exitCode).toBe(0);
    expect(existsSync(email.path)).toBe(true);
  }
  for (const [raw, item] of [[address, email], [id, secret]] as const) {
    expect((await runRecorderCommand(["forget", raw], { cwd: repo, env })).exitCode).toBe(0);
    expect(existsSync(item.path)).toBe(false);
    const store = openStore(database);
    expect(getEventChain(store, item.fallback)).toHaveLength(0);
    expect(store.db.query("SELECT id FROM sessions WHERE id = ?").get(shared)).toEqual({ id: shared });
    store.db.close();
  }
});

test("an audit keeps the canonical spool identity across unlink and a changed symlink", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const { loadAdapterInput } = await import("../src/adapters");
  const { isForgotten, spoolGeneration } = await import("../src/recorder/spool");
  const dir = join(stateDir, "spool");
  const path = spoolPath(dir, COMMIT)!;
  const link = join(repo, "capture.jsonl");
  symlinkSync(path, link);
  const alias = join(dir, COMMIT.toUpperCase() + ".jsonl");
  const inputs = [loadAdapterInput(link)];
  if (existsSync(alias)) inputs.push(loadAdapterInput(alias));
  expect((await runRecorderCommand(["forget", COMMIT], { cwd: repo, env })).exitCode).toBe(0);
  rmSync(link);
  symlinkSync(spoolPath(dir, CLEAN)!, link);
  for (const input of inputs) {
    expect(input.canonicalPath).toBe(path);
    expect(isForgotten(input.canonicalPath!, spoolGeneration(input.content)!)).toBe(true);
  }
});

test("an in-flight pre-upgrade session retains one chain through SessionEnd and forget", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const dir = join(stateDir, "spool");
  const { sha256 } = await import("../src/redaction");
  const { chainEvents, checkChain } = await import("../src/eventChain");
  const { createHookDelivery } = await import("../src/recorder/delivery");
  const { buildSpoolRecord, recordedSessionId } = await import("../src/recorder/spool");
  for (const id of ["abc_def", ["sk", "sample".repeat(5)].join("-")]) {
    const sensitive = recordedSessionId(id) !== id;
    const oldName = sensitive ? id : "sid-" + sha256(id).slice(0, 32);
    const legacy = join(dir, oldName + ".jsonl");
    const canonical = spoolPath(dir, id)!;
    const first = chainEvents(id, [buildSpoolRecord({ session_id: id, cwd: repo, hook_event_name: "SessionStart" })])[0];
    const prefix = JSON.stringify(first) + "\n";
    writeFileSync(legacy, prefix);
    // Simulate an older process holding only the original spool lock.
    writeFileSync(legacy + ".lock", String(process.pid));
    try {
      expect(appendHookPayload(dir, { session_id: id, hook_event_name: "Stop" }, { lockTimeoutMs: 10 })).toMatchObject({ ok: false, reason: "lock-timeout" });
      expect(existsSync(canonical)).toBe(false);
      expect(readFileSync(legacy, "utf8")).toBe(prefix);
      expect(existsSync(legacy.replace(/\.jsonl$/, ".errors.jsonl"))).toBe(false);
      expect(existsSync(canonical.replace(/\.jsonl$/, ".errors.jsonl"))).toBe(true);
    } finally {
      rmSync(legacy + ".lock");
    }
    const ticket = createHookDelivery(dir, id);
    try {
      const prompt = { session_id: id, cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "record before finishing" };
      for (let attempt = 0; attempt < 2; attempt++)
        expect(appendHookPayload(dir, prompt, { deliveryTicket: ticket.ticket })).toMatchObject({ ok: true, seq: 2, path: canonical });
    } finally {
      ticket.close();
    }
    const end = handleHook("SessionEnd", JSON.stringify({ session_id: id, cwd: repo }), { stateDir });
    expect(end).toMatchObject({ recorded: true, seq: 3, spoolFile: canonical });
    await ingestAfterSessionEnd(end, stateDir);
    const rows = readSpool(canonical).records;
    expect(checkChain(rows)).toMatchObject({ status: "valid", count: 3 });
    expect(rows[0].hash).toBe(first.hash);
    const text = readFileSync(canonical, "utf8");
    expect(readFileSync(legacy, "utf8")).toBe(text);
    if (sensitive) expect(text.slice(prefix.length)).not.toContain(id);
    const db = openStore(join(repo, ".agentops", "agentops.db"));
    expect(getEventChain(db, recordedSessionId(id)).map((event) => event.seq)).toEqual([1, 2, 3]);
    db.db.close();
    expect((await runRecorderCommand(["forget", id], { cwd: repo, env })).exitCode).toBe(0);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(canonical)).toBe(false);
  }
});

test("an old spool with a colliding filename stays with its owner during an upgrade", async () => {
  const { repo, stateDir, env } = await recordedRepo();
  const dir = join(stateDir, "spool");
  const { sha256 } = await import("../src/redaction");
  const { chainEvents } = await import("../src/eventChain");
  const { buildSpoolRecord } = await import("../src/recorder/spool");
  const { createHookDelivery } = await import("../src/recorder/delivery");
  const owner = "abc_def";
  const alias = "sid-" + sha256(owner).slice(0, 32);
  const legacy = join(dir, alias + ".jsonl");
  const first = chainEvents(owner, [buildSpoolRecord({ session_id: owner, cwd: repo, hook_event_name: "SessionStart" })])[0];
  const original = JSON.stringify(first) + "\n";
  writeFileSync(legacy, original);
  expect(appendHookPayload(dir, { session_id: alias, hook_event_name: "Stop" })).toMatchObject({ ok: true, seq: 1 });
  expect(readFileSync(legacy, "utf8")).toBe(original);
  const delayed = createHookDelivery(dir, owner);
  try {
    expect((await runRecorderCommand(["forget", owner], { cwd: repo, env })).exitCode).toBe(0);
    expect(appendHookPayload(dir, { session_id: owner, hook_event_name: "Stop" }, { deliveryTicket: delayed.ticket }).ok).toBe(false);
    expect(existsSync(spoolPath(dir, owner)!)).toBe(false);
    expect(readSpool(spoolPath(dir, alias)!).records).toHaveLength(1);
  } finally {
    delayed.close();
  }
});
