# CLI Reference

AgentOps Workbench is local-first. Commands read session artifacts from disk, store normalized data in SQLite, and write reports to stdout.

For native Claude Code, Codex, and PAI/KAI-style artifact capture patterns, see
[Capture guide](CAPTURE_GUIDE.md).

The documented command surface is stable in `v2.0.0`. See
[Compatibility policy](COMPATIBILITY.md) for compatibility guarantees and
experimental boundaries.

## Commands

## Simple Workflow

Use AgentOps in one of two modes, then inspect, check, save, or open the
results.

For a new audited run, start the agent through AgentOps:

```bash
agentops run codex "review the current diff"
agentops look
agentops check
agentops save
```

or:

```bash
agentops run claude "review the current diff"
agentops look
agentops check
agentops save
```

For after-the-fact audit, import an existing session artifact:

```bash
agentops audit path/to/session.jsonl
agentops look
agentops check
agentops save
```

AgentOps does not need a background service. For live capture, it must launch
the agent command so it can save the JSONL stream. For retrospective audit, it
only needs the saved artifact. Native JSONL remains the recommended source for
full-fidelity review. Plain text transcripts are accepted as lower-confidence
forensic imports when JSONL is unavailable:

```bash
agentops audit path/to/transcript.txt
```

For a local synthetic demo:

```bash
agentops init
agentops demo
agentops look
agentops check
agentops open
```

Running `agentops` with no arguments prints `agentops status`.

### `agentops init`

Applies safe local setup, runs readiness checks, and prints one recommended
next command.

```bash
agentops init
```

The setup creates `.agentops/`, ensures `.agentops/` is ignored by git, and
writes `agentops.config.json` only when it is missing. Existing config files are
not overwritten.

### `agentops doctor`

Checks local readiness and prints the next recommended command.

```bash
agentops doctor
agentops doctor --fix
```

The check covers the Bun runtime, git checkout state, `.agentops/` ignore
status, config validity, SQLite store path, stored sessions, and whether Codex
and Claude CLIs are available on `PATH`.

With `--fix`, doctor applies the same safe local setup fixes as `agentops init`
before running checks.

### `agentops demo`

Imports synthetic demo sessions and prints the fastest inspection, quality
check, and dashboard next steps.

```bash
agentops demo
agentops demo --serve
agentops look sample-session
agentops check sample-session
agentops open --host 127.0.0.1 --port 4927
```

The demo uses only public synthetic fixtures and prints the dashboard URL. With
`--serve`, it starts the local dashboard after importing fixtures.

### `agentops status`

Prints the latest session, quality gate summary, recent sessions, and next
recommended commands.

```bash
agentops
agentops status
```

### `agentops look`

Shows what happened in the latest session or a named session.

```bash
agentops look
agentops look sample-session
```

For Codex sessions, both `agentops look` and `agentops save report` count commands with recorded results, observed
verification runs, completed file edits (one per path in a patch), and distinct
changed paths. A second edit to the same path increases only the edit count.
The timeline keeps starts, completions and unfinished attempts. New imports
count distinct paths before privacy redaction. Older stores show `Unknown`
when they lack the outcomes or paths needed for an exact count. Re-audit the
original capture to refresh those counts.

Use `agentops look` (the `show` alias was removed in v2.0.0).

### `agentops check`

Runs deterministic quality gates for the latest session or a named session.

```bash
agentops check
agentops check sample-session
agentops check --json
agentops check --save
agentops check --format github --save
```

Formats are `text`, `json` (default for `--save`/`--json`), and `github`. The
GitHub format is a PR-comment Markdown body; it is written to a file or stdout
and never posted to GitHub.

`--save` writes a default file whose name matches the format:
`agentops-gate.json` (json), `agentops-gate-comment.md` (github), or
`agentops-gate.txt` (text). Use `--out <file>` to override.

### `agentops save`

Writes review artifacts with default filenames so users do not need to remember
format and output flags.

