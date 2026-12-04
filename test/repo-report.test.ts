import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { analyzeSession } from "../src/analyzer";
import { defaultConfig } from "../src/config";
import { parseJsonlTranscript } from "../src/parser";
import { generateGithubRepoComment, generateMarkdownRepoReport } from "../src/report";
import { ingestTranscript, openStore } from "../src/store";

test("generates repo report with observed and unobserved git changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-repo-report-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const transcript = parseJsonlTranscript("fixtures/sample-session.jsonl", readFileSync("fixtures/sample-session.jsonl", "utf8"));
  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "sample-session", defaultConfig);

  const report = generateMarkdownRepoReport(
    store,
    "sample-session",
    [
      { path: "src/server.ts", status: "M", additions: 4, deletions: 0 },
      { path: "docs/new-note.md", status: "??", additions: null, deletions: null }
    ],
    defaultConfig
  );

  expect(report).toContain("# AgentOps Repo Report");
  expect(report).toContain("Git Files Observed In Session | 1");
  expect(report).toContain("Git Files Not Observed In Session | 1");
  expect(report).toContain("`src/server.ts`");
  expect(report).toContain("`docs/new-note.md`");
  expect(report).toContain("`test/server.test.ts` - edit");

  store.db.close();
});

test("generates GitHub-ready repo comment without posting", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-repo-report-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const transcript = parseJsonlTranscript("fixtures/risky-session.jsonl", readFileSync("fixtures/risky-session.jsonl", "utf8"));
  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "risky-session", defaultConfig);

  const report = generateGithubRepoComment(
    store,
    "risky-session",
    [{ path: "deploy/production.yaml", status: "M", additions: 600, deletions: 25 }],
    defaultConfig
  );

  expect(report).toContain("## AgentOps Workbench Report");
  expect(report).toContain("**Status:** High-risk findings present");
  expect(report).toContain("## AgentOps Quality Gate");
  expect(report).toContain("FAIL FAILED");
  expect(report).toContain("#### High Severity");
  expect(report).toContain("#### Medium Severity");
  expect(report).toContain("Generated locally by AgentOps Workbench");
  expect(report).toContain("<details><summary>Commands run</summary>");

  store.db.close();
});

test("PR Markdown identifies matching paths and shows each command's own outcome", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-pr-evidence-"));
  const store = openStore(join(dir, "agentops.db"));
  try {
    const path = "src/add`one.ts";
    const events = [
      { type: "session", id: "pr-evidence" },
      { type: "file_edit", path, operation: "edit" },
      { type: "tool_call", toolName: "Bash", command: "bun test", status: "failed", exitCode: 2 },
      { type: "tool_call", toolName: "Bash", command: "bun test", status: "completed", exitCode: 0 },
      { type: "tool_call", toolName: "Bash", command: "git status", status: "completed" },
      { type: "tool_call", toolName: "Bash", command: "bun test inferred", status: "completed", exitCode: 0, provenance: "inferred" }
    ];
    const transcript = parseJsonlTranscript("synthetic.jsonl", events.map(event => JSON.stringify({
      schemaVersion: "agentops.event.v1", ...event
    })).join("\n"));
    ingestTranscript(store, transcript, defaultConfig);
    const changedPaths = [path, "docs/name\nwith newline.md", " lead.ts", '" lead.ts"'].map(path => ({
      path, status: "M", additions: null, deletions: null
    }));
    const report = generateGithubRepoComment(store, "pr-evidence", changedPaths);
    expect(report).toContain("### Git Changes Observed In Session\n\n- ``src/add`one.ts``");
    expect(report).toContain('### Git Changes Not Observed In Session\n\n- `"docs/name\\nwith newline.md"`');
    for (const name of [" lead.ts", '" lead.ts"']) {
      expect(report).toContain("- `" + JSON.stringify(name) + "`\n");
    }
    const verification = report.split("### Verification\n\n")[1]!.split("\n\n")[0]!;
    const history = report.split("<summary>Commands run</summary>\n\n")[1]!.split("</details>")[0]!;
    for (const section of [verification, history]) {
      expect(section).toContain("- `bun test` - failed, exit 2\n- `bun test` - completed, exit 0");
      expect(section).toContain("- `bun test inferred` - inferred, exit 0");
    }
    expect(history).toContain("- `git status` - completed, exit code not recorded");
    expect(verification).not.toContain("git status");
  } finally {
    store.db.close();
  }
});

test("PR Markdown counts identical privacy notices and retains the stored flag total", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-pr-evidence-"));
  const store = openStore(join(dir, "agentops.db"));
  try {
    const transcript = parseJsonlTranscript("fixtures/sample-session.jsonl", readFileSync("fixtures/sample-session.jsonl", "utf8"));
    ingestTranscript(store, transcript, defaultConfig);
    const insert = store.db.query("INSERT INTO risk_flags (session_id, severity, category, message) VALUES ('sample-session', ?, ?, ?)");
    for (const severity of ["medium", "medium", "low"]) insert.run(severity, "privacy-redaction", "Redacted output.");
    insert.run("medium", "privacy-redaction", "Redacted event.");
    insert.run("high", "secret-redaction", "Redacted credential.");
    const report = generateGithubRepoComment(store, "sample-session", []);
    expect(report).toContain("| Risk flags | 5 |");
    expect(report).toContain("#### Medium Severity\n\n- **privacy-redaction**: Redacted output. (2 occurrences)\n- **privacy-redaction**: Redacted event.");
    expect(report).toContain("#### Low Severity\n\n- **privacy-redaction**: Redacted output.");
    expect(report).toContain("#### High Severity\n\n- **secret-redaction**: Redacted credential.");
  } finally {
    store.db.close();
  }
});
