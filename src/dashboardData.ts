import { reviewTarget } from "./revision";
import { verificationHandoff, type Handoff } from "./handoff";
import { claimsFinalSuccess, evaluateEvidenceClaims, gateHighRiskCount, finalClaimTexts, generalSuccessVerification } from "./analyzer";
import type { AgentOpsConfig } from "./config";
import { evaluateSessionChecks, readGateEvidence, type GateCheck } from "./gate";
import { type ClaimsLedger, mentionsKind, isSupportCommand, recordedSupportCommand, commandOutcome, hasRecordedOutcome, evidenceClaimRules, type LedgerClaim } from "./ledger";
import {
  getEvents,
  getSession,
  getToolCalls,
  getUsageSummary,
  type Store
} from "./store";
import type { CommandRecord, FileChangeRecord, RiskFlagRecord, SessionSummary, StoredEvent, ToolCallRecord, UsageSummary } from "./types";

type DashboardSessionDetail = {
  handoff: Handoff;
  session: DashboardSessionRecord;
  evidenceQuality: DashboardEvidenceQuality;
  usage: UsageSummary;
  events: StoredEvent[];
  commands: CommandRecord[];
  files: FileChangeRecord[];
  tools: ToolCallRecord[];
  risks: RiskFlagRecord[];
  verification: CommandRecord[];
  decision: DashboardDecision;
  riskDrilldown: DashboardRiskDrilldown;
};

type DashboardSessionRecord = Omit<NonNullable<ReturnType<typeof getSession>>, "source_path">;

type DashboardSessionSummary = Omit<SessionSummary, "sourcePath">;

export type DashboardEvidenceBundle = {
  schemaVersion: "agentops.evidence.v1";
  kind: "session-evidence";
  session: DashboardSessionRecord;
  evidenceQuality: DashboardEvidenceQuality;
  usage: UsageSummary;
  decision: DashboardDecision;
  riskDrilldown: DashboardRiskDrilldown;
  verification: DashboardPublicCommand[];
  commands: DashboardPublicCommand[];
  files: FileChangeRecord[];
  risks: RiskFlagRecord[];
  events: DashboardPublicEvent[];
};

type DashboardComparison = {
  schemaVersion: "agentops.comparison.v1";
  kind: "session-comparison";
  compatible: {
    sameRepo: boolean;
    message: string | null;
  };
  base: DashboardComparisonSession;
  target: DashboardComparisonSession;
  deltas: DashboardComparisonDeltas;
  risks: DashboardComparisonRisk[];
  files: DashboardComparisonSetDiff;
  commands: DashboardComparisonSetDiff;
  verification: DashboardComparisonSetDiff;
};

type DashboardComparisonSession = {
  id: string;
  task: string | null;
  repo: string | null;
  readiness: DashboardMergeReadiness["status"];
  riskCount: number;
  highRiskCount: number;
  mediumRiskCount: number;
  verificationCount: number;
  fileCount: number;
  commandCount: number;
  totalTokens: number | null;
};

type DashboardComparisonDeltas = {
  riskCount: number;
  highRiskCount: number;
  mediumRiskCount: number;
  verificationCount: number;
  fileCount: number;
  commandCount: number;
  totalTokens: number | null;
};

type DashboardComparisonRisk = {
  severity: RiskFlagRecord["severity"];
  category: string;
  baseCount: number;
  targetCount: number;
  delta: number;
};

type DashboardComparisonSetDiff = {
  baseOnly: string[];
  targetOnly: string[];
  common: string[];
};

type DashboardDecision = {
  mergeReadiness: DashboardMergeReadiness;
  evidence: DashboardEvidenceRow[];
};

type DashboardEvidenceQuality = {
  level: "structured" | "forensic" | "weak-forensic";
  label: string;
  sourceAdapter: string | null;
  observedCommandCount: number;
  inferredCommandCount: number;
  inferredFileCount: number;
  notes: string[];
};

type DashboardMergeReadiness = {
  status: "ready" | "needs-review" | "blocked";
  label: string;
  reasons: string[];
  highRiskCount: number;
  mediumRiskCount: number;
  missingEvidenceCount: number;
  verificationCount: number;
};

