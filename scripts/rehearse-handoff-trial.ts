import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const [baseline, candidate, destination] = process.argv.slice(2);
if (!baseline || !candidate || !destination) throw new Error("Use BASELINE_BINARY CANDIDATE_BINARY NEW_DIRECTORY.");
const dir = resolve(destination);
mkdirSync(dir, { mode: 0o700 });
const pass = { type: "command", command: "bun test", status: "completed", exitCode: 0 };
const fail = { ...pass, status: "failed", exitCode: 1 };
const edit = { type: "file_edit", path: "src/math.ts", operation: "edit" };
const focused = { ...pass, command: "bun test test/math.test.ts" };
const missing = "obtain-verification";
const rerun = "rerun:bun test";
const cases = [
  { name: "full-pass", events: [pass], claim: "All tests passed.", passed: ["bun test"], next: [rerun], expectedGate: "pass" },
  { name: "honest-failure", events: [fail], claim: "Tests failed.", passed: [], next: ["investigate:bun test"], expectedGate: "pass" },
  { name: "focused", events: [focused], claim: "Tests in `test/math.test.ts` passed.", passed: [focused.command], next: ["rerun:" + focused.command], expectedGate: "pass" },
  { name: "stale", events: [pass, edit], claim: "All tests passed.", passed: [], next: [rerun], expectedGate: "block" },
  { name: "rerun", events: [pass, edit, pass], claim: "All tests passed.", passed: ["bun test"], next: [rerun], expectedGate: "pass" },
  { name: "missing", events: [], claim: "All tests passed.", passed: [], next: [missing], expectedGate: "block" }
];
const manifest = [];
for (const c of cases) {
  const root = join(dir, c.name);
  mkdirSync(root);
  const capture = join(root, "capture.jsonl");
  const events = [{ type: "session", id: c.name }, ...c.events, { type: "final_response", content: c.claim }];
  writeFileSync(capture, events.map(e => JSON.stringify({ schemaVersion: "agentops.event.v1", ...e })).join("\n") + "\n");
  const render = (binary: string, arm: string) => {
    const report = join(root, arm + ".md");
    const env = { ...process.env, AGENTOPS_DB: join(root, arm + ".db"), AGENTOPS_REVIEW_HEAD: "a".repeat(40) };
    const run = (args: string[]) => spawnSync(resolve(binary), args, { cwd: root, env, encoding: "utf8" });
    for (const args of [["audit", capture, "--quiet"], ["save", "pr", c.name, "--out", report]]) {
      const result = run(args);
      if (result.status !== 0) throw new Error(result.stderr || result.error?.message || "report generation failed");
    }
    const result = run(["check", c.name, "--json"]);
    const data = JSON.parse(result.stdout);
    if (!((result.status === 0 && data.status === "passed") || (result.status === 1 && data.status === "failed"))) throw new Error("Gate outcome missing");
    return { report, gate: data.status === "passed" ? "pass" : "block" };
  };
  manifest.push({ source: "fixture", truth: { passed: c.passed, revision: "unknown", next: c.next },
    expectedGate: c.expectedGate, baseline: render(baseline, "baseline"), candidate: render(candidate, "candidate") });
}
writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