```bash
agentops save
```

Default bundle:

- `agentops-report.md`
- `agentops-pr-comment.md`
- `agentops-gate.json`
- `agentops-session.json`

Specific saves:

```bash
agentops save report
agentops save pr
agentops save json
agentops save json --repo
agentops save json --format openinference
agentops check --save
agentops save pr custom-pr-comment.md
```

### `agentops open`

Starts the local dashboard.

```bash
agentops open
agentops open --port 4930
agentops open --check
```

Use `agentops open` (the `dashboard` command was removed in v2.0.0).

### `agentops mcp`

Starts the local read-only MCP server over stdio.

```bash
agentops mcp
```

The MCP server exposes stored AgentOps evidence to compatible local clients. It
supports session listing, session inspection, session reports, quality gates,
and repo reports. It does not ingest artifacts, capture provider output, post to
GitHub, or read private transcript stores. See [MCP server](MCP.md).

### `agentops audit`

Imports an artifact, prints the session inspection, evaluates quality gates, and
exits non-zero when the gate fails.

```bash
agentops audit path/to/session.jsonl
agentops audit path/to/transcript.txt --out audit.md
```

An artifact without an embedded session id gets the id `<file stem>-<32 hex digits
of its content hash>`, so two different files with the same name stay separate and
re-importing the same file replaces its earlier import. Session ids are redacted like
any other stored text, so when that id would look like a credential (`task-<hex>`
contains `sk-<hex>`), the separator becomes `_` or `~` instead (`task_<hex>`); when
the file stem itself would be redacted (an email address in the name), the id is
the adapter's default stem plus a hash over the file name and the content (for
example `forensic-session-<hex>` for a plain-text import). `agentops sessions`
lists the ids actually stored. Upgrade note: re-importing
such an artifact after upgrading from a version that used the basename-only id
creates a new 32-hex id and leaves the old basename-only session in the store
until you remove it.

### `agentops run`

Runs Codex or Claude Code in machine-readable mode, captures the session stream
to an ignored local JSONL file, ingests it into the local SQLite store, and
prints the next review commands. This is the recommended entrypoint for a new
run.

```bash
agentops run codex "review the current change"
agentops run claude "review the current change"
```

Add `--no-ingest` to write the JSONL artifact without ingesting it, or
`--dry-run` to print the provider command without invoking it:

```bash
agentops run codex "review the current change" --no-ingest \
  --output .agentops/captures/codex-session.jsonl
agentops run codex "review the current change" --ephemeral --dry-run
agentops run claude "review the current change" --include-hook-events --dry-run
```

Codex runs invoke `codex exec --json`. Supported Codex options are
`--ephemeral`, `--sandbox`, `--model`, and `--profile`.

Claude runs invoke `claude -p --output-format stream-json --verbose`.
Supported Claude options are `--include-hook-events`, `--no-session-persistence`,
`--model`, and `--permission-mode`.

The captured JSONL artifact is written from provider stdout only. Provider
stderr remains separate so progress output does not contaminate the artifact.

### `agentops adapters`

Lists supported adapters.

```bash
agentops adapters
```

Use `--input` to inspect detection diagnostics for a source artifact:

```bash
agentops adapters --input ./fixtures/codex-session.jsonl
agentops adapters --input ./fixtures/forensic-terminal-transcript.txt
```

For forensic text, diagnostics include observed command, inferred command, file
mention, and provider-marker signals so users can judge transcript strength
before import.

### `agentops audit ... --quiet` (ingest only)

`agentops audit <artifact>` ingests an existing artifact and prints the verdict
(inspection + quality gate). Add `--quiet` to ingest only — no inspection or
gate — for scripting or for loading an artifact before viewing it with `look`
or `open`:

```bash
agentops audit ./fixtures/sample-session.jsonl --quiet
agentops audit ./fixtures/pai-export-session.jsonl --quiet
agentops audit ./fixtures/claude-code-stream-session.jsonl --quiet
agentops audit ./fixtures/codex-exec-session.jsonl --quiet
agentops audit ./fixtures/forensic-terminal-transcript.txt --quiet
```

