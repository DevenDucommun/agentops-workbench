import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { analyzeSession } from "../src/analyzer";
import { loadAdapterInput, resolveAdapter } from "../src/adapters";
import { defaultConfig } from "../src/config";
import { parseJsonlTranscript } from "../src/parser";
import { generateMarkdownReport } from "../src/report";
import { getCommands, getEvents, getUsageSummary, ingestTranscript, openStore } from "../src/store";

test("ingests a session and generates a markdown report", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const fixture = readFileSync("fixtures/sample-session.jsonl", "utf8");
  const transcript = parseJsonlTranscript("fixtures/sample-session.jsonl", fixture);
  const result = ingestTranscript(store, transcript);
  analyzeSession(store, result.sessionId, defaultConfig);

  const report = generateMarkdownReport(store, "sample-session");
  expect(report).toContain("# AgentOps Session Report");
  expect(report).toContain("`bun test`");
  expect(report).toContain("No risk flags detected");
  expect(report).toContain("Implemented the /health endpoint");
  expect(report).not.toContain("## Usage");

  store.db.close();
});

test("flags unsupported success claims", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const transcript = parseJsonlTranscript(
    "unsupported.jsonl",
    [
      JSON.stringify({ type: "session", id: "unsupported" }),
      JSON.stringify({ type: "file_edit", path: ".env", operation: "edit", linesAdded: 1, linesRemoved: 0 }),
      JSON.stringify({ type: "final_response", content: "Completed successfully." })
    ].join("\n")
  );
  ingestTranscript(store, transcript);
  analyzeSession(store, "unsupported", defaultConfig);

  const report = generateMarkdownReport(store, "unsupported");
  expect(report).toContain("sensitive-file");
  expect(report).toContain("unsupported-success-claim");
  expect(report).toContain("### High Severity");
  expect(report).toContain("### Medium Severity");

  store.db.close();
});

test("stores hashes but not raw payloads by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const syntheticEmail = `user${"@"}example.test`;
  const syntheticLocalPath = `/${"Users"}/example/project`;
  const transcript = parseJsonlTranscript(
    "privacy.jsonl",
    [
      JSON.stringify({ schemaVersion: "agentops.event.v1", type: "session", id: "privacy" }),
      JSON.stringify({
        schemaVersion: "agentops.event.v1",
        type: "tool_call",
        input: { cmd: "echo hello" },
        output: `Contact ${syntheticEmail} from ${syntheticLocalPath}`
      })
    ].join("\n")
  );

  ingestTranscript(store, transcript, defaultConfig);

  const events = getEvents(store, "privacy");
  const commands = getCommands(store, "privacy");

  expect(events[0]?.rawJson).toBe("");
  expect(events[0]?.rawPayloadHash).toHaveLength(64);
  expect(commands[0]?.output).toContain("[REDACTED:email]");
  expect(commands[0]?.output).toContain("[REDACTED:local-path]");

  store.db.close();
});

test("can retain redacted raw payloads when configured", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const syntheticEmail = `user${"@"}example.test`;
  const config = {
    ...defaultConfig,
    privacy: {
      ...defaultConfig.privacy,
      storeRawPayload: true
    }
  };
  const transcript = parseJsonlTranscript(
    "raw.jsonl",
    [
      JSON.stringify({ schemaVersion: "agentops.event.v1", type: "session", id: "raw" }),
      JSON.stringify({
        schemaVersion: "agentops.event.v1",
        type: "message",
        content: `Email ${syntheticEmail}`
      })
    ].join("\n"),
    { config }
  );

  ingestTranscript(store, transcript, config);

  const events = getEvents(store, "raw");
  expect(events[0]?.rawJson).toContain("[REDACTED:email]");
  expect(events[0]?.rawJson).not.toContain(syntheticEmail);

  store.db.close();
});

