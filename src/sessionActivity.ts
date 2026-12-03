import { isVerificationCommand, sessionVerification } from "./analyzer";
import type { AgentOpsConfig } from "./config";
import { hasRecordedOutcome } from "./ledger";
import { type getSession, legacyCodexFileCounts, type Store } from "./store";
import type { CommandRecord } from "./types";

/** Counts for the inspection and the saved session report, using the same loaded session data. */
export function sessionActivity(
  store: Store, session: NonNullable<ReturnType<typeof getSession>>, commands: CommandRecord[], fileRows: number, config: AgentOpsConfig
): { counts: Array<[string, string]>; verification: CommandRecord[] } {
  if (session.source_adapter !== "codex-exec-jsonl") {
    return {
      counts: [["Commands", String(commands.length)], ["Files Changed", String(fileRows)]],
      verification: commands.filter(command => isVerificationCommand(command, config))
    };
  }
  const files = session.codex_file_edits == null
    ? legacyCodexFileCounts(store, session.id)
    : { edits: session.codex_file_edits, paths: session.codex_changed_paths };
  return {
    counts: [
      ["Commands with Results", String(commands.filter(hasRecordedOutcome).length)],
      ["File Edits", String(files.edits ?? "Unknown")],
      ["Files Changed", String(files.paths ?? "Unknown")]
    ],
    verification: sessionVerification(store, session.id, commands, config)
  };
}