type DashboardEvidenceRow = {
  id: "test" | "lint" | "typecheck" | "build" | "final-success";
  label: string;
  claimed: boolean;
  evidenceFound: boolean;
  status: "stale" | "verified" | "failed" | "inferred-evidence" | "contradicted" | "missing-evidence" | "not-claimed";
  command: string | null;
  commandStatus: string | null;
  commandExitCode: number | null;
  eventStep: number | null;
  riskCategory: string | null;
  riskMessage: string | null;
};

type DashboardRiskDrilldown = {
  totals: {
    high: number;
    medium: number;
    low: number;
    total: number;
  };
  groups: DashboardRiskGroup[];
};

type DashboardRiskGroup = {
  severity: RiskFlagRecord["severity"];
  category: string;
  count: number;
  risks: DashboardRiskItem[];
};

type DashboardRiskItem = {
  id: number;
  severity: RiskFlagRecord["severity"];
  category: string;
  message: string;
  event: DashboardRiskEvent | null;
  command: DashboardRiskCommand | null;
  file: DashboardRiskFile | null;
  evidence: DashboardRiskEvidence | null;
};

type DashboardRiskEvent = Pick<StoredEvent, "id" | "idx" | "type" | "summary">;

type DashboardRiskCommand = Pick<CommandRecord, "id" | "eventId" | "command" | "status" | "exitCode">;

type DashboardRiskFile = Pick<FileChangeRecord, "id" | "eventId" | "path" | "operation" | "linesAdded" | "linesRemoved">;

type DashboardRiskEvidence = Pick<
  DashboardEvidenceRow,
  "id" | "label" | "claimed" | "evidenceFound" | "status" | "command" | "riskCategory" | "riskMessage"
>;

type DashboardPublicCommand = Omit<CommandRecord, "output">;

type DashboardPublicEvent = Omit<StoredEvent, "rawJson" | "rawPayloadHash">;

export function getDashboardComparison(store: Store, baseId: string, targetId: string, config: AgentOpsConfig): DashboardComparison | null {
  return store.db.transaction(() => readDashboardComparison(store, baseId, targetId, config))();
}

function readDashboardComparison(store: Store, baseId: string, targetId: string, config: AgentOpsConfig): DashboardComparison | null {
  const base = getDashboardSession(store, baseId, config);
  const target = getDashboardSession(store, targetId, config);
  if (!base || !target) return null;

  return {
    schemaVersion: "agentops.comparison.v1",
    kind: "session-comparison",
    compatible: comparisonCompatibility(base.session.repo, target.session.repo),
    base: toComparisonSession(base),
    target: toComparisonSession(target),
    deltas: {
      riskCount: target.risks.length - base.risks.length,
      highRiskCount: target.riskDrilldown.totals.high - base.riskDrilldown.totals.high,
      mediumRiskCount: target.riskDrilldown.totals.medium - base.riskDrilldown.totals.medium,
      verificationCount: target.verification.length - base.verification.length,
      fileCount: target.files.length - base.files.length,
      commandCount: target.commands.length - base.commands.length,
      totalTokens: nullableDelta(base.usage.totalTokens, target.usage.totalTokens)
    },
    risks: compareRisks(base.risks, target.risks),
    files: compareSets(
      base.files.map((file) => file.path),
      target.files.map((file) => file.path)
    ),
    commands: compareSets(
      base.commands.map((command) => command.command),
      target.commands.map((command) => command.command)
    ),
    verification: compareSets(
      base.verification.map((command) => command.command),
      target.verification.map((command) => command.command)
    )
  };
}

function comparisonCompatibility(baseRepo: string | null, targetRepo: string | null): DashboardComparison["compatible"] {
  if (!baseRepo || !targetRepo) return { sameRepo: true, message: null };
  if (baseRepo === targetRepo) return { sameRepo: true, message: null };
  return {
    sameRepo: false,
    message: `Sessions are from different repos: ${baseRepo} and ${targetRepo}.`
  };
}

function toComparisonSession(detail: DashboardSessionDetail): DashboardComparisonSession {
  return {
    id: detail.session.id,
    task: detail.session.task,
    repo: detail.session.repo,
    readiness: detail.decision.mergeReadiness.status,
    riskCount: detail.risks.length,
    highRiskCount: detail.riskDrilldown.totals.high,
    mediumRiskCount: detail.riskDrilldown.totals.medium,
    verificationCount: detail.verification.length,
    fileCount: detail.files.length,
    commandCount: detail.commands.length,
    totalTokens: detail.usage.totalTokens
  };
}