test("redacts credential-like and local-environment data in retained payloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const syntheticEmail = `operator${"@"}example.test`;
  const syntheticLocalPath = `/${"Users"}/example/.codex/auth.json`;
  const syntheticAwsKey = `AKIA${"1234567890ABCDEF"}`;
  const syntheticOpenAiKey = `sk-${"abcdefghijklmnopqrstuvwxyz123456"}`;
  const syntheticGithubToken = `ghp_${"abcdefghijklmnopqrstuvwxyz123456"}`;
  const syntheticSlackToken = `xoxb-${"1234567890-abcdefghijklmnop"}`;
  const syntheticPrivateKey = `-----BEGIN ${"OPENSSH "}PRIVATE KEY-----\nsynthetic\n-----END ${"OPENSSH "}PRIVATE KEY-----`;
  const config = {
    ...defaultConfig,
    privacy: {
      ...defaultConfig.privacy,
      storeRawPayload: true
    }
  };
  const transcript = parseJsonlTranscript(
    "redaction-fixture.jsonl",
    [
      JSON.stringify({ schemaVersion: "agentops.event.v1", type: "session", id: "redaction-fixture" }),
      JSON.stringify({
        schemaVersion: "agentops.event.v1",
        type: "tool_call",
        input: {
          cmd: "printenv",
          nested: {
            owner: syntheticEmail,
            authPath: syntheticLocalPath,
            apiKey: syntheticOpenAiKey
          }
        },
        output: [syntheticAwsKey, syntheticGithubToken, syntheticSlackToken, syntheticPrivateKey].join("\n")
      })
    ].join("\n"),
    { config }
  );

  ingestTranscript(store, transcript, config);

  const rawPayloads = getEvents(store, "redaction-fixture").map((event) => event.rawJson).join("\n");
  const commandOutput = getCommands(store, "redaction-fixture")[0]?.output ?? "";

  for (const sensitiveValue of [
    syntheticEmail,
    syntheticLocalPath,
    syntheticAwsKey,
    syntheticOpenAiKey,
    syntheticGithubToken,
    syntheticSlackToken,
    syntheticPrivateKey
  ]) {
    expect(rawPayloads).not.toContain(sensitiveValue);
    expect(commandOutput).not.toContain(sensitiveValue);
  }
  expect(rawPayloads).toContain("[REDACTED:email]");
  expect(rawPayloads).toContain("[REDACTED:local-path]");
  expect(rawPayloads).toContain("[REDACTED:openai-style-key]");
  expect(commandOutput).toContain("[REDACTED:aws-access-key]");
  expect(commandOutput).toContain("[REDACTED:github-token]");
  expect(commandOutput).toContain("[REDACTED:slack-token]");
  expect(commandOutput).toContain("[REDACTED:private-key]");

  store.db.close();
});

test("reports optional usage metadata when present", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const fixture = readFileSync("fixtures/usage-session.jsonl", "utf8");
  const transcript = parseJsonlTranscript("fixtures/usage-session.jsonl", fixture);
  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "usage-session", defaultConfig);

  const usage = getUsageSummary(store, "usage-session");
  const report = generateMarkdownReport(store, "usage-session");

  expect(usage.inputTokens).toBe(1200);
  expect(usage.outputTokens).toBe(340);
  expect(usage.totalTokens).toBe(1540);
  expect(usage.costAmount).toBe(0.0142);
  expect(usage.costCurrency).toBe("USD");
  expect(report).toContain("## Usage");
  expect(report).toContain("1,540");
  expect(report).toContain("0.0142 USD");

  store.db.close();
});

test("derives usage totals from event-level metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const transcript = parseJsonlTranscript(
    "event-usage.jsonl",
    [
      JSON.stringify({ schemaVersion: "agentops.event.v1", type: "session", id: "event-usage" }),
      JSON.stringify({
        schemaVersion: "agentops.event.v1",
        type: "message",
        role: "user",
        content: "Synthetic event usage request.",
        usage: { inputTokens: 10 }
      }),
      JSON.stringify({
        schemaVersion: "agentops.event.v1",
        type: "final_response",
        role: "assistant",
        content: "Synthetic event usage response.",
        usage: { outputTokens: 5, costUsd: 0.001 }
      })
    ].join("\n")
  );

  ingestTranscript(store, transcript, defaultConfig);

  const usage = getUsageSummary(store, "event-usage");
  const report = generateMarkdownReport(store, "event-usage");

  expect(usage.inputTokens).toBe(10);
  expect(usage.outputTokens).toBe(5);
  expect(usage.totalTokens).toBe(15);
  expect(usage.costAmount).toBe(0.001);
  expect(usage.costCurrency).toBe("USD");
  expect(report).toContain("## Usage");
  expect(report).toContain("15");
  expect(report).toContain("0.001 USD");

  store.db.close();
});

