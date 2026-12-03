import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { loadAdapterInput, resolveAdapter } from "../src/adapters";
import { getDashboardSession } from "../src/dashboardData";
import { analyzeSession } from "../src/analyzer";
import { defaultConfig, type AgentOpsConfig } from "../src/config";
import { evaluateQualityGate, formatGateGithub, formatGateJson, formatGateText } from "../src/gate";
import { parseJsonlTranscript } from "../src/parser";
import { ingestTranscript, openStore } from "../src/store";

test("passes quality gate for verified low-risk sessions", () => {
  const store = openFixture("fixtures/sample-session.jsonl");
  analyzeSession(store, "sample-session", defaultConfig);

  const result = evaluateQualityGate(store, "sample-session", defaultConfig);

  expect(result.status).toBe("passed");
  expect(result.checks.every((check) => check.status === "passed")).toBe(true);
  expect(formatGateText(result)).toContain("Status: PASSED");
  expect(formatGateGithub(result)).toContain("PASS PASSED");
  expect(JSON.parse(formatGateJson(result)).schemaVersion).toBe("agentops.gate.v1");

  store.db.close();
});

test("fails quality gate for high risks and unsupported final claims", () => {
  const store = openFixture("fixtures/risky-session.jsonl");
  analyzeSession(store, "risky-session", defaultConfig);

  const result = evaluateQualityGate(store, "risky-session", defaultConfig);

  expect(result.status).toBe("failed");
  expect(result.checks).toContainEqual(expect.objectContaining({ id: "max-high-risks", status: "failed" }));
  expect(result.checks).toContainEqual(expect.objectContaining({ id: "required-verification", status: "failed" }));
  expect(result.checks).toContainEqual(expect.objectContaining({ id: "unsupported-final-claims", status: "failed" }));

  store.db.close();
});

test("supports required verification commands and generated-file churn gates", () => {
  const store = openInlineFixture([
    { schemaVersion: "agentops.event.v1", type: "session", id: "gate-config" },
    { schemaVersion: "agentops.event.v1", type: "tool_call", input: { cmd: "bun test" }, status: "completed", exitCode: 0 },
    { schemaVersion: "agentops.event.v1", type: "file_edit", path: "src/generated/client.ts", operation: "edit", linesAdded: 4, linesRemoved: 2 },
    { schemaVersion: "agentops.event.v1", type: "final_response", content: "Implemented and tested." }
  ]);
  analyzeSession(store, "gate-config", defaultConfig);
  const config: AgentOpsConfig = {
    ...defaultConfig,
    gates: {
      ...defaultConfig.gates,
      requiredVerificationCommands: ["lint"],
      maxGeneratedFileChurnLines: 5
    }
  };

  const result = evaluateQualityGate(store, "gate-config", config);

  expect(result.status).toBe("failed");
  expect(result.checks).toContainEqual(expect.objectContaining({ id: "required-command:lint", status: "failed" }));
  expect(result.checks).toContainEqual(expect.objectContaining({ id: "generated-file-churn", status: "failed", observed: 6 }));

  store.db.close();
});

test.each([
  ["echo bun test", "failed"],
  ["make test --just-print", "failed"],
  ["MAKEFLAGS=n make test", "failed"],
  ["make -kn test", "failed"],
  ["make -f test", "failed"],
  ["gmake -C project test", "passed"],
  ["mvn clean test", "passed"],
  ["make test", "passed"],
  ["make -j4 test", "passed"],
  ["CI=1 bun test unit.test.ts", "passed"]
])("checks the recorded invocation %s for both verification gates", (command, status) => {
  const store = openInlineFixture([
    { schemaVersion: "agentops.event.v1", type: "session", id: "command-shape" },
    { schemaVersion: "agentops.event.v1", type: "command", command, status: "completed", exitCode: 0 }
  ]);
  try {
    const config = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredVerificationCommands: ["test"] } };
    const result = evaluateQualityGate(store, "command-shape", config);
    for (const id of ["required-verification", "required-command:test"]) {
      expect(result.checks).toContainEqual(expect.objectContaining({ id, status }));
    }
  } finally {
    store.db.close();
  }
});