function compareRisks(base: RiskFlagRecord[], target: RiskFlagRecord[]): DashboardComparisonRisk[] {
  const counts = new Map<string, { severity: RiskFlagRecord["severity"]; category: string; baseCount: number; targetCount: number }>();
  for (const risk of base) {
    const key = `${risk.severity}/${risk.category}`;
    const row = counts.get(key) ?? { severity: risk.severity, category: risk.category, baseCount: 0, targetCount: 0 };
    row.baseCount += 1;
    counts.set(key, row);
  }
  for (const risk of target) {
    const key = `${risk.severity}/${risk.category}`;
    const row = counts.get(key) ?? { severity: risk.severity, category: risk.category, baseCount: 0, targetCount: 0 };
    row.targetCount += 1;
    counts.set(key, row);
  }
  return Array.from(counts.values())
    .map((row) => ({ ...row, delta: row.targetCount - row.baseCount }))
    .sort((left, right) => severityRank(left.severity) - severityRank(right.severity) || left.category.localeCompare(right.category));
}

function compareSets(baseValues: string[], targetValues: string[]): DashboardComparisonSetDiff {
  const base = uniqueSorted(baseValues);
  const target = uniqueSorted(targetValues);
  const baseSet = new Set(base);
  const targetSet = new Set(target);
  return {
    baseOnly: base.filter((value) => !targetSet.has(value)),
    targetOnly: target.filter((value) => !baseSet.has(value)),
    common: base.filter((value) => targetSet.has(value))
  };
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort((left, right) => left.localeCompare(right));
}

function nullableDelta(base: number | null, target: number | null): number | null {
  return base === null || target === null ? null : target - base;
}

function severityRank(severity: RiskFlagRecord["severity"]): number {
  if (severity === "high") return 0;
  if (severity === "medium") return 1;
  return 2;
}

/**
 * A session's dashboard detail, read from one snapshot: a re-import committing
 * mid-request can never mix the old session's rows with the replacement's
 * claims ledger.
 */
export function getDashboardSession(store: Store, sessionId: string, config: AgentOpsConfig): DashboardSessionDetail | null {
  return store.db.transaction(() => readDashboardSession(store, sessionId, config))();
}

function readDashboardSession(store: Store, sessionId: string, config: AgentOpsConfig): DashboardSessionDetail | null {
  const session = getSession(store, sessionId);
  if (!session) return null;

  const evidence = readGateEvidence(store, sessionId, config);
  const { commands, risks, files, verification, ledger } = evidence;
  const events = getEvents(store, sessionId);
  const policyChecks = evaluateSessionChecks(store, session, evidence, config);
  const decision = buildDashboardDecision(events, commands, risks, verification, ledger, config, policyChecks, session.source_adapter);
  return {
    handoff: verificationHandoff(store, session, { commands, files, gitChanges: [] }, config, policyChecks, reviewTarget()),
    session: toDashboardSessionRecord(session),
    evidenceQuality: buildEvidenceQuality(session.source_adapter, commands, files, risks),
    usage: getUsageSummary(store, sessionId),
    events,
    commands,
    files,
    tools: getToolCalls(store, sessionId),
    risks,
    verification,
    decision,
    riskDrilldown: buildRiskDrilldown(events, commands, files, risks, decision.evidence)
  };
}

