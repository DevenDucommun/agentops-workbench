import { isVerificationCommand, sessionVerification } from "./analyzer";
import type { AgentOpsConfig } from "./config";
import type { GateCheck } from "./gate";
import { displayGitPath, type GitChange } from "./git";
import { commandOutcome, getCommandContext, getRunStartRows } from "./ledger";
import { getUnconfirmedFileEvents, type getSession, type Store } from "./store";
import type { CommandRecord, FileChangeRecord } from "./types";

export type Handoff = { label: string; passed: string[]; additional: string[]; policyCount: number; next: string };

export function gitPathSpan(path: string): string {
  // Quote literal quotation marks too, so they cannot mimic a quoted name.
  const display = displayGitPath(path);
  const literal = /["\r\n\t]|^\s|\s$/.test(display) ? JSON.stringify(display) : display;
  return codeSpan(literal);
}

export function codeSpan(text: string): string {
  let width = 1;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  const value = text.replace(/[\r\n]+/g, " ");
  const padding = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${padding}${value}${padding}${fence}`;
}

/** Compare the latest observed outcome of each check with the last recorded edit. */
export function verificationHandoff(store: Store, session: NonNullable<ReturnType<typeof getSession>>, data: {
  commands: CommandRecord[]; files: FileChangeRecord[]; gitChanges: GitChange[]
}, config: AgentOpsConfig, checks: GateCheck[]): Handoff {
  const sessionId = session.id;
  const context = getCommandContext(store, sessionId);
  const starts = getRunStartRows(context, session.source_adapter, data.commands);
  const linkedResults = session.source_adapter === "claude-code-stream-json";
  const unconfirmed = getUnconfirmedFileEvents(store, sessionId);
  const timedPaths = new Set<string>();
  let lastEdit = 0;
  let lastPath = "";
  let missingOrder = false;
  for (const file of data.files) {
    if (file.eventId === null) {
      missingOrder = true;
      continue;
    }
    if (unconfirmed.has(file.eventId) || session.source_adapter === "forensic-text") continue;
    timedPaths.add(file.path);
    const row = (linkedResults && context.resultRowIds.get(file.eventId)) || file.eventId;
    if (row > lastEdit) {
      lastEdit = row;
      lastPath = file.path;
    }
  }

  // A project's literal CI script is useful handoff evidence even when its
  // repository policy does not count it as a required verifier.
  const summaryConfig = { ...config, evidence: { ...config.evidence, verificationCommands: [...config.evidence.verificationCommands, "ci"] } };
  const runs = sessionVerification(store, sessionId, data.commands, summaryConfig, context)
    .filter(run => isVerificationCommand(run, config) || /^(?:bun|npm|pnpm|yarn) run ci$/.test(run.command.trim()));
  const latest = new Map<string, { run: CommandRecord; end: number }>();
  for (const run of runs) {
    const end = (linkedResults && run.eventId !== null && context.resultRowIds.get(run.eventId)) || run.eventId || 0;
    const prior = latest.get(run.command);
    if (!prior || end > prior.end || (end === prior.end && commandOutcome(run) === "failed")) {
      latest.set(run.command, { run, end });
    }
  }
  const passed: string[] = [];
  const additional: string[] = [];
  const actions: string[] = [];
  for (const { run } of latest.values()) {
    const name = codeSpan(run.command);
    const start = run.eventId === null ? null : starts.get(run.eventId) ?? run.eventId;
    if (commandOutcome(run) === "failed") actions.push(`Investigate the failed check ${name}.`);
    else if (missingOrder || start === null) actions.push(`Confirm when ${name} passed relative to the edits.`);
    else if (lastEdit && start <= lastEdit) actions.push(`Rerun ${name} after the recorded edit to ${gitPathSpan(lastPath)}.`);
    else {
      passed.push(name);
      if (!isVerificationCommand(run, config)) additional.push(name);
    }
  }

  for (const check of checks) {
    if (check.status === "failed") actions.push(`${check.label}: ${check.message}`);
  }
  const unmatched = data.gitChanges.filter(change => !timedPaths.has(change.path));
  if (unmatched.length) actions.push(`Confirm verification for ${unmatched.map(change => gitPathSpan(change.path)).join(", ")}. The capture has no confirmed edit for these paths.`);
  const label = lastEdit ? "Passed after the last recorded edit" : "Recorded passes";
  const next = actions.length ? actions.join(" ") : passed.length ? "No rerun indicated by the recorded checks and edits." : "Obtain a recorded verification result.";
  return { label, passed, additional, next, policyCount: runs.filter(run => isVerificationCommand(run, config)).length };
}

export function formatHandoff(handoff: Handoff): string {
  const additional = handoff.additional.length ? " Additional passing commands outside that count: " + handoff.additional.join(", ") + "." : "";
  return `**${handoff.label}:** ${handoff.passed.join(", ") || "None established."}\n\n**Repository verification:** ${handoff.policyCount} recorded run(s) counted by policy.${additional}\n\n**Next:** ${handoff.next}`;
}
