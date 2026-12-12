import { spawnSync } from "node:child_process";

export type RevisionSnapshot = { gitHead: string; gitClean: boolean };
export type ReviewTarget = { head: string | null; dirty?: boolean };
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function revisionSnapshot(cwd: string): RevisionSnapshot | undefined {
  // One bounded status call supplies both the branch OID and tracked/untracked
  // changes. Never copy filenames from porcelain output into the capture.
  const result = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
    "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 100, maxBuffer: 256 * 1024
  });
  if (result.error || result.status !== 0) return;
  const lines = result.stdout.trimEnd().split("\n");
  const head = lines.find(line => line.startsWith("# branch.oid "))?.slice(13);
  if (!head || !objectId.test(head)) return;
  return { gitHead: head, gitClean: lines.every(line => line.startsWith("# ")) };
}

export function reviewTarget(cwd = process.cwd(), head = process.env.AGENTOPS_REVIEW_HEAD): ReviewTarget {
  if (head !== undefined && head !== "") return { head: objectId.test(head) ? head : null };
  const local = revisionSnapshot(cwd);
  return { head: local?.gitHead ?? null, dirty: local?.gitClean === false };
}

export function revisionStatus(before: RevisionSnapshot | undefined, after: RevisionSnapshot | undefined, target?: ReviewTarget): string {
  if (!before || !after || !objectId.test(before.gitHead) || !objectId.test(after.gitHead)) return "capture revision unknown";
  if (!before.gitClean || !after.gitClean) return "captured working tree had changes";
  if (before.gitHead !== after.gitHead) return "revision changed during verification";
  if (!target?.head) return "review revision unknown";
  if (before.gitHead !== target.head) return "verified an earlier or different revision " + before.gitHead;
  if (target.dirty) return "review checkout has uncommitted changes";
  return "matches reviewed revision";
}