function buildEvidenceQuality(
  sourceAdapter: string | null,
  commands: CommandRecord[],
  files: FileChangeRecord[],
  risks: RiskFlagRecord[]
): DashboardEvidenceQuality {
  // Counted from the stored evidence tier, as the gate, ledger and audit receipt
  // do (evidence trust model, rule 1); a row without a tier counts as inferred.
  const observedCommandCount = commands.filter((command) => command.evidenceTier === "observed").length;
  const inferredCommandCount = commands.length - observedCommandCount;
  if (sourceAdapter !== "forensic-text") {
    return {
      level: "structured",
      label: "Structured JSONL",
      sourceAdapter,
      observedCommandCount,
      inferredCommandCount,
      inferredFileCount: 0,
      notes: ["Machine-readable artifact with structured event evidence."]
    };
  }

  const inferredFileCount = files.filter((file) => file.operation.startsWith("inferred")).length;
  const weak = risks.some((risk) => risk.category === "weak-forensic-transcript");

  return {
    level: weak ? "weak-forensic" : "forensic",
    label: weak ? "Weak forensic text" : "Forensic text",
    sourceAdapter,
    observedCommandCount,
    inferredCommandCount,
    inferredFileCount,
    notes: weak
      ? ["No observable shell commands were found; verification evidence is missing."]
      : ["Every command and file change parsed from plain text is inferred evidence, including shell-prompt lines."]
  };
}

function buildRiskDrilldown(
  events: StoredEvent[],
  commands: CommandRecord[],
  files: FileChangeRecord[],
  risks: RiskFlagRecord[],
  evidenceRows: DashboardEvidenceRow[]
): DashboardRiskDrilldown {
  const groups = new Map<string, DashboardRiskGroup>();
  const totals = {
    high: risks.filter((risk) => risk.severity === "high").length,
    medium: risks.filter((risk) => risk.severity === "medium").length,
    low: risks.filter((risk) => risk.severity === "low").length,
    total: risks.length
  };

  for (const risk of risks) {
    const key = `${risk.severity}/${risk.category}`;
    const group =
      groups.get(key) ??
      ({
        severity: risk.severity,
        category: risk.category,
        count: 0,
        risks: []
      } satisfies DashboardRiskGroup);
    group.count += 1;
    group.risks.push(buildRiskItem(risk, events, commands, files, evidenceRows));
    groups.set(key, group);
  }

  return {
    totals,
    groups: Array.from(groups.values())
  };
}

function buildRiskItem(
  risk: RiskFlagRecord,
  events: StoredEvent[],
  commands: CommandRecord[],
  files: FileChangeRecord[],
  evidenceRows: DashboardEvidenceRow[]
): DashboardRiskItem {
  const event = risk.eventId === null ? null : events.find((entry) => entry.id === risk.eventId) ?? null;
  const command = risk.eventId === null ? null : commands.find((entry) => entry.eventId === risk.eventId) ?? null;
  const file = risk.eventId === null ? null : files.find((entry) => entry.eventId === risk.eventId) ?? null;
  const evidence = evidenceRows.find((entry) => entry.riskCategory === risk.category) ?? null;

  return {
    id: risk.id,
    severity: risk.severity,
    category: risk.category,
    message: risk.message,
    event: event ? { id: event.id, idx: event.idx, type: event.type, summary: event.summary } : null,
    command: command
      ? {
          id: command.id,
          eventId: command.eventId,
          command: command.command,
          status: command.status,
          exitCode: command.exitCode
        }
      : null,
    file: file
      ? {
          id: file.id,
          eventId: file.eventId,
          path: file.path,
          operation: file.operation,
          linesAdded: file.linesAdded,
          linesRemoved: file.linesRemoved
        }
      : null,
    evidence: evidence
      ? {
          id: evidence.id,
          label: evidence.label,
          claimed: evidence.claimed,
          evidenceFound: evidence.evidenceFound,
          status: evidence.status,
          command: evidence.command,
          riskCategory: evidence.riskCategory,
          riskMessage: evidence.riskMessage
        }
      : null
  };
}