test("reports usage from native Codex exec JSONL", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = loadAdapterInput("fixtures/codex-exec-session.jsonl");
  const adapter = resolveAdapter(input);
  const transcript = adapter.parse(input, defaultConfig);

  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "codex-exec-sample", defaultConfig);

  const commands = getCommands(store, "codex-exec-sample");
  const usage = getUsageSummary(store, "codex-exec-sample");
  const report = generateMarkdownReport(store, "codex-exec-sample");

  expect(commands.some((command) => command.command === "bun run typecheck")).toBe(true);
  expect(usage.inputTokens).toBe(1000);
  expect(usage.outputTokens).toBe(150);
  expect(usage.totalTokens).toBe(1150);
  expect(report).toContain("## Usage");
  expect(report).toContain("1,150");
  expect(report).toContain("Synthetic Codex exec adapter fixture completed");

  store.db.close();
});

test("reports usage from native Claude Code stream JSONL", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = loadAdapterInput("fixtures/claude-code-stream-session.jsonl");
  const adapter = resolveAdapter(input);
  const transcript = adapter.parse(input, defaultConfig);

  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "claude-stream-sample", defaultConfig);

  const commands = getCommands(store, "claude-stream-sample");
  const usage = getUsageSummary(store, "claude-stream-sample");
  const report = generateMarkdownReport(store, "claude-stream-sample");

  expect(commands.some((command) => command.command === "bun test")).toBe(true);
  expect(usage.inputTokens).toBe(1000);
  expect(usage.outputTokens).toBe(180);
  expect(usage.totalTokens).toBe(1180);
  expect(usage.costAmount).toBe(0.0123);
  expect(usage.costCurrency).toBe("USD");
  expect(report).toContain("## Usage");
  expect(report).toContain("1,180");
  expect(report).toContain("Synthetic Claude Code stream fixture completed");

  store.db.close();
});

test("reports forensic text evidence quality and its commands as inferred", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = loadAdapterInput("fixtures/forensic-terminal-transcript.txt");
  const adapter = resolveAdapter(input);
  const transcript = adapter.parse(input, defaultConfig);

  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "forensic-terminal-transcript-7c188a0d6c8148db717ea6ad15182164", defaultConfig);

  const commands = getCommands(store, "forensic-terminal-transcript-7c188a0d6c8148db717ea6ad15182164");
  const report = generateMarkdownReport(store, "forensic-terminal-transcript-7c188a0d6c8148db717ea6ad15182164");

  expect(commands.some((command) => command.command === "bun test" && command.status === "observed" && command.exitCode === 0)).toBe(true);
  expect(report).toContain("Adapter | forensic-text");
  expect(report).toContain("## Evidence Quality");
  expect(report).toContain("`bun test` - inferred, exit 0");
  expect(report).toContain("forensic-import");

  store.db.close();
});

test("flags final-only forensic text as weak evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = loadAdapterInput("fixtures/forensic-final-only.txt");
  const adapter = resolveAdapter(input);
  const transcript = adapter.parse(input, defaultConfig);

  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "forensic-final-only-1714a0a03699fb50a28cf9ba6683c664", defaultConfig);

  const report = generateMarkdownReport(store, "forensic-final-only-1714a0a03699fb50a28cf9ba6683c664");

  expect(report).toContain("weak-forensic-transcript");
  expect(report).toContain("missing-test-evidence");
  expect(report).toContain("No test, lint, typecheck, or verification command recorded.");

  store.db.close();
});

test("flags inferred forensic verification as review evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentops-test-"));
  const store = openStore(join(dir, "agentops.db"));
  const input = loadAdapterInput("fixtures/forensic-copied-chat.txt");
  const adapter = resolveAdapter(input);
  const transcript = adapter.parse(input, defaultConfig);

  ingestTranscript(store, transcript, defaultConfig);
  analyzeSession(store, "forensic-copied-chat-031eb0e65c6914af5535e4a15e2fd566", defaultConfig);

  const commands = getCommands(store, "forensic-copied-chat-031eb0e65c6914af5535e4a15e2fd566");
  const report = generateMarkdownReport(store, "forensic-copied-chat-031eb0e65c6914af5535e4a15e2fd566");

  expect(commands.some((command) => command.command === "bun test" && command.status === "inferred")).toBe(true);
  expect(report).toContain("`bun test` - inferred");
  expect(report).toContain("inferred-verification-evidence");
  // An inferred test run makes the claim unverified, not unsupported (trust model, rule 2).
  expect(commands.find((command) => command.command === "bun test")?.evidenceTier).toBe("inferred");
  expect(report).toContain("unverified-claim");
  expect(report).toContain("| test | Unverified |");
  expect(report).toContain("was inferred from text, not observed");

  store.db.close();
});