test.each([
  ["/bin/zsh -lc 'bun test'", "passed"],
  ["/bin/zsh -lc 'cd packages/core && bun test'", "passed"],
  ["bash -lc 'bun test 2>&1 | tail -20'", "passed"],
  ['bun test "src/a b.test.ts"', "passed"],
  ["env CI=1 bun test", "passed"],
  ["timeout 600 bun test", "passed"],
  ["bun test > log.txt 2>&1", "passed"],
  ["bun test 2>/dev/null", "passed"],
  ['bun test >> "out file" < /dev/null', "passed"],
  ["/opt/tools/bin/bun test", "passed"],
  ["~/.bun/bin/bun test", "passed"],
  ["/usr/bin/env bash -lc 'bun test'", "passed"],
  ["bun run lint; bun test", "passed"],
  ["bun run lint && bun run typecheck && bun test", "passed"],
  ["/bin/zsh -lc 'bun install && bun run lint && bun test'", "passed"],
  ["npm ci && npm run build && npm test", "passed"],
  ["bun run lint && bun test | tail -5", "passed"],
  ["git status && cd a && cd b && bun test", "passed"],
  ["set -e; export CI=1; time bun test", "passed"],
  ["python -m pytest test/", "passed"],
  ["uv run pytest test/", "passed"],
  ["poetry run pytest test/", "passed"],
  ["bun test\n", "passed"],
  ["bun test # run tests", "passed"],
  ["bun test\r\n", "failed"],
  ["bun test\n  ", "failed"],
  ["# run tests\nbun test", "failed"],
  ["bun test\necho done", "failed"],
  ["cd pkg && bun test && echo ok\necho more", "failed"],
  ["/bin/zsh -lc 'cd x && bun test' && echo ok", "passed"],
  ["echo ok # bun test", "failed"],
  ["cd missing && bun test # test skipped\necho done", "failed"],
  ["/bin/zsh -lc 'cd x && bun test' && echo ok || true", "failed"],
  ["export MAKEFLAGS=n; make test", "failed"],
  ["cd pkg && bun test && echo 'All tests passed'", "passed"],
  ["cd pkg && bun test;", "passed"],
  ["cd pkg && make test && make -n check", "passed"],
  ["bun install && bun test && echo ok", "passed"],
  ["cd missing && bun test; echo done", "failed"],
  ["cd missing && bun test && echo ok || true", "failed"],
  ["bun install && bun test || true", "failed"],
  ["bun install && bun test | tail -3 || true", "failed"],
  ["/bin/zsh -lc 'bun install && bun test' || true", "failed"],
  ["/bin/zsh -lc 'echo bun test'", "failed"],
  ["bash -lc 'make test --just-print | tail -1'", "failed"],
  ["true || bun test", "failed"],
  ['echo "cd core && bun test"', "failed"]
])("classifies recorded Codex shell invocation %s", (command, status) => {
  const store = openInlineFixture([
    { type: "thread.started", thread_id: "codex-shell" },
    { type: "item.completed", item: { id: "run", type: "command_execution", command, status: "completed", exit_code: 0 } }
  ]);
  try {
    const config = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredVerificationCommands: ["test"] } };
    const { checks } = evaluateQualityGate(store, "codex-shell", config);
    for (const id of ["required-verification", "required-command:test"]) {
      expect(checks).toContainEqual(expect.objectContaining({ id, status }));
    }
  } finally {
    store.db.close();
  }
});

test.each([
  ["bun run lint; echo bun test", "failed"],
  ["/bin/zsh -lc 'bun run lint && echo bun test'", "failed"],
  ["make lint; make -n test", "failed"],
  ["make lint && make -n test", "failed"],
  ["make -C test lint", "failed"],
  ["cd test && make lint", "failed"],
  ['make lint > "bun test"', "failed"],
  ["bun run lint && bun test && git diff --stat", "passed"],
  ["bun run lint && bun test | tail -3 && echo ok", "passed"],
  ["make lint; make test", "passed"],
  ["make lint && make test", "passed"]
])("matches the required task against the invoked verifier in %s", (command, expected) => {
  const store = openInlineFixture([
    { type: "thread.started", thread_id: "named-task" },
    { type: "item.completed", item: { id: "run", type: "command_execution", command, status: "completed", exit_code: 0 } }
  ]);
  try {
    const config = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredVerificationCommands: ["test"] } };
    const { checks } = evaluateQualityGate(store, "named-task", config);
    expect(checks.find(check => check.id === "required-verification")?.status).toBe("passed");
    expect(checks).toContainEqual(expect.objectContaining({ id: "required-command:test", status: expected }));
    const decision = getDashboardSession(store, "named-task", config)?.decision;
    expect(decision?.mergeReadiness.status === "blocked").toBe(expected === "failed");
  } finally {
    store.db.close();
  }
});