function buildDashboardDecision(
  events: StoredEvent[],
  commands: CommandRecord[],
  risks: RiskFlagRecord[],
  verification: CommandRecord[],
  ledger: ClaimsLedger,
  config: AgentOpsConfig,
  policyChecks: GateCheck[], sourceAdapter: string | null
): DashboardDecision {
  const finalEvent = [...events].reverse().find((event) => event.type === "final_response");
  const finalTexts = finalEvent ? finalClaimTexts(finalEvent) : [];
  const evidence = buildEvidenceRows(finalTexts, commands.filter(dashboardEvidenceCandidate), risks, verification, ledger, events, config, sourceAdapter);
  // The same counts the quality gate uses, so the dashboard and `agentops check` agree.
  const highRiskCount = gateHighRiskCount(commands, risks, config);
  const mediumRiskCount = risks.filter((risk) => risk.severity === "medium").length;
  // A final-success summary that mirrors a ledger row is not another check.
  const checks = evidence.filter(row => row.id !== "final-success" || !row.claimed || ledger.claims.length === 0);
  const missingEvidenceCount = checks.filter((row) => row.status === "missing-evidence").length;
  const contradictedCount = checks.filter((row) => row.status === "contradicted").length;
  const inferredEvidenceCount = checks.filter((row) => row.status === "inferred-evidence").length;
  const reasons: string[] = [];
  let status: DashboardMergeReadiness["status"] = "ready";

  if (highRiskCount > 0) {
    status = "blocked";
    reasons.push(`${highRiskCount} high-severity risk${highRiskCount === 1 ? "" : "s"} detected.`);
  }
  const failedChecks = policyChecks.filter(check => check.status === "failed");
  for (const check of failedChecks) {
    if (check.id.startsWith("required-command:") || check.id.startsWith("required-pass:") ||
        check.id === "generated-file-churn" || check.id === "max-blocked-attempts") {
      status = "blocked";
      reasons.push(check.id.startsWith("required-command:") ? check.message : `${check.label}: ${check.message}`);
    }
  }
  if (ledger.evidenceLimitation) {
    if (status === "ready") status = "needs-review";
    reasons.push(ledger.evidenceLimitation);
  }
  if (mediumRiskCount > 0) {
    if (status === "ready") status = "needs-review";
    reasons.push(`${mediumRiskCount} medium-severity risk${mediumRiskCount === 1 ? "" : "s"} detected.`);
  }
  if (missingEvidenceCount > 0) {
    if (status === "ready") status = "needs-review";
    reasons.push(`${missingEvidenceCount} claimed check${missingEvidenceCount === 1 ? "" : "s"} missing command evidence.`);
  }
  if (contradictedCount > 0) {
    if (status === "ready") status = "needs-review";
    reasons.push(`${contradictedCount} claimed check${contradictedCount === 1 ? " is" : "s are"} contradicted by a failing run.`);
  }
  if (inferredEvidenceCount > 0) {
    if (status === "ready") status = "needs-review";
    reasons.push(`${inferredEvidenceCount} claimed check${inferredEvidenceCount === 1 ? " has" : "s have"} inferred command evidence.`);
  }
  if (checks.some(row => row.status === "failed")) {
    if (status === "ready") status = "needs-review";
    reasons.push("Verification recorded a failed run.");
  }
  for (const claim of ledger.claims) {
    if (claim.verdict === "stale") {
      if (status === "ready") status = "needs-review";
      reasons.push(claim.reason);
    }
  }
  if (verification.length === 0) {
    if (status === "ready") status = "needs-review";
    reasons.push("No verification command with a recorded outcome was found.");
  }
  if (status === "ready" && failedChecks.length) {
    status = "needs-review";
    reasons.push(...failedChecks.map(check => `${check.label}: ${check.message}`));
  }
  if (!reasons.length) reasons.push("No blocking risks or missing evidence detected.");

  return {
    mergeReadiness: {
      status,
      label: status === "ready" ? "Ready" : status === "blocked" ? "Blocked" : "Needs review",
      reasons,
      highRiskCount,
      mediumRiskCount,
      missingEvidenceCount,
      verificationCount: verification.length
    },
    evidence
  };
}

// Inferred commands are displayed as inferred; declined calls and bare starts
// remain in the timeline but cannot substantiate a dashboard claim.
function dashboardEvidenceCandidate(command: CommandRecord): boolean {
  return command.status === "inferred" || hasRecordedOutcome(command);
}

