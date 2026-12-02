import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, test } from "bun:test";
import { COMPILE_FLAGS } from "../scripts/compile-flags";

// #157: agentops must never load `.env` from its working directory. A compiled
// Bun binary does by default, and listing a large directory for `.env` files
// cost ~30 ms per hook call. A repository's `.env` also must not configure it.
const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "agentops-dotenv-"));
const repo = join(dir, "repo");
const fromDotenv = join(dir, "state-from-dotenv");
const state = join(dir, "state");

function compile(name: string, flags: readonly string[]): string {
  const out = join(dir, name);
  const build = Bun.spawnSync(["bun", "build", "--compile", ...flags, join(root, "src", "main.ts"), "--outfile", out], { stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  return out;
}

function stateDirReported(cmd: string[]): string {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: state };
  const run = Bun.spawnSync([...cmd, "recorder", "status"], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  const line = run.stdout.toString().split("\n").find((l) => l.startsWith("State directory:"));
  if (!line) throw new Error(`no state directory line:\n${run.stdout}${run.stderr}`);
  return line;
}

let release = "";
let defaults = "";
beforeAll(() => {
  mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  writeFileSync(join(repo, ".env"), `AGENTOPS_STATE_DIR=${fromDotenv}\n`);
  release = compile("agentops", COMPILE_FLAGS);
  defaults = compile("agentops-default", []);
}, 60_000);

test("control: a compiled binary with Bun's defaults loads .env from its working directory", () => {
  expect(stateDirReported([defaults])).toContain(fromDotenv);
});

test("the release build ignores .env in its working directory", () => {
  const line = stateDirReported([release]);
  expect(line).not.toContain(fromDotenv);
  expect(line).toContain(join(state, "agentops"));
});

test("bin/agentops (run from source) ignores .env in its working directory", () => {
  const line = stateDirReported([join(root, "bin", "agentops")]);
  expect(line).not.toContain(fromDotenv);
  expect(line).toContain(join(state, "agentops"));
});
