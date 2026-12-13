# Quality Gates

AgentOps quality gates turn an imported session into a deterministic local or
CI pass/fail decision.

Gates read only the local SQLite store and current git metadata. They do not
upload transcripts, command output, raw event payloads, or reports.

## Checking older imports

A v3.2.0 database can retain only the first 117 characters of a final response followed by three dots. If that boundary is present and the full text is unavailable, the gate fails with `final-response-completeness`. The PR report explains why the session needs review. A complete response of exactly that shape is indistinguishable from a clipped one in a summary-only store.

Run `agentops audit <original-capture> --quiet` and then `agentops check <session-id>` to reassess the session. Re-import preserves its commit links. An event citation is retained when the corresponding step can still be matched. Without the original capture or a retained final-response payload, the missing text cannot be recovered from the summary.

After upgrading, re-audit a previously imported capture to refresh stored risk
flags in inspection and reports. The quality gate reevaluates the claims ledger
on each check.

## Basic Use

```bash
./bin/agentops audit ./fixtures/sample-session.jsonl
./bin/agentops check
```

The command exits with:

- `0` when all gates pass
- `1` when any gate fails

Machine-readable output:

```bash
./bin/agentops check --save
```

GitHub-ready comment body:

```bash
./bin/agentops save pr
```

The GitHub format is stdout/file only. The CLI does not post comments; the
[GitHub Action](#github-action) can, when you opt in.

## Default Gates

Default gates fail when:

- no verification command has a recorded outcome
- any high-severity risk is present
- more than `gates.maxBlockedAttempts` (default 2) risky commands were blocked
- final success or test/lint/typecheck/build claims are unsupported,
  contradicted or stale
- a claim is unverified (`unverified-claims`, unless
  `gates.allowUnverifiedClaims` is set): no observed run can support it.
  The check's message names the tier of the claim's latest matching run:
  inferred, or observed but unable to support it, such as a narrowed
  `bun test a.test.ts` that is not one of the configured commands word for
  word. To count a narrower form, add it to `evidence.supportCommands`.
- generated-file churn is above the configured threshold

An unfinished command, including a Claude tool call without a result or a Codex start without a completion, cannot satisfy a verification requirement. A recorded failure proves the check ran. The verification gate reports its failure count, and a later success claim is checked against the ledger.

Forensic inferred commands are review evidence, not observed proof.

To require a passing outcome before handoff, set
`gates.requiredPassingChecks` to an array of check kinds such as
`["test", "lint"]`. The default is empty. Each selected kind requires a fresh,
observed passing run before the final response, even if the response makes
no claim about it. A later failure of that kind or an intervening edit requires
a successful rerun. A passing lint run cannot clear a failed test. Supported
kinds are `test`, `lint`, `typecheck` and `build`.

## Claims Ledger

Each test, lint, typecheck or build claim in the final response gets a verdict
from the runs recorded before it:

| Verdict | When | Risk flag |
| --- | --- | --- |
| `supported` | The latest relevant run is a passing run that can support the claim | none |
| `contradicted` | The latest relevant run failed | `contradicted-claim` |
| `stale` | A passing run predates or overlaps an applied file change | `stale-verification` |
| `unverified` | Only inferred evidence matches the claim (see [Evidence tiers](#evidence-tiers)) | `unverified-claim` |
| `unsupported` | No relevant run of any tier was recorded | `missing-<kind>-evidence` |

### Single-file test claims

A final response can state a narrow claim on its own line, for example
``Tests in `test/math.test.ts` passed.`` The ledger checks the exact
`bun test test/math.test.ts` invocation and its recorded outcome. It also
accepts an explicit declaration in this format:

````text
```agentops-claims
[{"kind":"test","command":"bun test test/math.test.ts"}]
```
````

Use a repository-relative test filename. The scoped result applies only to
that invocation. Other prose claims and required passing checks are evaluated
independently. Unknown scope continues through the ordinary claim rules.

### Evidence tiers

Every command and tool call is stored with an evidence tier, decided at
import (`evidence_tier` on the `commands` and `tool_calls` rows):

- **Observed**: a call from a structured source (recorder spool, Claude Code
  stream or hooks, Codex exec JSON, generic JSONL) with an exit code or a
  terminal status. An observed run still counts as evidence, for a claim or
  for the verification prerequisites, only with its own recorded outcome (see
  below): a bare `completed` status is not one.
- **Inferred**: anything parsed from plain text, including a pasted
  `$ bun test` line followed by `Process exited with code 0`; any event its
  adapter marked inferred; and any call with no outcome of its own, since a
  structured format alone cannot establish that the call completed.

For Codex exec, a single literal configured command recorded inside an absolute
`/bin/sh`, `/bin/bash` or `/bin/zsh` login-shell invocation with `-lc` and a
single-quoted plain command is matched by its inner command. The citation keeps
the recorded shell invocation. Compound shell programs remain unverified.

Only an observed shell run of a configured command, word for word, supports a
claim. When no such run decides a claim but matching runs exist that cannot
(inferred, extra arguments or a wrapper, a call that is not a shell execution,
or a result recorded after the final response), the verdict is `unverified`
and cites the latest of them, with its outcome shown as unknown when none was
recorded before the final response. Unknown is never a pass. A failed run
counts against a claim whatever its tier, including a failing exit code that
text attributes to a command.

Inferred commands never satisfy `requireVerification` or
`requiredVerificationCommands`, and never back a general success claim such as
"Implemented." The dashboard's readiness and verification count use the same
rule. `agentops check` evaluates the general success claim from the stored
final response and commands each time it runs, so a session stored by an
earlier version is judged by the current rule without re-import. In a plain-text import, claims are read from every
line outside a user turn (shell prompts aside), not only the last marked
response.

`unverified` claims fail the separate `unverified-claims` check, whatever
`allowUnsupportedFinalClaims` says, and are not also counted as unsupported.
The check counts the ledger's verdicts, so suppressing the `unverified-claim`
risk hides it from the risk list but does not pass the check. A repository
that accepts text-derived evidence can set
`gates.allowUnverifiedClaims: true`. The check then passes, but the CLI, PR
comment and dashboard still show the claim as `unverified`, and the dashboard
still asks for review.

The opt-in never applies to a plain-text transcript (`forensic-text`). In plain
text, which command an exit code belongs to, and whether a line reports one at
all, is a guess, and a wrong guess could hide a failure. Claims in a pasted
transcript need observed evidence from a structured capture.

Stores written before tiers existed are classified on read. Rows from the
`forensic-text` adapter, with an `inferred` status or retained `inferred`
provenance, or without an outcome, are inferred. A generic JSONL row whose raw
payload was not retained is also inferred, because its provenance cannot be
recovered: re-import the capture with `agentops audit` to classify it.

A run counts only with its own recorded outcome: an exit code, an explicit
failed status (`failed`, `error`, `timed_out`, `cancelled`, `interrupted`,
`killed`, `aborted`), or, for Claude Code stream sessions, the `tool_result`
linked to the call. A status such as `completed` with none of these is not
evidence, so a tool call that only carries a command (an MCP lookup, a file
write), a generic command without an exit code, and Claude Code calls from
stores written before results were linked never count. A run fails when it
reports a non-zero exit code or a failed status. Denied, declined, inferred
and still-running commands never count. The verdict cites the run it rests on
by `eventId`, or by stored event row for sessions recorded without event IDs.
A claim that fails, then passes on a re-run, is supported.

Freshness uses the recorded session, which has no dependency graph. Any recorded, applied file change before the claim can affect a project check. The report keeps the earlier pass and identifies the latest change that needs a rerun. Reads, inferred or unsuccessful edits, and changes after the final response do not invalidate that claim. A new matching run started after the change and completed before the claim supplies the current verdict.

The session report (`agentops save report`) and PR comment (`agentops save pr`)
show each ledger verdict and cite its timeline step when evidence exists. The
dashboard uses those verdicts for claimed checks. Inferred evidence has its own label.

Evidence is asymmetric, so no rule can hide a failure:

- **Against a claim:** any failed run whose command mentions the kind anywhere
  (`bun test`, `go test -run X`, `cd app && bun test`, `bun test > log`, a
  search for the words), or is one of the kind's configured commands
  (`bun run ci` when configured for tests), counts as a failing run, whatever
  its shape.
- **For a claim:** only a passing shell execution of one of the kind's
  configured commands, word for word, counts. A shell execution is a generic
  `command` event, or a tool call named exactly `Bash`, `shell`,
  `exec_command`, `local_shell` (or Codex's `functions.<name>` form), or with
  no tool name. MCP tools whose name merely ends in a shell word, file writes
  and other tools never count. Commands must be plain printable ASCII: a
  non-breaking space or tab never matches. The built-in lists include
  `bun test`, `npm test`, `npm run test`, `pytest`, `make test`,
  `bun run lint`, `tsc --noEmit`, `bun run build` and their package-manager
  equivalents. Extra arguments (`bun test a.test.ts`, `pytest -q`),
  environment assignments (`CI=1 bun test`, `MAKEFLAGS=n make test`), dry runs
  (`make test --just-print`), other scripts (`npm run TEST`) and wrappers
  (`sh -c '...'`, `npx tsc`) never support a claim. A repository that uses
  other forms lists them in `evidence.supportCommands` (see
  [CONFIGURATION.md](CONFIGURATION.md)); a kind listed there replaces its
  built-in list. Configured entries are trusted as written; only shell syntax, `!` negation and
  the non-executing flags `-h`, `--help`, `-V`, `--version`, `--dry-run`,
  `--list` and `--collect-only` are refused, and `agentops check --config`
  reports them; they never match.

For Claude Code stream captures, an observed Bash command such as `bun test 2>&1`
can support the same claim as `bun test`. The ledger accepts a single trailing
`2>&1` separated by spaces and keeps the recorded spelling in its citation.
The gate and ledger apply this rule to previously imported sessions. To refresh
the risk flags saved at import time and shown by `agentops look`, run
`agentops audit <original-capture.jsonl> --quiet` again.

A run counts only once its result is recorded before the final response: a
still-running command, a Claude Code tool call without a `tool_result`, or a
result recorded after the final response is not evidence. Runs are ordered by
when their outcome was recorded: on their own row when they carry an exit code
or failed status, otherwise at their linked result. For Claude Code, a `tool_result` belongs to
the most recent call with that id before it, and a call's outcome is its first
result, so reused ids never share outcomes.

A standalone disclosure such as “I did not run lint.” makes no success claim. Other statements in the response still count.

Claim detection is response-level and errs toward finding claims. A kind is
claimed when its subject (for example "test" or "lint") and any of its success
words ("passed", "clean", "green", ...) both appear anywhere in the final
response or its summary, even when negated, hedged or in different sentences.
"Tests failed. Lint passed." therefore claims both tests and lint. The ledger
reads the full final response when the store has it, together with the stored
summary.

Before the ledger, any run that mentioned the kind supported a claim, including
a failed one and one with extra arguments (`bun test a.test.ts`). Two changes
restore parts of that behavior, and each restores only its own part:

- To accept a claim after a failing run, suppress the new flag:

  ```json
  { "suppressions": [{ "category": "contradicted-claim", "reason": "Accept claims after failing runs." }] }
  ```

- A suppression does not make a command a supporting run. A passing run whose
  command is not on the kind's support list (extra arguments, a different
  script) still leaves the claim unsupported and fails the gate. List every
  command that runs your checks in `evidence.supportCommands`
  ([CONFIGURATION.md](CONFIGURATION.md)), for example
  `{ "evidence": { "supportCommands": { "test": ["bun test", "bun test a.test.ts"] } } }`.

## Retry And Stall Signals

Two review signals flag a session that went in circles. They never fail a gate
on their own (neither is high severity or a claim category), but they show up
with the other risks:

| Flag | When | Severity |
| --- | --- | --- |
| `retry-without-change` | The same shell command started again after a run of it failed (non-zero exit code or a failed status such as `failed` or `timed_out`), with no applied file change in between | low for one retry, medium for two or more |
| `repeated-edits` | One file had at least `risk.repeatedEditThreshold` applied changes (default 6) | medium |

What counts:

- Both runs need an executed status and a recorded outcome: an exit code, or
  a failed or success status. Denied, declined, skipped, inferred, started,
  in-progress and unanswered (`no_result`) runs never count, even when they
  carry an exit code. A run with neither a status nor an exit code does not
  count. A timeout is a failure, so a timeout followed by a successful rerun is
  a retry. Tool calls other than shell runs do not count.
- Two runs are the same command when their command strings match exactly
  after trimming leading and trailing whitespace. Internal whitespace is not
  collapsed, so `bun  test` and `bun test` are different commands. Commands
  and file paths containing a redaction placeholder cannot establish identity
  and are excluded from same-command and same-file counts.
- Only file changes with evidence they landed count, both toward
  `repeated-edits` and as the change that separates a failure from its rerun.
  Failed, denied, skipped, inferred and unanswered edits can still appear
  in the session file list and inform existing gate checks. They do not count
  as applied edits for either stall signal.

A rerun counts when the latest outcome available at its recorded start was a
failure. Claude hooks and Codex item records identify starts by invocation and
agent. Claude stream calls link to their result, including the result that
confirms an edit landed. When a capture omits invocation IDs and identical
starts overlap, the rule skips retries whose start time is ambiguous.

A failing test that is never re-run before a success claim is the ledger's
`contradicted` verdict above.

## Blocked Attempts

A destructive or permission-changing command that was denied (by a permission
rule or the user) or declined (by the agent runtime's approval policy) never
ran. It raises a low `blocked-attempt` flag instead of `destructive-command`
(high) or `permission-change` (medium). One blocked attempt is information:
the guardrail worked. Repeated attempts fail the `max-blocked-attempts` gate
once they exceed `gates.maxBlockedAttempts`. A Codex command start without an
exit code does not count as observed verification. A declined invocation
cannot satisfy either the general or a configured required-command check.
Older Codex imports can lack the invocation IDs that link a start to its
decline. Re-import the original JSONL with `agentops audit` to recover those
IDs. If the original evidence is unavailable, an unpaired start still counts
as a potential execution.

Commands that ran are unchanged: an executed `rm -rf` is still a high
`destructive-command`. To count blocked commands as if they had run, as v3.2
did, set `risk.treatBlockedAsExecuted` to `true`.

## Configuration

Configure gates in `agentops.config.json`:

```json
{
  "schemaVersion": "agentops.config.v1",
  "gates": {
    "requireVerification": true,
    "requiredVerificationCommands": ["test", "lint"],
    "maxHighSeverityRisks": 0,
    "maxBlockedAttempts": 2,
    "allowUnsupportedFinalClaims": false,
    "allowUnverifiedClaims": false,
    "maxGeneratedFileChurnLines": 20,
    "generatedFilePatterns": ["generated", "dist", "build"]
  }
}
```

`requiredVerificationCommands` matches text from recognized verifier invocations. For
example, `"lint"` matches `bun run lint`. The gate recognizes direct test runs, including literal commands inside
a recorded `sh`, `bash` or `zsh -lc` wrapper. Quoted arguments, a leading
`cd dir &&`, absolute runner paths, and redirected or piped output can still
provide evidence that the runner was invoked. A required task matches the runner
and its arguments (for Make, its goals). A `cd` directory, a Make `-C` directory,
a redirection target, and text from a following echo are excluded. The classifier handles foreground
runs. A successful foreground `&&` chain provides evidence for each recognized
runner reached through recognized setup or other runners, including one whose
output is piped. A trailing `&& echo ok` or a final semicolon preserves that
evidence.
A fallback such as `|| true` or an independent command after a semicolon
can hide a skipped runner, so the final status cannot establish that it ran.
Recognized setup includes literal `cd`, `git status`, `set -e`
and `export CI=value`. The classifier recognizes `time` and the
`python -m pytest`, `uv run pytest` and `poetry run pytest` launchers.
For a single-line command, the classifier accepts trailing LF characters
(`\n`) and a shell comment starting at a word boundary on that line.
CRLF, indentation after a newline, and other multi-line scripts (including
a leading or standalone comment line) can leave a run unclassified.
A fallback or pipeline after a shell wrapper can also mask the outcome of a
conditional run inside the wrapper. Sourced scripts, dynamic shell expressions, other shell setup, background
launches and privilege wrappers can leave a run unclassified.
Printing `echo bun test` cannot satisfy either verification check. For Make,
the gate looks for a configured goal and accepts ordinary options such as
`-j4` and `-C dir`. Dry-run options, explicit Make flag variables, and
unrecognized Make options leave the verification requirement unsatisfied.

`generatedFilePatterns` is a simple case-insensitive path substring match.

## GitHub Action

The repository is itself a GitHub Action. It installs a pinned AgentOps
release binary, audits each artifact, runs `agentops check --format github`,
writes the results to the job summary, and fails the job when any gate fails. The summary and optional sticky comment include the claim verdict, command, recorded outcome, and timeline step. Up to five additional failed verification runs appear separately from the claim verdicts.

Example workflow:

```yaml
name: AgentOps Gate

on:
  pull_request:

permissions:
  contents: read

jobs:
  agentops-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Produce or restore the agent run artifact here, for example:
      # codex exec --json "review the current diff" > codex-session.jsonl
      - uses: DevenDucommun/agentops-workbench@v3.4.0
        with:
          artifact: codex-session.jsonl
          version: v3.4.0
```

| Input | Default | Meaning |
| --- | --- | --- |
| `artifact` | required | Artifact paths or globs, newline- or space-separated. A path that matches nothing fails the gate. |
| `version` | `latest` | AgentOps release tag to install. Pin it for reproducible gates. |
| `agentops-path` | empty | Use an existing `agentops` executable instead of installing. |
| `config` | `agentops.config.json` | Config used by both `audit` and `check`. |
| `fail-on-gate` | `true` | Fail the job when any gate fails. |
| `comment` | `false` | Post or update one sticky PR comment with the result. Needs `pull-requests: write`. |
| `comment-key` | empty | Keep a separate sticky comment for this key (letters, digits, `.`, `_`, `-`; at most 64 characters), so several gates on one pull request do not overwrite each other. |
| `github-token` | `github.token` | Token used only for `comment`. |

Outputs: `status` (`passed` or `failed`), `failed` (count of failing
artifacts), and `report` (path to the combined Markdown report). With
`comment: true`, also `comment-id` (the sticky comment's id) and
`comment-action` (`created` or `updated`).

The CLI never posts to GitHub. Only the Action posts, and only with
`comment: true`. The sticky comment starts with `<!-- agentops-gate -->` and is
updated in place on later runs. With `comment-key: <key>` it starts with
`<!-- agentops-gate:<key> -->` instead, and only runs with the same key update
it.

Artifacts are treated as untrusted input. The Action keeps its SQLite
databases and reports under `$RUNNER_TEMP`, never in the repository checkout,
and it never uses artifact content (such as session ids) in file paths,
command arguments, or log output. A malformed artifact fails only its own gate;
the remaining artifacts are still checked.

## Manual CI Workflow

Without the Action, a workflow can import an artifact, run the gates, and
upload only the generated reports:

```yaml
name: AgentOps Gate

on:
  pull_request:

jobs:
  agentops-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - run: ./bin/agentops audit ./fixtures/sample-session.jsonl
      - run: ./bin/agentops check --save
      - run: ./bin/agentops save pr
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: agentops-reports
          path: |
            agentops-gate.json
            agentops-pr-comment.md
```

Use ignored local paths such as `.agentops/captures/` for raw captures. Upload
sanitized gate/report outputs only when needed.

### Reviewed revision

The PR report, CLI gate and dashboard show the revision against which recorded
runs are being reviewed. The Action uses the PR head even when its checkout
contains a synthetic merge. Locally, set `AGENTOPS_REVIEW_HEAD` to an exact
commit SHA to compare with a specific commit. Otherwise the reviewer sees the
current checkout, including whether it has uncommitted changes.

For supported literal Bash invocations the Claude recorder samples Git status
before and after execution. A pair of clean observations at the same reviewed
commit supports a revision match. A dirty observation, moved head, missing
tool boundary or legacy capture calls for confirmation or a rerun. Status
uses Git-visible changes, including untracked files. Ignored files, external
dependencies and transient changes between observations remain outside this
comparison. Revision information is advisory and preserves the historical
command outcome and existing policy exit code.
