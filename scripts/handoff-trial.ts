import { copyFileSync, statSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type Verdict = "pass" | "block";
type Revision = "current" | "different" | "unknown";
type Answers = { passed: string[]; revision: Revision; next: string[] };
type Arm = "baseline" | "candidate";
type Case = {
  source: "real" | "fixture"; truth: Answers; expectedGate: Verdict;
  baseline: { report: string; gate: Verdict }; candidate: { report: string; gate: Verdict };
};
type Response = Answers & { case: number; seconds: number; openedTranscript: boolean };
const arms: Arm[] = ["baseline", "candidate"];
const reviewers = ["A", "B"] as const;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const insist = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
const gate = (value: unknown) => value === "pass" || value === "block";
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(s => typeof s === "string" && s.trim().length > 0) && new Set(value).size === value.length;
const valid = (a: Answers) => a && strings(a.passed) && strings(a.next) && ["current", "different", "unknown"].includes(a.revision);
const same = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item));
const armFor = (index: number, reviewer: number): Arm => arms[(index + reviewer) % 2]!;

function prepare(manifest: string, dir: string) {
  const cases: Case[] = read(manifest);
  insist(Array.isArray(cases) && cases.length > 0, "At least one case is required.");
  for (const c of cases) {
    insist(["real", "fixture"].includes(c.source) && valid(c.truth) && gate(c.expectedGate), "Invalid case, truth or policy expectation.");
    for (const arm of arms) insist(gate(c[arm]?.gate) && typeof c[arm]?.report === "string" && statSync(resolve(dirname(manifest), c[arm].report), { throwIfNoEntry: false })?.isFile(), "Each version needs a report and gate outcome.");
  }
  mkdirSync(dir, { mode: 0o700 }); // An existing trial is never overwritten.
  save(join(dir, "key.json"), cases.map(({ truth, source, expectedGate, baseline, candidate }) =>
    ({ truth, source, expectedGate, baseline: baseline.gate, candidate: candidate.gate })));
  for (const [r, reviewer] of reviewers.entries()) {
    const packet = join(dir, "reader-" + reviewer);
    mkdirSync(packet, { mode: 0o700 });
    cases.forEach((c, i) => copyFileSync(resolve(dirname(manifest), c[armFor(i, r)].report), join(packet, "case-" + (i + 1) + ".md")));
    save(join(packet, "answers.json"), cases.map((_, i) =>
      ({ case: i + 1, passed: null, revision: null, next: null, seconds: null, openedTranscript: null })));
  }
}

function score(dir: string) {
  const key = read(join(dir, "key.json")) as { truth: Answers; source: Case["source"]; expectedGate: Verdict; baseline: Verdict; candidate: Verdict }[];
  const metrics = () => ({ assigned: 0, answered: 0, correct: 0, transcriptOpens: 0, falsePass: 0, shouldBlock: 0, falseBlock: 0, shouldPass: 0, times: [] as number[] });
  const counts = { real: { baseline: metrics(), candidate: metrics() }, fixture: { baseline: metrics(), candidate: metrics() } };
  for (const [r, reviewer] of reviewers.entries()) {
    const rows = read(join(dir, "reader-" + reviewer, "answers.json")) as Response[];
    insist(Array.isArray(rows) && rows.length === key.length, "Expected one answer row per assigned case.");
    const ids = new Set(rows.map(row => row.case));
    insist(ids.size === key.length && rows.every(row => Number.isInteger(row.case) && row.case >= 1 && row.case <= key.length), "Invalid or duplicate case number.");
    for (const row of rows) {
      const i = row.case - 1, k = key[i]!, arm = armFor(i, r), m = counts[k.source][arm];
      m.assigned++;
      if (k.expectedGate === "block") { m.shouldBlock++; if (k[arm] === "pass") m.falsePass++; }
      else { m.shouldPass++; if (k[arm] === "block") m.falseBlock++; }
      if ([row.passed, row.revision, row.next, row.seconds, row.openedTranscript].every(x => x === null)) continue;
      insist(valid(row) && Number.isFinite(row.seconds) && row.seconds > 0 && typeof row.openedTranscript === "boolean", "Incomplete or invalid answer for case " + row.case);
      m.answered++;
      if (row.openedTranscript) m.transcriptOpens++;
      if (!row.openedTranscript && same(row.passed, k.truth.passed) && row.revision === k.truth.revision && same(row.next, k.truth.next)) m.correct++;
      m.times.push(row.seconds);
    }
  }
  return Object.entries(counts).flatMap(([source, group]) => arms.map(arm => {
    const { times, ...metrics } = group[arm];
    times.sort((a,b) => a-b);
    const mid = Math.floor(times.length / 2);
    const medianSeconds = !times.length ? null : times.length % 2 ? times[mid] : (times[mid-1]! + times[mid]!) / 2;
    return { source, arm, ...metrics, medianSeconds };
  }));
}

function coverage(registerPath: string, observedPath: string) {
  const register = read(registerPath) as { id: string; kind: string }[];
  const observed = read(observedPath) as { id: string; state: string; hookErrors: number }[];
  insist(Array.isArray(register) && Array.isArray(observed), "Expected two lists.");
  for (const list of [register, observed]) {
    insist(list.every(r => typeof r.id === "string" && r.id.trim()) && new Set(list.map(r => r.id)).size === list.length, "Each list needs distinct launch identifiers.");
  }
  insist(register.every(r => ["ordinary","prompted"].includes(r.kind)), "Invalid launch kind.");
  insist(observed.every(r => ["imported","interrupted","recovered"].includes(r.state) && Number.isSafeInteger(r.hookErrors) && r.hookErrors >= 0), "Invalid capture state.");
  const byId = new Map(observed.map(r => [r.id, r]));
  const ids = new Set(register.map(r => r.id));
  return { unmatchedCaptures: observed.filter(r => !ids.has(r.id)).length, groups: ["ordinary","prompted"].map(kind => {
    const launches = register.filter(r => r.kind === kind);
    const found = launches.flatMap(r => byId.get(r.id) ?? []);
    return { kind, expected: launches.length, missing: launches.length - found.length, imported: found.filter(r => r.state === "imported").length,
      interrupted: found.filter(r => r.state === "interrupted").length, recovered: found.filter(r => r.state === "recovered").length,
      hookErrors: found.reduce((n,r) => n + r.hookErrors, 0) };
  }) };
}

if (import.meta.main) {
  try {
    const [command, a, b] = process.argv.slice(2);
    if (command === "prepare" && a && b) prepare(a,b);
    else if (command === "score" && a) console.log(JSON.stringify(score(a), null, 2));
    else if (command === "coverage" && a && b) console.log(JSON.stringify(coverage(a,b), null, 2));
    else throw new Error("Use prepare MANIFEST NEW_DIR, score DIR, or coverage REGISTER OBSERVED.");
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
