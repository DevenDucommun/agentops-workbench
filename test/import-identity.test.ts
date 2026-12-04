import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { loadAdapterInput } from "../src/adapters";
import { analyzeSession } from "../src/analyzer";
import { defaultConfig } from "../src/config";
import { generateRepoJsonExport } from "../src/export";
import { parseForensicTextTranscript } from "../src/forensicText";
import { getGitChangesOrEmpty } from "../src/git";
import { parseJsonlTranscript } from "../src/parser";
import { getEvents, getSession, getSessionCommits, ingestTranscript, linkSessionCommit, listSessions, openStore } from "../src/store";

const bom = String.fromCharCode(0xfeff);

test("same-text fallback captures with byte-order markers keep their literal IDs across re-import", () => {
  const store = openStore(join(mkdtempSync(join(tmpdir(), "agentops-identity-")), "sessions.db"));
  try {
    const ids: string[] = [];
    for (const prefix of ["", bom, String.fromCharCode(0xfffe)]) {
      const session = parseForensicTextTranscript(`${prefix}note.txt`, "$ bun test\nexit code 0\n", defaultConfig);
      ids.push(ingestTranscript(store, session).sessionId);
      ingestTranscript(store, session);
    }
    expect(listSessions(store).map(session => session.id).sort()).toEqual(ids.sort());
    for (const id of ids) expect(getSession(store, id)?.id).toBe(id);
  } finally {
    store.db.close();
  }
});

test("re-import and git evidence preserve an explicit ID and a path starting with U+FEFF", () => {
  const store = openStore(join(mkdtempSync(join(tmpdir(), "agentops-identity-")), "sessions.db"));
  try {
    const id = bom + "session";
    const path = bom + "name";
    const transcript = parseJsonlTranscript("capture.jsonl", [
      JSON.stringify({ type: "session", id }),
      JSON.stringify({ type: "file_edit", status: "success", path })
    ].join("\n"));
    ingestTranscript(store, transcript);
    const event = getEvents(store, id)[0]!;
    linkSessionCommit(store, { sessionId: id, sha: "1234567", source: "tool", eventId: event.id, kind: null, branch: null });
    ingestTranscript(store, transcript);
    analyzeSession(store, id, defaultConfig);
    expect(getSession(store, "session")).toBeNull();
    expect(getEvents(store, "session")).toHaveLength(0);
    const citation = getSessionCommits(store, id)[0]!;
    expect(citation.eventId).toBe(getEvents(store, id)[0]!.id);
    expect(citation.sessionId).toBe(id);

    const changes = ["name", path].map(path => ({ path, status: "??", additions: null, deletions: null }));
    const exported = JSON.parse(generateRepoJsonExport(store, id, changes));
    expect(exported.git.observedChanges).toEqual([changes[1]]);
    expect(exported.git.unobservedChanges).toEqual([changes[0]]);
  } finally {
    store.db.close();
  }
});

test("invalid UTF-8 artifacts fail visibly while literal replacement and byte-order characters survive decoding", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agentops-encoding-")), "raw.log");
  for (const invalid of [0x80, 0x81]) {
    writeFileSync(path, Buffer.from([0x24, 0x20, invalid]));
    expect(() => loadAdapterInput(path)).toThrow(/Invalid UTF-8/);
  }
  const valid = bom + String.fromCharCode(0xfffd);
  writeFileSync(path, valid);
  expect(loadAdapterInput(path).content).toBe(valid);
});

test("a damaged HEAD fails Git-aware reports from the root and a nested directory", () => {
  const repo = mkdtempSync(join(tmpdir(), "agentops-damaged-head-"));
  expect(getGitChangesOrEmpty(repo)).toEqual([]);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
  writeFileSync(join(repo, ".git", "HEAD"), "invalid HEAD\n");
  const nested = join(repo, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "changed.txt"), "changed\n");
  for (const cwd of [repo, nested]) expect(() => getGitChangesOrEmpty(cwd)).toThrow(/Unable to read git state/);
});

test("Git discovery honors a ceiling reached through a symlink", () => {
  const temp = mkdtempSync(join(tmpdir(), "agentops-ceiling-"));
  const repo = join(temp, "repo");
  const alias = join(temp, "alias");
  mkdirSync(repo);
  symlinkSync(repo, alias);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
  const child = join(repo, "child");
  mkdirSync(child);
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = alias;
    expect(getGitChangesOrEmpty(child)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  }
});
