# AgentOps Workbench

[![CI](https://github.com/DevenDucommun/agentops-workbench/actions/workflows/ci.yml/badge.svg)](https://github.com/DevenDucommun/agentops-workbench/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DevenDucommun/agentops-workbench)](https://github.com/DevenDucommun/agentops-workbench/releases)
[![License](https://img.shields.io/github/license/DevenDucommun/agentops-workbench)](LICENSE)

AgentOps Workbench is a local observability and audit tool for AI coding-agent
runs. It shows what an agent did, what it changed, what evidence supports its
final answer, and where the run created risk, and it turns that into a
merge-readiness decision: **ready**, **needs review**, or **blocked**.

It reviews Claude Code, Codex, PAI/KAI-style and other coding-agent runs through
a shared JSONL event schema. Everything runs locally: a CLI, a SQLite store and
a local dashboard.

![AgentOps Workbench dashboard showing a ready session](docs/assets/dashboard-ready.png)

## Why

Coding agents run long, high-impact workflows across files, shell commands, MCP
tools and tests. The transcript holds the truth, but it is hard to inspect
after the fact. AgentOps answers the review questions from the run's own event
stream:

- What did the agent do, and which files and commands were involved?
- Did it run tests, or only claim success?
- Did it touch risky paths or expose secrets?
- Where did it retry, stall, or change direction?
- How long did it take and what did it cost?

## Status

- The [latest standalone release](https://github.com/DevenDucommun/agentops-workbench/releases/latest) includes an evidence ledger.
  The ledger links each claim about tests, lint, typecheck and builds
  to the run that supports or contradicts it, in the CLI, the PR comment, the
  dashboard and the [GitHub Action](#github-action).
  PR reports open with checks that passed after the last recorded edit and the next verification action.
  The supporting evidence lists changed filenames, recorded command exit codes, and the number of repeated privacy notices.
  For Codex sessions, `agentops look` and `agentops save report` count completed edits,
  distinct changed paths, and verification runs.
  For Claude Code sessions, the ledger recognizes a passing `bun test 2>&1`
  rerun and flags any subsequent edit that needs verification.
- The opt-in [Claude Code recorder](#record-claude-code-sessions-automatically-preview)
  ships as a preview. It leaves preview when its dogfood gate in the
  [release checks](docs/specs/forensic-recorder/tasks.md) passes.
- Next on the [roadmap](docs/ROADMAP.md): provenance (v3.5).
- Adapters are checked against Codex CLI 0.166 and Claude Code 2.1.

## Install

Download the standalone binary. You don't need Bun or a clone:

```bash
curl -fsSL https://raw.githubusercontent.com/DevenDucommun/agentops-workbench/main/install.sh | sh
agentops --help
```

The installer picks the binary for your OS and architecture (macOS or Linux,
arm64 or x64) from the
[latest release](https://github.com/DevenDucommun/agentops-workbench/releases/latest)
and installs it to `/usr/local/bin`. Set `AGENTOPS_INSTALL_DIR` to install it
somewhere else. The binary bundles the Bun runtime and SQLite. See
[Installation](docs/INSTALLATION.md) for details and for running from source.

Load the built-in demo and review its passing sample:

```bash
agentops init
agentops demo
agentops look sample-session
agentops check sample-session
agentops open
```

### Record Claude Code sessions automatically (preview)

Install the recorder plugin once, then enable each repository you want
recorded:

```text
/plugin install agentops-recorder --marketplace DevenDucommun/agentops-workbench
```

```bash
agentops recorder enable
```

When a Claude Code session in that repository ends, it appears in
`agentops sessions`, with no wrapper command. `agentops recorder status`
shows repository enrollment, plugin installation, and the user and checkout settings
that control plugin enablement.
See the [recorder guide](docs/RECORDER.md).

## Review a run

Launch a new audited run:

```bash
agentops run codex "review the current diff"
agentops run claude "review the current diff"
agentops look
```

Or import an artifact after the fact:

```bash
agentops audit path/to/session.jsonl
```

To create one without the AgentOps wrapper, run the provider in its
machine-readable mode:

```bash
codex exec --json "review the current diff" > codex-session.jsonl
claude -p --output-format stream-json --verbose "review the current diff" > claude-session.jsonl
```

Plain terminal output and copied chat text can be imported too
(`agentops audit path/to/transcript.txt`). These forensic imports are
lower-fidelity: reports label the adapter `forensic-text`, mark commands as
`observed` or `inferred`, and flag weak transcripts. Missing evidence stays
missing.

## Dashboard

`agentops open` serves a local dashboard from SQLite. For each session it shows
the merge-readiness decision, each claim checked against its evidence (linked
to the step that supports it), the timeline, and a risk drilldown. The
synthetic fixtures cover all three decisions:

**Ready**: verification evidence present, no blocking risks.

![Dashboard: a ready session whose test claim links to the step that ran the tests](docs/assets/dashboard-ready.png)

**Needs review**: at least one risk to look at before merging.

![Dashboard: a needs-review session with one flagged risk](docs/assets/dashboard-needs-review.png)

**Blocked**: high-severity risks or unsupported success claims.

![Dashboard: a blocked session with high-severity risks and a success claim missing evidence](docs/assets/dashboard-blocked.png)

The built-in demo already includes these sessions. In a binary-only installation,
`agentops check sample-session` exits 0. To see a rejected gate, run
`agentops check risky-session` (expected exit 1). Select either session in the dashboard.

From a **source checkout**, you can also import the fixture files directly:

```bash
agentops audit ./fixtures/sample-session.jsonl
agentops audit ./fixtures/needs-review-session.jsonl
agentops audit ./fixtures/risky-session.jsonl
agentops open
```

See [Dashboard](docs/DASHBOARD.md).

## CLI

```bash
agentops init        # guided first-run setup
agentops demo        # load the synthetic demo sessions
agentops run …       # launch Codex or Claude Code and ingest the run
agentops audit …     # import an existing artifact
agentops status      # what is stored
agentops look        # inspect the latest session
agentops check       # run the quality gate
agentops save        # write the review bundle
agentops open        # local dashboard
```

`agentops save` writes `agentops-report.md`, `agentops-pr-comment.md`,
`agentops-gate.json` and `agentops-session.json`. Save one file with
`agentops save report|pr|json`; `agentops save json --format openinference`
exports OpenInference-style spans.

Other commands: `sessions`, `recorder`, `mcp`, `doctor`, `slow-turns`,
`adapters`, `config` and `scan-publication`. See the
[CLI reference](docs/CLI.md). Stable surfaces, and the v1.x and v2.x commands
that were removed, are listed in the [compatibility policy](docs/COMPATIBILITY.md).

## GitHub Action

Gate pull requests on an agent run artifact:

```yaml
- uses: DevenDucommun/agentops-workbench@v3.4.0
  with:
    artifact: codex-session.jsonl
```

The job fails when the quality gate fails, and the result goes to the job
summary. See [Quality gates](docs/QUALITY_GATES.md#github-action) for inputs,
outputs and the opt-in sticky PR comment.

## MCP server

`agentops mcp` starts a local stdio MCP server for read-only lookup of stored
sessions, reports and quality gates. It does not ingest artifacts, run agents,
post to GitHub, or read private transcript stores. See [MCP server](docs/MCP.md).

## Supported artifacts

| Adapter | Input |
| --- | --- |
| `agentops-jsonl` | canonical `agentops.event.v1` JSONL from any source (Claude Code, Codex, PAI/KAI, …); the `source` field keeps provenance |
| `claude-code-stream-json` | `claude -p --output-format stream-json --verbose` |
| `codex-exec-jsonl` | `codex exec --json` |
| `forensic-text` | plain terminal output or copied chat text, best effort |

The adapter is detected automatically; `agentops adapters --input <file>` shows
which one applies. Every adapter has synthetic fixtures under
[`fixtures/`](fixtures/). Parsing Claude Code or Codex private transcript files
is out of scope. See the [capture guide](docs/CAPTURE_GUIDE.md) and the
[event schema](docs/EVENT_SCHEMA.md).

## Privacy and safety

AgentOps is local-first:

- The database lives at `.agentops/agentops.db` (override with `AGENTOPS_DB`).
  `.agentops/`, local databases and env files are ignored by git.
- By default, redaction runs before storage, raw payloads are not stored, and
  their hashes are. These defaults (`storeRawPayload`, `hashRawPayload`) can be
  changed in the [configuration](docs/CONFIGURATION.md).
- `agentops run` writes raw captures under `.agentops/captures/`. Review them
  before publishing them or turning them into fixtures.
- Forensic imports can contain shell prompts, local paths, secrets or account
  identifiers. Keep real transcripts under ignored local paths until redaction
  has been reviewed.
- Public fixtures are synthetic, and `agentops scan-publication` runs a
  baseline public-readiness check.

## Not in scope

Hosted SaaS, multi-user auth, a distributed-trace waterfall UI, model
benchmarking, deep semantic evals, and changing agent behavior.

## Documentation

- Using it: [Installation](docs/INSTALLATION.md) · [CLI](docs/CLI.md) ·
  [Capture guide](docs/CAPTURE_GUIDE.md) · [Recorder](docs/RECORDER.md) ·
  [Dashboard](docs/DASHBOARD.md) · [Quality gates](docs/QUALITY_GATES.md) ·
  [Exports](docs/EXPORT.md) · [MCP](docs/MCP.md) ·
  [Configuration](docs/CONFIGURATION.md) · [Demo artifacts](docs/demo/README.md)
- Design: [Architecture](docs/ARCHITECTURE.md) ·
  [Event schema](docs/EVENT_SCHEMA.md) ·
  [Adapter strategy](docs/ADAPTER_STRATEGY.md) ·
  [Compatibility](docs/COMPATIBILITY.md) ·
  [Publication and privacy](docs/PUBLICATION_AND_PRIVACY.md)
- Project: [Roadmap](docs/ROADMAP.md) · [Changelog](CHANGELOG.md) ·
  [Release checklist](docs/RELEASE_CHECKLIST.md) ·
  [Archive](docs/archive/) (earlier roadmaps, research and the Spec-Kit MVP)

## Development

Requires [Bun](https://bun.sh/) and Git. Built with TypeScript, Bun and SQLite.

```bash
git clone https://github.com/DevenDucommun/agentops-workbench.git
cd agentops-workbench
bun install --frozen-lockfile
bun run ci
export PATH="$PWD/bin:$PATH"   # run `agentops` from source
```

`bin/agentops` runs the CLI from source. Regenerate and check the demo
artifacts with `bun run demo:artifacts` and `bun run smoke:demo-artifacts`.
`bun run smoke:large-session` checks performance on a large synthetic session.
