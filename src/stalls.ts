import { type CommandContext, commandOutcome, hasRecordedOutcome, isShellExecution } from "./ledger";
import type { CommandRecord, FileChangeRecord } from "./types";

// Retry and stall rules (forensic recorder spec R2.3). Both are review signals,
// not failures: they never raise high-severity flags or touch the claim gate.
// The third R2.3 case, a failing test never re-run before a success claim, is
// the ledger's `contradicted` verdict (`contradicted-claim`).

export type StallFlag = {
  eventId: number | null;
  severity: "low" | "medium";
  category: "retry-without-change" | "repeated-edits";
  message: string;
};

const START_STATUSES = new Set(["started", "in_progress", "running"]);

/**
 * `retry-without-change`: the same shell command started again after an earlier
 * run of it failed, with no file change in between. One flag per command; medium
 * once it was retried twice. Both runs need an executed status and a recorded
 * outcome (an exit code, or a failed or success status such as `timed_out` or
 * `completed`). The command is compared exactly, after trimming leading and
 * trailing whitespace. A rerun counts only if it started after the failure's
 * result was recorded. Overlapping starts require a recorded invocation identity.
 * `repeated-edits`: one file changed at least `repeatedEditThreshold` times.
 * The caller supplies only applied file changes. The store keeps attempts for
 * session reports and existing gates, including sensitive-file checks.
 */
export function detectStalls(
  commands: CommandRecord[],
  fileChanges: FileChangeRecord[],
  options: { repeatedEditThreshold: number },
  context?: CommandContext
): StallFlag[] {
  const flags: StallFlag[] = [];
  const editRows = fileChanges.flatMap(file => file.eventId === null ? [] : [context?.resultRowIds.get(file.eventId) ?? file.eventId]);
  const shell = commands
    .filter((command) => !context || command.eventId === null || isShellExecution(context.eventTypes.get(command.eventId), context.toolNames.get(command.eventId)))
    .sort((a, b) => (a.eventId ?? 0) - (b.eventId ?? 0) || a.id - b.id);
  const openStarts = new Map<string, { start: number | null; remaining: number }>();
  const runs: Array<{ run: CommandRecord; key: string; start: number | null; outcome: number }> = [];
  for (const command of shell) {
    const row = command.eventId;
    const key = normalizeCommand(command.command);
    if (row === null || key.includes("[REDACTED:")) continue;
    const invocation = context?.invocationKeys.get(row);
    const pairingKey = JSON.stringify([key, invocation]);
    const pending = openStarts.get(pairingKey);
    const result = context?.resultRowIds.get(row);
    const linkedStart = context?.hookStartRows.get(row) ?? (result === undefined ? undefined : row);
    if (START_STATUSES.has((command.status ?? "").toLowerCase())) {
      // A linked background acknowledgement is not a start for a later run.
      if (command.exitCode !== null || linkedStart !== undefined) continue;
      if (!pending) openStarts.set(pairingKey, { start: row, remaining: 1 });
      else if (!invocation) {
        // Older captures may omit IDs. Once identical starts overlap, their
        // individual start times cannot be assigned until all have finished.
        pending.start = null;
        pending.remaining++;
      }
      continue;
    }
    const start = linkedStart ?? (pending ? pending.start : row);
    if (pending && --pending.remaining === 0) openStarts.delete(pairingKey);
    if (hasRecordedOutcome(command)) runs.push({ run: command, key, start, outcome: result ?? row });
  }

  const retries = new Map<string, { command: string; count: number; firstEventId: number | null }>();
  const lastRun = new Map<string, (typeof runs)[number]>();
  // Judge each start by what had finished at that point. Another invocation
  // can finish while the rerun is already in flight.
  const outcomes = [...runs].sort((a, b) => a.outcome - b.outcome);
  let nextOutcome = 0;
  for (const current of runs.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))) {
    const start = current.start;
    if (start === null) continue;
    while (nextOutcome < outcomes.length && outcomes[nextOutcome].outcome < start) {
      const finished = outcomes[nextOutcome++];
      lastRun.set(finished.key, finished);
    }
    const previous = lastRun.get(current.key);
    if (previous && commandOutcome(previous.run) === "failed" && !editRows.some(row => row > previous.outcome && row < start)) {
      const entry = retries.get(current.key) ?? { command: current.key, count: 0, firstEventId: current.run.eventId };
      entry.count += 1;
      retries.set(current.key, entry);
    }
  }
  for (const { command, count, firstEventId } of retries.values()) {
    flags.push({
      eventId: firstEventId,
      severity: count >= 2 ? "medium" : "low",
      category: "retry-without-change",
      message: `Command re-run ${count} time${count === 1 ? "" : "s"} after failing, with no file change in between: ${command}`
    });
  }

  const edits = new Map<string, { count: number; firstEventId: number | null }>();
  for (const file of fileChanges) {
    if (file.path.includes("[REDACTED:")) continue;
    const entry = edits.get(file.path) ?? { count: 0, firstEventId: file.eventId };
    entry.count += 1;
    if (entry.firstEventId === null || (file.eventId !== null && file.eventId < entry.firstEventId)) entry.firstEventId = file.eventId;
    edits.set(file.path, entry);
  }
  for (const [path, { count, firstEventId }] of [...edits].sort(([a], [b]) => a.localeCompare(b))) {
    if (count < options.repeatedEditThreshold) continue;
    flags.push({
      eventId: firstEventId,
      severity: "medium",
      category: "repeated-edits",
      message: `${path} was changed ${count} times in one session (threshold ${options.repeatedEditThreshold}).`
    });
  }
  return flags;
}

/** A command's identity: the exact string, with only leading and trailing whitespace trimmed. */
export function normalizeCommand(command: string): string {
  return command.trim();
}