Forensic plain-text import uses the `forensic-text` adapter. It labels
shell-prompt commands as `observed`, labels narrative command and file mentions
as `inferred`, and flags final-answer-only transcripts as weak evidence. The
ingest summary reports observed/inferred command and file counts and warns when
a transcript is too weak for meaningful verification.

Real terminal logs can include shell prompts, local paths, environment output,
copied secrets, account names, and private project names. Keep raw transcripts
in ignored local paths until redaction has been reviewed.

The `capture` and `import` commands were removed in v3.0.0: use `agentops run`
(with `--no-ingest` for capture-only) and `agentops audit` (with `--quiet` for
ingest-only).

### `agentops config --check`

Validates the local config file without ingesting a session.

```bash
agentops config --check
agentops config --check --config ./agentops.config.json
```

The command catches malformed suppressions and risky raw-payload settings such
as storing raw payloads without redaction and payload hashes.

### `agentops sessions`

Lists recently ingested sessions.

```bash
agentops sessions
agentops sessions --limit 5
```

### Inspecting and saving (use the simple verbs)

`v2.0.0` removed the standalone `inspect`, `review`, `report`, `export`, `gate`,
`repo-report`, `pr`, and `dashboard` commands. Each is now reached through a
simple verb:

| Old command | Use instead |
| --- | --- |
| `agentops inspect <id>` / `agentops review <id>` | `agentops look <id>` |
| `agentops report <id> --out f.md` | `agentops save report <id> --out f.md` |
| `agentops export <id> --format json` | `agentops save json <id> --out f.json` |
| `agentops export <id> --format json --scope repo` | `agentops save json --repo <id> --out f.json` |
| `agentops export <id> --format openinference-json` | `agentops save json --format openinference <id> --out f.json` |
| `agentops gate <id>` | `agentops check <id>` |
| `agentops gate <id> --format json\|github` | `agentops check <id> --format json\|github` |
| `agentops repo-report <id> --format github` / `agentops pr <id>` | `agentops save pr <id> --out f.md` |
| `agentops dashboard` | `agentops open` |

`agentops save` writes to a file (default name per kind, or `--out`). For a
combined audit (inspect + gate) of a fresh artifact, use `agentops audit`.

Notes on dropped sub-options: the Markdown-only repo report
(`repo-report --format markdown`) and `export --include-raw-payloads` are not
re-exposed on the simple verbs in `v2.0.0`; the underlying functions remain in
the library. `agentops check --format github` covers the CI gate-comment case.

### `agentops scan-publication`

Runs the baseline public-readiness scan.

```bash
agentops scan-publication
```

## Repo report (`agentops save pr`)

`agentops save pr` compares an ingested session against the current local git
diff and writes a GitHub-format repo comment (quality-gate status included) to a
file or stdout. The opening lists checks that passed after the last recorded edit, flags earlier checks for rerun, and identifies outstanding verification requirements or gaps in edit coverage.

The detailed report lists changed paths by whether the session recorded a matching
file change. Verification and command history include the status and stored exit
code for each run. Missing exit codes and inferred evidence are labeled. Repeated
privacy-redaction notices with the same severity and message share one line with
an occurrence count.

Session reports answer "what did the agent do?"; the repo report answers "does
the current diff line up with what the agent did?" — the PR-review-oriented view.

By default the comparison is uncommitted work against `HEAD`, so after you commit
the report shows no changes. On a committed branch or a clean PR checkout, pass
`--base <ref>` (or set `AGENTOPS_GIT_BASE`) to compare against the point where
the branch left that ref, committed and uncommitted changes together:

```bash
agentops save pr --base origin/main
agentops check latest --base origin/main
```

