import type { ReviewTarget } from "./revision";
import { verificationHandoff, formatHandoff, type Handoff } from "./handoff";
import { countBlockedAttempts, currentGeneralSuccessFlags, currentLedgerClaimFlags, GENERAL_SUCCESS_CATEGORY, gateHighRiskCount, sessionVerification, verificationTexts, LEDGER_CLAIM_CATEGORIES, UNVERIFIED_CLAIM_CATEGORY } from "./analyzer";
import type { AgentOpsConfig } from "./config";
import { defaultConfig } from "./config";
import type { GitChange } from "./git";
import type { CommandRecord } from "./types";
import { getClaimsLedger, getCommandContext, commandOutcome } from "./ledger";
import { getCommands, getFileChanges, getRiskFlags, getSession, type Store } from "./store";

export type GateStatus = "passed" | "failed";

export type GateCheck = {
  id: string;
  label: string;
  status: GateStatus;
  message: string;
  observed: number;
  threshold: number | string;
};

export type GateResult = {
  schemaVersion: "agentops.gate.v1";
  sessionId: string;
  status: GateStatus;
  summary: string;
  checks: GateCheck[];
  handoff: Handoff;
  repo: {
    changedFiles: number;
  };
};

const unsupportedClaimCategories = new Set([
  "unsupported-success-claim",
  "missing-test-evidence",
  "missing-lint-evidence",
  "missing-typecheck-evidence",
  "missing-build-evidence",
  "contradicted-claim"
]);

export function evaluateQualityGate(
  store: Store,
  sessionId: string,
  config: AgentOpsConfig = defaultConfig,
  options: { gitChanges?: GitChange[]; target?: ReviewTarget } = {}
): GateResult {
  // The whole decision reads one snapshot: a re-import committing mid-check can
  // never mix the old session's commands with the replacement's claims.
  return store.db.transaction(() => evaluateQualityGateSnapshot(store, sessionId, config, options))();
}

