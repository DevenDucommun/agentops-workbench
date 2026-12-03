import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCodexExecJsonl } from "../src/codexExec";
import { evaluateQualityGate } from "../src/gate";
import { generateSessionInspection } from "../src/inspect";
import { generateMarkdownReport } from "../src/report";
import { ingestTranscript, migrate } from "../src/store";

const fixture = readFileSync(join(import.meta.dir, "../fixtures/codex-inspection-rerun.jsonl"), "utf8");

function withCapture(input: string, check: (store: { db: Database; path: string }, sid: string) => void) {
  const db = new Database(":memory:");
  try {
    migrate(db);
    const store = { db, path: ":memory:" };
    const { sessionId } = ingestTranscript(store, parseCodexExecJsonl("codex.jsonl", input));
    check(store, sessionId);
  } finally {
    db.close();
  }
}

test("inspection counts the two completed runs and two edits while the ledger cites the rerun", () => {
  withCapture(fixture, (store, sid) => {
    const look = generateSessionInspection(store, sid);
    const report = generateMarkdownReport(store, sid);
    for (const row of ["Commands with Results | 2", "Verification Commands | 2", "Files Changed | 1", "File Edits | 2", "Events | 9"]) {
      expect(look).toContain(`| ${row} |`);
      expect(report).toContain(`| ${row} |`);
    }
    expect(look).toContain("5. **tool_call**");
    expect(look).toContain("6. **tool_call**");
    expect(look).toContain("7. **file_edit**");
    expect(look).toContain("8. **file_edit**");
    const evidence = report.split("## Tests And Verification Evidence")[1].split("## Claims Ledger")[0];
    expect(evidence.match(/^- /gm)).toHaveLength(2);
    expect(evidence).toContain("exit 0");
    expect(evidence).toContain("exit 1");
    expect(report).toContain("| test | Rerun needed |");
    expect(report).toContain("[step 6](#event-step-6)");
    expect(report).toContain("changed at step 8");
    expect(evaluateQualityGate(store, sid).status).toBe("failed");
  });
});

test("inspection preserves distinct path counts through redaction and handles old stores", () => {
  // Build synthetic home paths at runtime. Two separate completed edits have indistinguishable stored paths.
  const home = ["", "home", "example"].join("/");
  const records = [
    { type: "thread.started", thread_id: "privacy" },
    ...["completed", "in_progress", "failed"].map(status => ({
      type: status === "in_progress" ? "item.started" : "item.completed",
      item: { type: "file_change", status, changes: ["a.js", "b.js"].map(name => ({ kind: "update", path: home + "/" + name })) }
    })),
    { type: "item.started", item: { type: "command_execution", command: "bun test", status: "in_progress" } }
  ];
  withCapture(records.map(record => JSON.stringify(record)).join("\n"), (store, sid) => {
    const look = generateSessionInspection(store, sid);
    expect(look).toContain("| File Edits | 2 |");
    expect(look).toContain("| Files Changed | 2 |");
    expect(look).toContain("| Verification Commands | 0 |");
    expect(look).not.toContain(home);
    store.db.exec("ALTER TABLE sessions DROP COLUMN codex_file_edits");
    store.db.exec("ALTER TABLE sessions DROP COLUMN codex_changed_paths");
    const legacy = generateSessionInspection(store, sid);
    expect(legacy).toContain("| Files Changed | Unknown |");
    expect(legacy).toContain("| File Edits | 2 |");
    const legacyReport = generateMarkdownReport(store, sid);
    expect(legacyReport).toContain("| Files Changed | Unknown |");
    expect(legacyReport).toContain("| File Edits | 2 |");
    store.db.exec("ALTER TABLE file_changes DROP COLUMN status");
    expect(generateSessionInspection(store, sid)).toContain("| File Edits | Unknown |");
  });
});
