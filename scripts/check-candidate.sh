#!/usr/bin/env bash
# Verify a matrix row in a clean consumer directory outside the checkout.
set -euo pipefail
fixture="$PWD/${CANDIDATE_FIXTURE:-fixtures/release/$CASE_NAME.jsonl}"
mkdir "$RUNNER_TEMP/candidate"
cd "$RUNNER_TEMP/candidate"
"$AGENTOPS_BIN" init
if [ "$POLICY" = strict ]; then
  jq '.gates.requiredPassingChecks = ["test"]' agentops.config.json > strict.json
  mv strict.json agentops.config.json
fi
"$AGENTOPS_BIN" audit "$fixture" --quiet
rc=0
"$AGENTOPS_BIN" check "$CASE_NAME" --format json > gate.json || rc=$?
jq -e --arg status "$EXPECT_GATE" '.status == $status' gate.json
"$AGENTOPS_BIN" save pr --session "$CASE_NAME" --out pr.md
if [ "$EXPECT_GATE" = passed ]; then
  test "$rc" = 0
  grep -Fq 'PASS PASSED' pr.md
else
  test "$rc" = 1
  grep -Fq 'FAIL FAILED' pr.md
fi

# The rerun fixtures block on the post-test edit. A generic gate failure can hide
# a regression that cites the first, failing command instead of the passing retry.
case "$CASE_NAME" in
  codex-inspection-rerun)
    "$AGENTOPS_BIN" look "$CASE_NAME" > look.md
    "$AGENTOPS_BIN" save report --session "$CASE_NAME" --out report.md
    for summary in look.md report.md; do
      for row in 'Verification Commands | 2' 'File Edits | 2' 'Files Changed | 1'; do
        grep -Fxq "| $row |" "$summary"
      done
    done
    grep -Eq '^\| test \| Rerun needed \| .*\(exit 0\), \[step 6\]\(#event-step-6\).*src/add\.js changed at step 8 ' report.md
    grep -Eq '^\| test \| Rerun needed \| .*\(exit 0\), step 6\..*src/add\.js changed at step 8 ' pr.md
    jq -e --arg policy "$POLICY" '
      any(.checks[]; .id == "unsupported-final-claims" and .status == "failed") and
      (any(.checks[]; .id == "required-pass:test" and .status == "failed") == ($policy == "strict"))
    ' gate.json
    ;;
  claude-rerun-plain|claude-rerun-redirect)
    "$AGENTOPS_BIN" save report --session "$CASE_NAME" --out report.md
    grep -Fq '| test | Rerun needed |' report.md
    grep -Fq '(completed), [step 6](#event-step-6)' report.md
    ;;
esac

port="${CANDIDATE_PORT:-4927}"
"$AGENTOPS_BIN" open --port "$port" > dashboard.log 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$port/api/sessions/$CASE_NAME" > session.json
jq -e --arg id "$CASE_NAME" --arg status "$EXPECT_READINESS" \
  '.session.id == $id and .decision.mergeReadiness.status == $status' session.json

if [ "$CASE_NAME" = codex-inspection-rerun ]; then
  jq -e 'any(.decision.evidence[]; .id == "test" and .status == "stale" and .eventStep == 6 and .commandExitCode == 0)' session.json
fi
