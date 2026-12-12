# PR handoff pilot

Decide whether a reviewer can identify fresh passing commands, their applicability to the PR, and the next required action from the report alone. Run the candidate in advisory mode. Keep all packets, captures, keys and responses in a private directory outside version control.

## Prepare the study

1. Register 12 real PR handoffs prospectively. Include passing, failed, focused and stale checks where they occur. Record the intended head, repository policy and eligible launch before reading the generated report. Record one independent answer key from the actual commands, exits and changes. Supplement absent cases with labeled fixtures.
2. Use v3.4.7 and the candidate on identical input, policy, Git comparison and PR target. Keep each version in its own store. Generate Markdown with `agentops save pr` and the actual gate outcome with `agentops check --json`. Give the coordinator only the captures and key.
3. Create a JSON array with one object per case following the example. Each report path is relative to the manifest or absolute. Enter the independently determined expected gate separately from the observed results. For a policy that only requires an observed check and truthful claims, an honestly reported failure may pass the audit.
4. Run `bun scripts/handoff-trial.ts prepare MANIFEST NEW_DIRECTORY`. Give each reader only their packet. Both versions of each case are read once by different reviewers. Assignments alternate across cases. Keep the answer key with the coordinator.

```json
[{
  "source": "fixture",
  "truth": {"passed": ["bun test"], "revision": "unknown", "next": ["rerun:bun test"]},
  "expectedGate": "pass",
  "baseline": {"report": "old.md", "gate": "pass"},
  "candidate": {"report": "new.md", "gate": "pass"}
}]
```

## Reader instructions

Start a timer when you open a report. In its numbered row of `answers.json`, record the exact passing commands after the last recorded edit. For revision, enter `current`, `different` or `unknown`. An earlier commit is different. Missing or dirty capture data makes applicability unknown. For next actions, use `rerun:COMMAND`, `investigate:COMMAND`, or `obtain-verification`. Enter an empty array when no further action is required. Stop the timer when you have all three answers. Enter seconds and whether you opened the transcript. A transcript-assisted answer is counted separately from a report-only success.

## Score and decide

Run `bun scripts/handoff-trial.ts score DIRECTORY`. Keep real and synthetic denominators separate. The result reports assigned, answered, correct without a transcript, time, transcript opens, false passes among cases expected to block, and false blocks among cases expected to pass. A zero denominator means the class was untested. Empty responses stay unanswered. A partial or duplicate response is an input error.

The proposed decision threshold is at least 11 of 12 correct real handoffs, accuracy at least as high as the baseline, and zero observed false passes. Investigate every false block. A successful small pilot supports voluntary use in one repository. The maintainer records any enforcement decision separately.

## Recorder coverage

Maintain an independent list of expected launches, for example `[{"id":"case-01","kind":"ordinary"}]`. Use `prompted` for diagnostic launches. Separately reconcile spools, imports and error sidecars into observations such as `[{"id":"case-01","state":"imported","hookErrors":0}]`. Valid states are imported, interrupted and recovered. Preserve sidecars without matching launches in the reconciliation notes. Use private pseudonyms consistent across both files.

Run `bun scripts/handoff-trial.ts coverage REGISTER OBSERVATIONS`. Report missing launches, unmatched captures, errors and recoveries alongside the installed-hook p95 for both checkout types and the interrupted replay and selective removal results. Recorder graduation follows the existing [T1.9 criteria](../specs/forensic-recorder/tasks.md).

## Synthetic rehearsal

From the source checkout run `bun scripts/rehearse-handoff-trial.ts BASELINE_BINARY CANDIDATE_BINARY NEW_DIRECTORY`. Use absolute executable paths. The rehearsal uses six synthetic sessions in isolated stores. Pass its generated manifest through prepare and score to exercise both reader packets. The fixture target is deliberately unknown to all captures. Rehearsal numbers are excluded from the human trial.

## Rehearsal observations

On the six synthetic cases, v3.4.7 blocked one of the four sessions expected
to pass, the single-file claim. The candidate at `55dc1eda` passed all four.
Both versions blocked both sessions expected to fail. These are gate outcomes.
There were zero human responses, so reviewer accuracy and elapsed time are
unmeasured.

A separate local run of the compiled recorder at `c3da32a5` used 10 warmups
and 200 timed hook invocations per checkout. The regular checkout measured
33.2 ms p95 and the linked worktree measured 32.9 ms p95. Both imported the
finished session, recovered an interrupted spool, and retained the finished
session after selective removal. These controlled launches do not enter the
ordinary-launch denominator.