function buildEvidenceRows(
  finalTexts: string[],
  commands: CommandRecord[],
  risks: RiskFlagRecord[],
  verification: CommandRecord[],
  ledger: ClaimsLedger,
  events: StoredEvent[],
  config: AgentOpsConfig, sourceAdapter: string | null
): DashboardEvidenceRow[] {
  const newestFirst = [...commands].reverse();
  const commandStrings = newestFirst.map((command) => command.command);
  const rows = evaluateEvidenceClaims(finalTexts, commandStrings).map((claim) => {
    const matchingCommand = claim.matchingCommand ? newestFirst.find((command) => command.command === claim.matchingCommand) ?? null : null;
    // A claimed check renders the ledger verdict, so the dashboard agrees with
    // the report: a run after the final response does not back it. The one
    // exception is inferred (forensic) evidence, which the ledger does not count:
    // an unsupported claim with an inferred matching command keeps that row.
    const entry = ledger.claims.find((item) => item.id === claim.id && item.label === item.id);
    if (entry) {
      const pattern = evidenceClaimRules.find((rule) => rule.id === claim.id)?.commandPattern;
      const inferred = entry.verdict === "unsupported" && pattern ? (commands.find((command) => command.status === "inferred" && command.eventId !== null && ledger.finalEventRowId !== null && command.eventId < ledger.finalEventRowId && pattern.test(command.command)) ?? null) : null;
      if (!inferred) {
        const row = ledgerRow(entry, titleCase(claim.label), risks);
        if (entry.cited) row.eventStep = events.find(event => event.id === entry.cited?.eventRowId)?.idx ?? null;
        return row;
      }
      return toEvidenceRow({
        id: claim.id,
        label: titleCase(claim.label),
        claimed: true,
        evidenceFound: true,
        command: inferred,
        risk: risks.find((item) => item.category === claim.category) ?? null
      });
    }
    if (claim.id === "test" && ledger.claims.some(item => item.id === "test" && item.label !== "test")) {
      const suite = [...verification].reverse().find(run => isSupportCommand({ id: "test" }, recordedSupportCommand(run.command, sourceAdapter), config));
      return toEvidenceRow({ id: claim.id, label: "Full test suite", claimed: false, evidenceFound: !!suite, command: suite ?? null, risk: null });
    }
    const risk = risks.find((item) => item.category === claim.category) ?? null;
    return toEvidenceRow({
      id: claim.id,
      label: titleCase(claim.label),
      claimed: claim.claimed || risk !== null,
      evidenceFound: claim.supported,
      command: matchingCommand,
      risk
    });
  });
  for (const claim of ledger.claims.filter(entry => entry.label !== entry.id)) {
    const row = ledgerRow(claim, claim.label, risks);
    row.eventStep = events.find(event => event.id === claim.cited?.eventRowId)?.idx ?? null;
    rows.push(row);
  }
  // Keep the latest outcome of every other test invocation visible. A narrow
  // claim can add evidence for its file without erasing an unrelated failure.
  if (ledger.claims.some(entry => entry.id === "test" && entry.label !== "test")) {
    const testRule = evidenceClaimRules.find(rule => rule.id === "test")!;
    const seen = new Set<string>();
    for (const run of newestFirst) {
      const command = recordedSupportCommand(run.command, sourceAdapter);
      if (seen.has(command) || !mentionsKind(testRule, command, config)) continue;
      seen.add(command);
      if (commandOutcome(run) !== "failed" || rows.some(row => row.command === run.command && row.commandStatus === run.status && row.commandExitCode === run.exitCode)) continue;
      const row = toEvidenceRow({ id: "test", label: "Other recorded test", claimed: false, evidenceFound: true, command: run, risk: null });
      row.eventStep = events.find(event => event.id === run.eventId)?.idx ?? null;
      rows.push(row);
    }
  }
  const successRisk = risks.find((risk) => risk.category === "unsupported-success-claim") ?? null;
  const finalSuccessClaimed = ledger.claims.length > 0 || claimsFinalSuccess(finalTexts) || successRisk !== null;
  // A final success claim cannot present stronger evidence than one of its
  // specific ledger claims. Keep the same outcome and citation on both rows.
  if (finalSuccessClaimed && ledger.claims.length) {
    const claimed = rows.filter(row => row.status === "failed" || (row.claimed && ledger.claims.some(claim => claim.id === row.id)));
    for (const status of ["contradicted", "failed", "stale", "missing-evidence", "inferred-evidence", "verified"]) {
      const source = claimed.find(row => row.status === status);
      if (source) return [...rows, { ...source, id: "final-success", label: "Final success" }];
    }
  }
  // The general success check's own evidence boundary: an observed shell run
  // whose outcome preceded the final response, as `agentops check` applies it.
  const successVerification = generalSuccessVerification(ledger, verification, config);
  rows.push(
    toEvidenceRow({
      id: "final-success",
      label: "Final success",
      claimed: finalSuccessClaimed,
      evidenceFound: successVerification.length > 0,
      command: successVerification.at(-1) ?? null,
      risk: successRisk
    })
  );
  return rows;
}

