import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("trial pairs versions, scores independent answers and distinguishes missing launches", () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-trial-"));
  const file = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const exec = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/handoff-trial.ts"), ...args], { cwd: dir });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const truth = { passed: ["bun test"], revision: "current", next: [] };
  file("old.md", "original"); file("new.md", "candidate");
  const c = { source: "fixture", truth, expectedGate: "pass", baseline: { report: "old.md", gate: "block" }, candidate: { report: "new.md", gate: "pass" } };
  file("cases.json", [c, c]);
  exec("prepare", "cases.json", "study");
  expect(readFileSync(join(dir, "study/reader-A/case-1.md"), "utf8")).toContain("original");
  expect(readFileSync(join(dir, "study/reader-B/case-1.md"), "utf8")).toContain("candidate");
  file("study/reader-A/answers.json", [1, 2].map(n => ({ case: n, ...truth, seconds: 20, openedTranscript: n === 1 })));
  const scores = JSON.parse(exec("score", "study"));
  expect(scores.find((s: { source: string; arm: string }) => s.source === "fixture" && s.arm === "baseline")).toMatchObject({ answered: 1, correct: 0, falseBlock: 2 });
  expect(scores.find((s: { source: string; arm: string }) => s.source === "fixture" && s.arm === "candidate")).toMatchObject({ answered: 1, correct: 1, medianSeconds: 20 });
  file("register.json", [{ id: "a", kind: "ordinary" }, { id: "b", kind: "ordinary" }, { id: "c", kind: "prompted" }]);
  file("observed.json", [{ id: "a", state: "imported", hookErrors: 0 }, { id: "c", state: "recovered", hookErrors: 1 }]);
  expect(JSON.parse(exec("coverage", "register.json", "observed.json")).groups).toMatchObject([{ expected: 2, missing: 1 }, { expected: 1, recovered: 1, hookErrors: 1 }]);
});
