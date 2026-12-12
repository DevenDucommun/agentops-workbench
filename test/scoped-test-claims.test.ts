import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parseJsonlTranscript } from "../src/parser";
import { ingestTranscript, openStore } from "../src/store";
import { getDashboardSession } from "../src/dashboardData";
import { getClaimsLedger } from "../src/ledger";
import { evaluateQualityGate } from "../src/gate";
import { defaultConfig } from "../src/config";
import type { RawEvent } from "../src/types";

const command = "bun test test/math.test.ts";
const scoped = "Tests in `test/math.test.ts` passed.";
const declaration = ["```agentops-claims", JSON.stringify([{ kind: "test", command }]), "```"].join("\n");
const pass = { type: "command", command, exitCode: 0, status: "completed" };

function audit(events: RawEvent[], content: string) {
  const store = openStore(join(mkdtempSync(join(tmpdir(), "scoped-claim-")), "session.db"));
  try {
    const transcript = [{ type: "session", id: "scoped" }, ...events, { type: "final_response", content }];
    const input = transcript.map(event => JSON.stringify({ schemaVersion: "agentops.event.v1", ...event })).join("\n");
    ingestTranscript(store, parseJsonlTranscript("session.jsonl", input), defaultConfig);
    const config = { ...defaultConfig, gates: { ...defaultConfig.gates, requiredPassingChecks: ["test" as const] } };
    return {
      decision: getDashboardSession(store, "scoped", defaultConfig)!.decision,
      claims: getClaimsLedger(store, "scoped").claims.map(claim => [claim.label, claim.verdict]),
      required: evaluateQualityGate(store, "scoped", config).checks.find(check => check.id === "required-pass:test")?.status
    };
  } finally {
    store.db.close();
  }
}

test("scoped prose and manifests cite only the named run without satisfying a full-suite requirement", () => {
  for (const content of [scoped, declaration]) {
    const result = audit([pass], content);
    expect(result.claims).toEqual([["tests in test/math.test.ts", "supported"]]);
    expect(result.required).toBe("failed");
    expect(audit([pass], content + "\nAll tests passed.").claims).toContainEqual(["test", "unverified"]);
  }
});

test("a declaration cannot substitute for observed, fresh, successful execution", () => {
  for (const events of [[], [{ ...pass, provenance: "inferred" }], [{ ...pass, exitCode: undefined }], [{ ...pass, command: "bun test test/other.test.ts" }]]) {
    expect(audit(events, declaration).claims).toContainEqual(["tests in test/math.test.ts", "unsupported"]);
  }
  expect(audit([{ ...pass, exitCode: 1 }], scoped).claims[0]?.[1]).toBe("contradicted");
  expect(audit([pass, { type: "file_edit", path: "src/math.ts", operation: "edit" }], scoped).claims[0]?.[1]).toBe("stale");
});

test("a scoped pass preserves the dashboard warning for a failed full suite in either order", () => {
  const fullFailure = { ...pass, command: "bun test", exitCode: 1, status: "failed" };
  for (const events of [[pass, fullFailure], [fullFailure, pass]]) {
    const { decision } = audit(events, scoped);
    expect(decision.mergeReadiness.status).toBe("needs-review");
    expect(decision.evidence).toContainEqual(expect.objectContaining({ label: "Full test suite", status: "failed", claimed: false }));
    expect(decision.evidence).toContainEqual(expect.objectContaining({ label: "tests in test/math.test.ts", status: "verified" }));
  }
});

test("a scoped claim cannot hide unrelated failed checks or promote final success", () => {
  for (const command of ["bun test test/other.test.ts", "bun test test/", "bun test --coverage", "npm test"]) {
    const failed = { ...pass, command, exitCode: 1, status: "failed" };
    for (const events of [[pass, failed], [failed, pass], [failed, pass, { ...pass, command: "bun test test/third.test.ts" }]]) {
      const { decision } = audit(events, scoped);
      expect(decision.mergeReadiness.status).toBe("needs-review");
      expect(decision.evidence).toContainEqual(expect.objectContaining({ command, status: "failed" }));
      expect(decision.evidence).toContainEqual(expect.objectContaining({ id: "final-success", status: "failed" }));
    }
  }
  const again = { ...pass, command: "bun test test/other.test.ts" };
  expect(audit([pass, { ...again, exitCode: 2 }, again], scoped).decision.mergeReadiness.status).toBe("ready");
});
