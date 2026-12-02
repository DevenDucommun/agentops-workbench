import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

// #174: the hosted sticky-comment test must never run twice at once on one pull
// request. Overlapping runs could each create a comment (case 1) or change the
// other gate comments mid-test (case 2).
const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", ".github", "workflows", "action-comment.yml"), "utf8")) as {
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, { env?: Record<string, string> }>;
};

test("#174: one hosted comment test per pull request at a time, never cancelled mid-run", () => {
  expect(workflow.concurrency?.group).toBe("action-comment-test-${{ github.event.pull_request.number }}");
  // Queued, not cancelled: a cancelled run would skip its cleanup step.
  expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
});

test("#174: each run's comment key is unique to its run and attempt", () => {
  // Case 3 (another writer reusing this run's exact key) needs the run ID and
  // attempt, which no other run of this workflow shares.
  const env = workflow.jobs["sticky-comment"]?.env ?? {};
  expect(env.COMMENT_KEY).toBe("action-comment-test-${{ github.run_id }}-${{ github.run_attempt }}");
  expect(env.MARKER).toContain(env.COMMENT_KEY ?? "missing");
});