function evaluateQualityGateSnapshot(
  store: Store,
  sessionId: string,
  config: AgentOpsConfig,
  options: { gitChanges?: GitChange[]; target?: ReviewTarget }
): GateResult {
  const session = getSession(store, sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  const evidence = readGateEvidence(store, sessionId, config);
  const checks = evaluateSessionChecks(store, session, evidence, config);
  const failed = checks.filter((check) => check.status === "failed");
  return {
    schemaVersion: "agentops.gate.v1",
    sessionId,
    status: failed.length > 0 ? "failed" : "passed",
    summary: failed.length > 0 ? `${failed.length} quality gate${failed.length === 1 ? "" : "s"} failed.` : "All quality gates passed.",
    checks,
    handoff: verificationHandoff(store, session, { ...evidence, gitChanges: options.gitChanges ?? [] }, config, checks, options.target),
    repo: {
      changedFiles: options.gitChanges?.length ?? 0
    }
  };
}

/** Call inside the transaction that reads the session and evaluates its policy. */
export function readGateEvidence(store: Store, sessionId: string, config: AgentOpsConfig) {
  const commands = getCommands(store, sessionId);
  return {
    commands,
    risks: getRiskFlags(store, sessionId),
    files: getFileChanges(store, sessionId),
    verification: sessionVerification(store, sessionId, commands, config),
    ledger: getClaimsLedger(store, sessionId, config)
  };
}

export function evaluateSessionChecks(
  store: Store,
  session: NonNullable<ReturnType<typeof getSession>>,
  { commands, risks, files, verification, ledger }: ReturnType<typeof readGateEvidence>,
  config: AgentOpsConfig
): GateCheck[] {
  const sessionId = session.id;
  const checks: GateCheck[] = [];

  const highRisks = gateHighRiskCount(commands, risks, config);
  const highRiskCheck = checkAtMost("max-high-risks", "High-severity risks", highRisks, config.gates.maxHighSeverityRisks);
  if (highRiskCheck.status === "failed" && session.source_adapter === "codex-exec-jsonl" && !config.risk.treatBlockedAsExecuted) {
    const flagged = new Set(risks.filter(r => r.category === "destructive-command").map(r => r.eventId));
    const declined = new Map<string, number>();
    for (const row of commands) {
      if (row.status === "declined" && row.eventId !== null) declined.set(row.command, row.eventId);
    }
    const ambiguous = commands.filter(row => row.status === "in_progress" && row.exitCode === null && row.eventId !== null &&
      flagged.has(row.eventId) && (declined.get(row.command) ?? 0) > row.eventId);
    if (ambiguous.length) {
      const { invocationKeys } = getCommandContext(store, sessionId);
      if (ambiguous.some(row => row.eventId !== null && !invocationKeys.has(row.eventId))) {
        highRiskCheck.message += " A start and a later decline share the same command, but the store lacks a start invocation ID. Re-import the original Codex capture with agentops audit to recover any recorded IDs.";
      }
    }
  }
  checks.push(highRiskCheck);
  // Blocked risky commands are informational one by one; repeated attempts fail the gate (spec R2.4).
  // Counted from the stored commands, not flags, so a store analyzed before this
  // rule existed (or an interrupted analysis) cannot hide them.
  checks.push(checkAtMost("max-blocked-attempts", "Blocked risky attempts", countBlockedAttempts(commands, config), config.gates.maxBlockedAttempts));

  if (config.gates.requireVerification) {
    const failed = verification.filter(command => commandOutcome(command) === "failed").length;
    const outcomes = failed ? ` ${failed} failed.` : "";
    checks.push({
      id: "required-verification",
      label: "Verification evidence",
      status: verification.length > 0 ? "passed" : "failed",
      message: verification.length > 0 ? `${verification.length} observed verification command${verification.length === 1 ? "" : "s"} recorded.${outcomes}` : "No observed verification command recorded.",
      observed: verification.length,
      threshold: ">= 1"
    });
  }

  checks.push(...requiredCommandChecks(verification, config));

  for (const kind of new Set(config.gates.requiredPassingChecks)) {
    const outcome = ledger.requiredChecks?.find(check => check.id === kind);
    const passed = outcome?.verdict === "supported";
    checks.push({
      id: `required-pass:${kind}`,
      label: `Passing ${kind} required`,
      status: passed ? "passed" : "failed",
      message: outcome?.reason ?? `No final response with a recorded passing ${kind} check.`,
      observed: passed ? 1 : 0,
      threshold: 1
    });
  }
  if (ledger.evidenceLimitation) {
    checks.push({
      id: "final-response-completeness", label: "Complete final-response evidence", status: "failed",
      message: ledger.evidenceLimitation, observed: 0, threshold: 1
    });
  }
  // Ledger verdicts are judged under this check's config (not the audit's), so a
  // stricter support list here, or an analysis that did not finish, cannot pass
  // a claim the ledger rejects. Other claim flags come from the stored analysis.
  const ledgerFlags = currentLedgerClaimFlags(ledger, config).filter((flag) => flag.category !== UNVERIFIED_CLAIM_CATEGORY);
  // The two switches are independent: inferred evidence fails its own check
  // unless the repository opts in, whatever allowUnsupportedFinalClaims says, and
  // an unverified claim is never also charged as unsupported. The claim is still
  // reported as unverified either way (trust model, decision 1). The check counts
  // the ledger's verdicts, not risk flags: a suppression hides a flag from the
  // risk list, but only gates.allowUnverifiedClaims can pass an unverified claim.
  const unverified = ledger.claims.filter((claim) => claim.verdict === "unverified");
  const optIn = config.gates.allowUnverifiedClaims ? unverifiedClaimsOptIn(session.source_adapter) : null;
  const allowed = optIn?.allowed === true;
  // An unverified claim cites its latest matching run: either an observed run
  // that cannot support it (not a configured command word for word, or not a
  // shell execution) or an inferred one. Name that run's tier, so a policy block
  // does not read as a capture gap. Earlier matching runs may differ, so the
  // message describes only the latest one.
  const basis = (claim: (typeof unverified)[number]) =>
    claim.cited?.tier === "observed" ? "latest matching run observed, but cannot support it" : "latest matching run inferred";
  checks.push({
    id: "unverified-claims",
    label: "Unverified claims",
    status: unverified.length === 0 || allowed ? "passed" : "failed",
    message: unverified.length === 0
      ? "0 observed."
      : `${unverified.length} unverified claim${unverified.length === 1 ? "" : "s"}${allowed ? " (allowed by gates.allowUnverifiedClaims)" : optIn ? ` (${optIn.reason})` : ""}: ${unverified.map((claim) => `${claim.label} (${basis(claim)})`).join(", ")}.`,
    observed: unverified.length,
    threshold: allowed ? "allowed" : "<= 0"
  });
  if (!config.gates.allowUnsupportedFinalClaims) {
    // The general success check is re-evaluated here too, so a session stored
    // by an earlier version is judged by the current evidence rule.
    const successFlags = currentGeneralSuccessFlags(store, sessionId, ledger, commands, config);
    const unsupportedClaims =
      risks.filter((risk) => unsupportedClaimCategories.has(risk.category) && !LEDGER_CLAIM_CATEGORIES.has(risk.category) && risk.category !== GENERAL_SUCCESS_CATEGORY).length +
      ledgerFlags.length +
      successFlags.length;
    const check = checkAtMost("unsupported-final-claims", "Unsupported or inferred final claims", unsupportedClaims, 0);
    for (const flag of ledgerFlags) {
      if (flag.category === "stale-verification") check.message += ` ${flag.message}`;
    }
    checks.push(check);
  }

  const generatedChurn = files.filter((file) => isGeneratedPath(file.path, config.gates.generatedFilePatterns)).reduce((total, file) => total + (file.linesAdded ?? 0) + (file.linesRemoved ?? 0), 0);
  checks.push(checkAtMost("generated-file-churn", "Generated-file churn", generatedChurn, config.gates.maxGeneratedFileChurnLines));

  return checks;
}

/** Evaluate named requirements against observed verification commands, using the current repository policy. */
export function requiredCommandChecks(observedVerification: readonly CommandRecord[], config: AgentOpsConfig): GateCheck[] {
  const texts = observedVerification.flatMap(command => verificationTexts(command, config));
  return config.gates.requiredVerificationCommands.map(required => {
    const matched = texts.some(text => text.toLowerCase().includes(required.toLowerCase()));
    return {
      id: `required-command:${required}`,
      label: `Required command: ${required}`,
      status: matched ? "passed" : "failed",
      message: matched ? `Observed required verification command containing "${required}".` : `No observed verification command containing "${required}" was recorded.`,
      observed: matched ? 1 : 0,
      threshold: ">= 1"
    };
  });
}

export function formatGateText(result: GateResult): string {
  const lines = [
    "# AgentOps Quality Gate",
    "",
    `Status: ${result.status.toUpperCase()}`,
    `Session: ${result.sessionId}`,
    `Summary: ${result.summary}`,
    `Git Changed Files: ${result.repo.changedFiles}`,
    "",
    formatHandoff(result.handoff),
    "",
    "## Checks",
    ...result.checks.map((check) => `- ${check.status === "passed" ? "PASS" : "FAIL"} ${check.label}: ${check.message}`)
  ];
  return `${lines.join("\n")}\n`;
}

export function formatGateGithub(result: GateResult, evidence: readonly string[] = [], includeHandoff = true): string {
  const icon = result.status === "passed" ? "PASS" : "FAIL";
  const rows = result.checks.map((check) => `| ${check.status === "passed" ? "PASS" : "FAIL"} | ${escapeTable(check.label)} | ${escapeTable(check.message)} |`);
  return [
    "## AgentOps Quality Gate",
    "",
    `**Status:** ${icon} ${result.status.toUpperCase()}`,
    "",
    `Session: \`${result.sessionId}\``,
    "",
    ...(includeHandoff ? [formatHandoff(result.handoff), ""] : []),
    "| Status | Check | Detail |",
    "| --- | --- | --- |",
    ...rows,
    ...evidence.flatMap(section => ["", section]),
    "",
    "_Generated locally by AgentOps Workbench. This command does not post to GitHub._"
  ].join("\n") + "\n";
}

export function formatGateJson(result: GateResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

function checkAtMost(id: string, label: string, observed: number, max: number): GateCheck {
  return {
    id,
    label,
    status: observed <= max ? "passed" : "failed",
    message: `${observed} observed; maximum allowed is ${max}.`,
    observed,
    threshold: `<= ${max}`
  };
}

function isGeneratedPath(path: string, patterns: string[]): boolean {
  const normalized = path.toLowerCase();
  return patterns.some((pattern) => pattern.trim() && normalized.includes(pattern.toLowerCase()));
}

function escapeTable(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

/**
 * Whether gates.allowUnverifiedClaims may pass this session's unverified claims.
 * Never for a plain-text transcript: there, which command an exit code belongs
 * to, and whether a line reports one at all, is a guess, and a wrong guess can
 * hide a failure. Its claims need observed evidence. Other adapters record each
 * outcome with its own command.
 */
function unverifiedClaimsOptIn(sourceAdapter: string | null | undefined): { allowed: boolean; reason: string } {
  return sourceAdapter === "forensic-text"
    ? { allowed: false, reason: "not allowed for plain-text transcripts" }
    : { allowed: true, reason: "" };
}