A base that git cannot resolve is an error rather than an empty change list.
It reads local git state only. Outside a git repository the diff is empty; inside
one, a git error fails the command instead of being reported as zero changes.
Untracked files show no churn (git has no tracked
base), rename handling is basic, and path comparison is exact. The `v1.x`
`repo-report` command was removed in `v2.0.0`; the Markdown-only variant is not
re-exposed on the simple verbs (the `generateMarkdownRepoReport` library function
remains).

## Slow interactive Codex turns

`agentops slow-turns timing.json` reads a supplied PAI v1 timing export locally. The default window covers the 48 hours ending at the export’s `generatedAt`. It examines completed turns that started and finished in the window and selects durations of at least 28 minutes. Use `--min-minutes`, `--since-hours`, or `--as-of <UTC timestamp>` to change the selection. Use `--json` for millisecond measurements or `-` to read an export from stdin.

To take a fresh measurement with the optional PAI exporter and keep the evidence file for inspection:

```sh
timing=$(mktemp) && bun ~/.claude/scripts/codex-turn-accounting.ts --since-hours 48 --json > "$timing" && echo "Evidence file: $timing" && agentops slow-turns "$timing"
```

Each evidence reference is a JSON Pointer into that file. For example, `/sessions/0/interactions/2` selects the third interaction in the first session. The session entry carries the local rollout filename. The report ranks steps with positive elapsed time in at least two distinct turns. For each step it counts occurrences and merges overlapping timestamped spans within a turn. Compare rows independently: tool spans and transition spans can overlap, and the source gives only a count, sum and maximum for same-response reasoning gaps. The report does not infer causes or sum those measurements into a latency budget.

Missing timing is shown as unavailable. When some events lack boundaries, individual measured steps still appear. Tool request-to-first-output requires explicit request and output timestamps; the current PAI export generally lacks them. The report uses the supplied file without a recorder, PAI install, or session database. Only the example export command needs PAI.

Each recurring step includes its three largest contributors. Use `--top 5` to inspect five, or `--json` for exact milliseconds and evidence pointers. For tool execution, follow the initial tool sequence to inspect one operation and its linked waits or continuations. The observed time merges that step’s overlapping records and excludes time between records. Unresolved links appear as individual records with unknown origin. Counts and totals always cover all contributors.

For transitions, the report identifies the preceding tool sequence, ranks individual spans, and gives the median and longest observed gap. Same-response reasoning data provides only per-turn summaries, so its contributors are turns and its median is unavailable.

An explicit cell wait carries its own label. A continuation chain to an initial preflight, test-suite or CI-wait call supplies a job category. A chain ending at a generic polling helper leaves the job unknown. JSON includes the wait and launch JSON pointers and the basis for each attribution.

When a local trace independently identifies the process that a helper polled, pass `--wait-jobs jobs.json`. Use the SHA-256 of the original timing file bytes and tool sequence numbers within the selected interaction. For example:

```json
{
  "schemaVersion": 1,
  "exportSha256": "<64 lowercase hexadecimal digits>",
  "jobs": [{
    "turn": "/sessions/0/interactions/0",
    "kind": "review",
    "launchSequence": 7,
    "waitSequences": [12, 15]
  }]
}
```

Supported job kinds are `preflight`, `review`, `merge`, `test`, `build`, and `CI`. Verify the launch and waits using a process handle, cell receipt, or equivalent independent evidence before supplying a link. For an `exec` record with phase `continuation`, include its sequence only when the call spent its whole interval polling that job. For example, use the session ID returned by the launcher and the same ID passed to an empty-input `write_stdin` poll. Leave out calls that send input, perform unrelated work, or poll multiple jobs. Without supplied evidence an `exec` continuation retains its ordinary operation label. Each wait belongs to at most one job. All waits attributed to a launch must agree on its job kind, including any kind identified by the launch operation. The CLI rejects stale exports, missing or duplicate sequences, and conflicting links. Attribution changes the step labels while preserving the original timing boundaries.
