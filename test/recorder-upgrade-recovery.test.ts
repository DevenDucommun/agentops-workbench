import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainEvents, checkChain } from "../src/eventChain";
import { sha256 } from "../src/redaction";
import { runRecorderCommand } from "../src/recorder/command";
import { createHookDelivery } from "../src/recorder/delivery";
import { enrollRepository } from "../src/recorder/enrollment";
import { handleHook, ingestAfterSessionEnd } from "../src/recorder/hook";
import { ingestSpoolFile } from "../src/recorder/ingest";
import { buildSpoolRecord, readSpool, recoverySessionId, recoverySpool, spoolPath } from "../src/recorder/spool";
import { getEventChain, getRiskFlags, openStore } from "../src/store";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recorder-upgrade-")));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  const stateDir = join(root, "state");
  enrollRepository(repo, stateDir);
  const dir = join(stateDir, "spool");
  mkdirSync(dir);
  const id = "session_with_underscores";
  const legacy = join(dir, "sid-" + sha256(id).slice(0, 32) + ".jsonl");
  const canonical = spoolPath(dir, id)!;
  const history = (sid: string) => JSON.stringify(chainEvents(sid, [buildSpoolRecord({ session_id: sid, cwd: repo, hook_event_name: "SessionStart" })])[0]) + "\n";
  writeFileSync(legacy, history(id));
  const hook = (event: string, ticket?: string) => handleHook(event, JSON.stringify({ session_id: id, cwd: repo, prompt: "fixture" }), { stateDir, deliveryTicket: ticket });
  const forget = () => runRecorderCommand(["forget", id], { cwd: repo, env: { AGENTOPS_STATE_DIR: stateDir } });
  return { repo, stateDir, dir, id, legacy, canonical, history, hook, forget, db: join(repo, ".agentops", "agentops.db") };
}

for (const damage of ["torn tail", "mixed owners"]) {
  test(`${damage} preserves historical bytes and imports new events with a visible evidence gap`, async () => {
    const f = fixture();
    ingestSpoolFile(f.legacy, { repoRoot: f.repo });
    const historical = f.history(f.id) + (damage === "torn tail" ? '{"incomplete"' : f.history("another-session"));
    writeFileSync(f.legacy, historical);
    const delivery = createHookDelivery(f.dir, f.id);
    const resumed = recoverySessionId(f.id);
    try {
      const first = f.hook("UserPromptSubmit", delivery.ticket);
      expect(first).toMatchObject({ recorded: true, seq: 1, spoolFile: recoverySpool(f.canonical) });
      expect(f.hook("UserPromptSubmit", delivery.ticket)).toMatchObject({ recorded: true, seq: 1 });
      const end = f.hook("SessionEnd");
      await ingestAfterSessionEnd(end, f.stateDir);
      expect(checkChain(readSpool(recoverySpool(f.canonical)).records)).toMatchObject({ status: "valid", count: 2 });
      expect(readFileSync(f.legacy, "utf8")).toBe(historical);
      const store = openStore(f.db);
      expect(getEventChain(store, f.id)).toHaveLength(1);
      expect(getEventChain(store, resumed)).toHaveLength(2);
      expect(getRiskFlags(store, resumed)).toContainEqual(expect.objectContaining({ category: "recorder-history-gap", severity: "high" }));
      expect(getEventChain(store, "another-session")).toHaveLength(0);
      store.db.close();
      if (damage === "mixed owners") expect(() => ingestSpoolFile(f.legacy, { repoRoot: f.repo })).toThrow("multiple sessions");
      const restored = join(f.repo, "restored.db");
      ingestSpoolFile(recoverySpool(f.canonical), { repoRoot: f.repo, dbPath: restored });
      const errors = f.canonical.replace(/\.jsonl$/, ".errors.jsonl");
      if (damage === "torn tail") writeFileSync(errors, "historical diagnostic\n");
      const result = await f.forget();
      if (damage === "torn tail") {
        expect(result.stderr).toContain(errors);
        expect(readFileSync(errors, "utf8")).toBe("historical diagnostic\n");
      } else {
        expect(result.stderr).not.toContain(errors);
      }
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("remain for manual review");
      expect(readFileSync(f.legacy, "utf8")).toBe(historical);
      expect(existsSync(recoverySpool(f.canonical))).toBe(false);
      expect(f.hook("SessionEnd", delivery.ticket)).toMatchObject({ recorded: false });
      expect(existsSync(recoverySpool(f.canonical))).toBe(false);
      const after = openStore(f.db);
      expect(getEventChain(after, resumed)).toHaveLength(0);
      expect(getEventChain(after, f.id)).toHaveLength(1);
      after.db.close();
      const copy = await runRecorderCommand(["forget", f.id], { cwd: f.repo, env: { AGENTOPS_DB: restored, AGENTOPS_STATE_DIR: f.stateDir } });
      expect(copy.exitCode).toBe(1);
      const restoredStore = openStore(restored);
      expect(getEventChain(restoredStore, resumed)).toHaveLength(0);
      restoredStore.db.close();
    } finally { delivery.close(); }
  });
}