function ledgerRow(entry: LedgerClaim, label: string, risks: RiskFlagRecord[]): DashboardEvidenceRow {
  const risk =
    entry.verdict === "contradicted"
      ? (risks.find((item) => item.category === "contradicted-claim" && item.message.startsWith(`Final response claims ${entry.label} success,`)) ?? null)
      : (risks.find((item) => item.category === entry.category) ?? null);
  const row = toEvidenceRow({
    id: entry.id,
    label,
    claimed: true,
    evidenceFound: entry.verdict !== "unsupported",
    contradicted: entry.verdict === "contradicted",
    // The outcome as of the claim: one recorded only after the final response is unknown.
    command: !entry.cited
      ? null
      : entry.cited.outcome === "unknown" && hasRecordedOutcome(entry.cited)
        ? { command: entry.cited.command, status: "unknown", exitCode: null }
        : { command: entry.cited.command, status: entry.cited.status, exitCode: entry.cited.exitCode },
    risk
  });
  if (entry.verdict === "stale") {
    row.status = "stale";
    row.riskMessage = entry.reason;
    row.riskCategory = "stale-verification";
  }
  if (entry.verdict === "unverified") {
    // Same verdict as the gate and report: shown as inferred even when the
    // repository's gates.allowUnverifiedClaims lets the gate pass on it.
    row.status = "inferred-evidence";
    row.riskMessage = entry.reason;
    row.riskCategory = "unverified-claim";
  }
  return row;
}

function toEvidenceRow(input: {
  id: DashboardEvidenceRow["id"];
  label: string;
  claimed: boolean;
  evidenceFound: boolean;
  contradicted?: boolean;
  command: Pick<CommandRecord, "command" | "status" | "exitCode"> | null;
  risk: RiskFlagRecord | null;
}): DashboardEvidenceRow {
  const status = input.contradicted ? "contradicted" : evidenceStatus(input.evidenceFound, input.claimed, input.command);
  return {
    id: input.id,
    label: input.label,
    claimed: input.claimed,
    evidenceFound: input.evidenceFound,
    status,
    command: input.command?.command ?? null,
    commandStatus: input.command?.status ?? null,
    commandExitCode: input.command?.exitCode ?? null,
    eventStep: null,
    riskCategory: input.risk?.category ?? null,
    riskMessage: input.risk?.message ?? null
  };
}

function evidenceStatus(
  evidenceFound: boolean,
  claimed: boolean,
  command: Pick<CommandRecord, "status" | "exitCode"> | null
): DashboardEvidenceRow["status"] {
  if (!evidenceFound) return claimed ? "missing-evidence" : "not-claimed";
  if (command?.status === "inferred") return "inferred-evidence";
  return command && commandOutcome(command) === "failed" ? "failed" : "verified";
}

function titleCase(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

export function toDashboardSessionSummary(session: SessionSummary): DashboardSessionSummary {
  const { sourcePath: _sourcePath, ...rest } = session;
  return rest;
}

function toDashboardSessionRecord(session: NonNullable<ReturnType<typeof getSession>>): DashboardSessionRecord {
  const { source_path: _sourcePath, ...rest } = session;
  return rest;
}

export function toEvidenceBundle(detail: DashboardSessionDetail): DashboardEvidenceBundle {
  return {
    schemaVersion: "agentops.evidence.v1",
    kind: "session-evidence",
    session: detail.session,
    evidenceQuality: detail.evidenceQuality,
    usage: detail.usage,
    decision: detail.decision,
    riskDrilldown: detail.riskDrilldown,
    verification: detail.verification.map(toPublicCommand),
    commands: detail.commands.map(toPublicCommand),
    files: detail.files,
    risks: detail.risks,
    events: detail.events.map(({ rawJson: _rawJson, rawPayloadHash: _rawPayloadHash, ...event }) => event)
  };
}

function toPublicCommand(command: CommandRecord): DashboardPublicCommand {
  const { output: _output, ...rest } = command;
  return rest;
}