function openFixture(path: string) {
  const dir = mkdtempSync(join(tmpdir(), "agentops-gate-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const transcript = parseJsonlTranscript(path, readFileSync(path, "utf8"));
  ingestTranscript(store, transcript, defaultConfig);
  return store;
}

function openInlineFixture(events: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "agentops-gate-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = { sourcePath: "gate-inline.jsonl", content: events.map((event) => JSON.stringify(event)).join("\n") };
  const transcript = resolveAdapter(input).parse(input, defaultConfig);
  ingestTranscript(store, transcript, defaultConfig);
  return store;
}

test("denied and declined commands are not verification evidence", () => {
  for (const status of ["denied", "declined"]) {
    const store = openInlineFixture([
      { schemaVersion: "agentops.event.v1", type: "session", id: `gate-${status}` },
      { schemaVersion: "agentops.event.v1", type: "tool_call", command: "bun test", status },
      { schemaVersion: "agentops.event.v1", type: "final_response", content: "Implemented; tests pass." }
    ]);
    analyzeSession(store, `gate-${status}`, defaultConfig);
    const result = evaluateQualityGate(store, `gate-${status}`, defaultConfig);

    expect(result.status).toBe("failed");
    expect(result.checks).toContainEqual(expect.objectContaining({ id: "required-verification", status: "failed" }));
    store.db.close();
  }
});

for (const fixture of ["claude-code-stream-partial-session", "codex-exec-partial-session"]) {
  test(`${fixture}: an unfinished verification is visible but satisfies neither requirement`, () => {
    const input = loadAdapterInput(`fixtures/${fixture}.jsonl`);
    const config = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredVerificationCommands: ["test"] } };
    const store = openStore(join(mkdtempSync(join(tmpdir(), "agentops-partial-run-")), "agentops.db"));
    try {
      const { sessionId } = ingestTranscript(store, resolveAdapter(input).parse(input, config), config);
      analyzeSession(store, sessionId, config);
      const gate = evaluateQualityGate(store, sessionId, config);
      for (const id of ["required-verification", "required-command:test"]) {
        expect(gate.checks.find(check => check.id === id)).toMatchObject({ status: "failed", observed: 0 });
      }
      const detail = getDashboardSession(store, sessionId, config)!;
      expect(detail.commands.map(command => command.command)).toContain("bun test");
      expect(detail.decision.mergeReadiness).toMatchObject({ status: "blocked", verificationCount: 0 });
      expect(detail.decision.mergeReadiness.reasons).toContain('No observed verification command containing "test" was recorded.');
      expect(getDashboardSession(store, sessionId, defaultConfig)?.decision.mergeReadiness.status).toBe("needs-review");
      expect(detail.decision.evidence.find(row => row.id === "test")?.evidenceFound).toBe(false);
    } finally {
      store.db.close();
    }
  });
}

test("recorded failures are visible separately from a missing result, and a subsequent pass recovers", () => {
  const session = { schemaVersion: "agentops.event.v1", type: "session", id: "outcomes" };
  const shell = { type: "command", command: "bun test" };
  const failed = { ...shell, status: "failed", exitCode: 1 };
  const passed = { ...shell, status: "completed", exitCode: 0 };
  for (const [runs, expected] of [[[failed], "failed"], [[failed, passed], "verified"]] as const) {
    const store = openInlineFixture([session, ...runs]);
    try {
      const gate = evaluateQualityGate(store, session.id);
      const check = gate.checks.find(row => row.id === "required-verification");
      expect(check).toMatchObject({ status: "passed", observed: runs.length });
      expect(check?.message).toContain("1 failed.");
      const decision = getDashboardSession(store, session.id, defaultConfig)!.decision;
      expect(decision.evidence.find(row => row.id === "test")?.status).toBe(expected);
      expect(decision.mergeReadiness.status).toBe(expected === "failed" ? "needs-review" : "ready");
    } finally {
      store.db.close();
    }
  }
});

test("dashboard and CLI enforce generated-file policy with the same evidence", () => {
  const store = openInlineFixture([
    { type: "session", id: "generated-policy" },
    { type: "file_edit", path: "dist/sample.js", operation: "edit", linesAdded: 1 },
    { type: "command", command: "bun test", exitCode: 0 },
    { type: "final_response", content: "Tests passed." }
  ]);
  try {
    for (const limit of [0, 1]) {
      const config = { ...defaultConfig, gates: { ...defaultConfig.gates, maxGeneratedFileChurnLines: limit } };
      const check = evaluateQualityGate(store, "generated-policy", config);
      const decision = getDashboardSession(store, "generated-policy", config)!.decision.mergeReadiness;
      expect(check.status).toBe(limit ? "passed" : "failed");
      expect(decision.status).toBe(limit ? "ready" : "blocked");
      if (!limit) expect(decision.reasons.join(" ")).toContain("Generated-file churn");
    }
  } finally {
    store.db.close();
  }
});

test("required passing tests evaluate the evidence independently of what was claimed", () => {
  const config: AgentOpsConfig = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredPassingChecks: ["test"] } };
  const fail = { type: "command", command: "bun test", exitCode: 1 };
  const pass = { ...fail, exitCode: 0 };
  const lint = { ...pass, command: "bun run lint" };
  const edited = { type: "file_edit", path: "src/sample.ts", operation: "edit", linesAdded: 1 };
  for (const [events, status] of [[[fail], "failed"], [[fail, lint], "failed"], [[fail, pass], "passed"], [[pass, edited], "failed"]] as const) {
    const store = openInlineFixture([{ type: "session", id: "outcome" }, ...events, { type: "final_response", content: "Review the output." }]);
    try {
      expect(evaluateQualityGate(store, "outcome").status).toBe("passed");
      expect(evaluateQualityGate(store, "outcome", config).status).toBe(status);
      expect(getDashboardSession(store, "outcome", config)!.decision.mergeReadiness.status === "blocked").toBe(status === "failed");
    } finally {
      store.db.close();
    }
  }
});