// Model a volume refusing every hard link, including the delivery lock, in
// the child only. Kill a worker immediately after appending its complete row.
const noLinks = `
import { mock } from "bun:test";
import fs from "node:fs";
const real = { ...fs };
const [module, stateDir, cwd, id, ticket, phase] = process.argv.slice(1);
mock.module("node:fs", () => ({ ...real,
  linkSync() { throw Object.assign(new Error("links unavailable"), { code: "ENOTSUP" }); },
  writeSync(...args) {
    const count = real.writeSync(...args);
    if (phase === "kill" && typeof args[1] === "string" && args[1].includes('"deliveryId"')) process.kill(process.pid, "SIGKILL");
    return count;
  }
}));
const { handleHook, ingestAfterSessionEnd } = await import(module);
const outcome = handleHook(phase === "end" ? "SessionEnd" : "UserPromptSubmit", JSON.stringify({ session_id: id, cwd, prompt: "fixture" }), {stateDir, deliveryTicket: ticket});
if (!outcome.recorded) throw Error(JSON.stringify(outcome));
await ingestAfterSessionEnd(outcome, stateDir);
`;

test("a volume without hard links preserves a complete owned chain across worker death, concurrent retries, and forget", async () => {
  const f = fixture();
  const t = createHookDelivery(f.dir, f.id);
  const other = createHookDelivery(f.dir, f.id);
  const end = createHookDelivery(f.dir, f.id);
  const run = (ticket: string, phase: string) => Bun.spawn([process.execPath, "-e", noLinks, join(import.meta.dir, "../src/recorder/hook.ts"), f.stateDir, f.repo, f.id, ticket, phase], { stderr: "pipe", stdout: "ignore" });
  try {
    const killed = run(t.ticket, "kill");
    await killed.exited;
    expect(killed.signalCode).toBe("SIGKILL");
    const retries = [run(t.ticket, "retry"), run(other.ticket, "another"), run(t.ticket, "retry")];
    for (const child of retries) {
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stderr).text()).toBe("");
    }
    expect(await run(end.ticket, "end").exited).toBe(0);
    expect(existsSync(f.canonical)).toBe(false);
    expect(checkChain(readSpool(f.legacy).records)).toMatchObject({ status: "valid", count: 4 });
    const store = openStore(f.db);
    expect(getEventChain(store, f.id)).toHaveLength(4);
    expect(getRiskFlags(store, f.id).some((r) => r.category === "recorder-history-gap")).toBe(false);
    store.db.close();
    expect((await f.forget()).exitCode).toBe(0);
    expect(existsSync(f.legacy)).toBe(false);
    expect(await run(t.ticket, "retry").exited).not.toBe(0);
    expect(existsSync(f.canonical)).toBe(false);
  } finally { t.close(); other.close(); end.close(); }
});
