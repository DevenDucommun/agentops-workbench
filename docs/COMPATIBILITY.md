# Compatibility Policy

Status: stable for `v3.4.0`.

AgentOps Workbench is a local-first review tool. Version `v1.0.0` froze the
practical contract for post-hoc ingestion, local storage migration, reports,
exports, and documented CLI workflows. Version `v1.1.0` added first-class
local capture commands for supported native stream adapters without expanding
into private transcript parsing or hosted capture. Version `v1.2.0` adds the
local Decision Dashboard for merge-readiness review, claim/evidence checks,
risk drilldown, evidence exports, and two-session comparison. Version `v1.3.0`
adds simplified `run`, `review`, `import`, and `--out` CLI workflows without
changing the underlying artifact boundary. Version `v1.4.0` added a
lower-fidelity `forensic-text` adapter for saved terminal transcripts and
copied coding-agent text. It is additive and does not change the native JSONL
recommendation for full-fidelity review. Version `v1.5.0` adds deterministic
quality gates and GitHub-ready gate output for local or CI workflows. Version
`v1.6.0` documents the source-first distribution boundary and adds synthetic
demo artifacts for adoption. Version `v1.7.0` adds guided first-run commands
for setup checks, demos, artifact audits, and PR-ready reports. Version
`v1.7.1` tightens guided setup by checking `.agentops/` ignore status and
printing the dashboard URL in demo output. Version `v1.8.0` adds safe setup
automation through `agentops init`, `agentops doctor --fix`, and
`agentops demo --serve`. Version `v1.9.0` adds a local read-only MCP server
for session/report lookup.
Version `v1.9.1` updates release smoke validation for the MCP protocol tests
without changing the public command surface. Version `v1.10.0` adds
OpenInference-style JSON span export without adding OTLP upload or collector
configuration. Version `v1.11.0` adds simplified product commands for status,
inspection, quality checks, dashboard launch, and saving default review
artifacts.

## Stable Surfaces

The following surfaces are treated as public contracts in `v3.0.0`:

- `agentops.event.v1` JSONL records documented in [Event schema](EVENT_SCHEMA.md).
- `agentops.export.v1` JSON exports documented in [JSON export](EXPORT.md).
- `agentops.config.v1` configuration documented in
  [Configuration strategy](CONFIGURATION.md).
- CLI commands documented in [CLI reference](CLI.md).
- Supported adapter identifiers documented in [Adapter strategy](ADAPTER_STRATEGY.md).
- Session Markdown report and repo Markdown report section structure.
- Local dashboard CLI entrypoint and supported local UI workflows documented in
  [Dashboard](DASHBOARD.md).
- Local SQLite migration behavior for databases created by pre-1.0 releases.
- Privacy defaults: raw payload storage off, raw payload hashing on, redaction
  before storage on.

Compatible changes may add optional fields, optional report sections, new
adapter diagnostics, new commands, or new config keys with defaults. Breaking
changes to stable surfaces require a new major version or an explicit migration
path.

The optional chain and provenance event fields (`eventId`, `seq`, `prevHash`,
`hash`, `cwd`, `gitHead`, `toolUseId`, `parentToolUseId`, `agentId`,
`contentHash`) are such an addition to `agentops.event.v1`. Inputs without them
import unchanged, and inputs with them produce the same reports. The canonical
JSON and hash format documented in [Event schema](EVENT_SCHEMA.md#chain-and-provenance-fields)
is part of the stable contract once a release ships it, because stored chains
must keep verifying.

The `v1.1.0` capture commands are additive CLI workflows. They create local
artifacts for existing native stream adapters and do not expand the supported
input boundary to private transcript folders or hosted capture.

The `v1.2.0` dashboard views and evidence bundles are additive local review
workflows. Browser JSON endpoints are intended for the local dashboard and are
not a remote API compatibility guarantee.

The `v1.3.0` `run`, `review`, and `import` commands were additive convenience
workflows over that release's capture, ingest, inspect, report, repo-report, and
export behavior. (`review` was removed in `v2.0.0`; `import` and its `ingest`
alias were removed in `v3.0.0` — use `agentops audit --quiet`.)

The `v1.5.0` `gate` command is an additive deterministic check over stored
session analysis and current git metadata. Gate JSON uses
`agentops.gate.v1`; compatible changes may add optional fields or checks.

The `v1.6.0` distribution decision kept fresh clones and GitHub release source
archives as the supported install paths. `v3.1.0` adds **standalone binaries**
(mac/Linux, arm64/x64) built with `bun build --compile` and installed via the
`curl | sh` installer or release download as the recommended path; the source
clone stays the development path. Npm publication remains outside the stable
contract (deferred).

The `v1.7.0` `doctor`, `demo`, `audit`, and `pr` commands are additive guided
workflows over existing config, import, review, gate, dashboard, and repo-report
behavior.

The `v1.8.0` `init`, `doctor --fix`, and `demo --serve` workflows are additive
local setup conveniences. They may create `.agentops/`, add `.agentops/` to
`.gitignore`, and write a default config when missing, but they do not
overwrite existing config or manage provider credentials.

The `v1.9.0` MCP server is an additive local stdio interface. Its public
contract is the documented tool names and read-only behavior in
[MCP server](MCP.md). Compatible changes may add optional tool arguments,
optional structured fields, or new read-only tools.

The `v1.10.0` OpenInference export is an additive deterministic JSON span
bundle available through `agentops save json --format openinference`.
Compatible changes may add optional attributes or spans, but must continue to
omit raw payload JSON by default.

The `v1.11.0` simplified commands are additive workflows over existing review,
gate, export, dashboard, and report behavior. `status`, `look`, `check`,
`save`, and `open` are now the recommended regular-user surface.

The `v2.0.0` release is a **breaking** simplification. It removes the duplicate
advanced commands `review`, `inspect`, `report`, `export`, `gate`,
`repo-report`, `pr`, `dashboard`, plus the `ingest` and `show` aliases. Each is
reached through a simple verb: `look` (inspect/review), `save report|json|repo-json|trace|pr`
(report/export/repo-report/pr), `check` (gate, now with `--format text|json|github`),
and `open` (dashboard). (`import` and `capture` were retained in `v2.0.0` but
removed in `v3.0.0` — see the `v3.0.0` note below.) Two niche
sub-options are not re-exposed on the simple verbs: the Markdown-only repo
report (`repo-report --format markdown`) and `export --include-raw-payloads`;
their library functions remain. `v2.0.0` also consolidates the per-source JSONL
adapter IDs into `agentops-jsonl` (see Adapter Matrix).

The `v3.0.0` release is a further **breaking** product simplification of the
get-data-in and save surfaces:

- Ingest verbs collapse from four to two. `capture` is folded into
  `agentops run --no-ingest` (write the artifact only), and `import` is folded
  into `agentops audit --quiet` (ingest only). `run` and `audit` are the two
  intents: launch a new run vs review an existing artifact.
- `save` kinds drop from six to three (`report`, `pr`, `json`). Repo-scoped and
  OpenInference JSON become flags on `json` (`save json --repo`,
  `save json --format openinference`); `save gate` is removed (use
  `check --save`). Removed kinds return a migration hint.

## Adapter Matrix

Supported in `v3.0.0`:

| Adapter | Input boundary | Stability |
| --- | --- | --- |
| `agentops-jsonl` | Canonical `agentops.event.v1` JSONL — any sanitized export (Claude Code, Codex, PAI/KAI, ...); `source` field carries provenance | Stable |
| `claude-code-stream-json` | Explicit `claude -p --output-format stream-json` JSONL capture | Supported native stream |
| `codex-exec-jsonl` | Explicit `codex exec --json` JSONL capture | Supported native stream |
| `forensic-text` | Saved terminal transcript or copied coding-agent text | Experimental forensic import |
| `claude-hooks` | Recorder spool or raw Claude Code hook payloads, one JSON object per line (available since v3.3.0) | Preview |

`claude-hooks` payload shapes were checked against Claude Code 2.1.328 in
[spike S1](specs/forensic-recorder/spike-s1.md). Fixtures:
`fixtures/claude-hooks/`. The spool retains unknown hook fields subject to its
redaction and size limits. Import drops unrecognized top-level fields. Fields
nested in an object the adapter stores, such as commit metadata, can reach
SQLite when raw storage is enabled. See [Recorder privacy](PUBLICATION_AND_PRIVACY.md#what-is-kept).

Native stream schemas last checked on 2026-11-02:

- `claude-code-stream-json`: envelope from Claude Code 2.1.316, including the
  leading `hook_started`/`hook_response` system records, `terminal_reason`,
  `permission_denials`, and API-error assistant messages. Fixture:
  `fixtures/claude-code-stream-current-session.jsonl`.
- `codex-exec-jsonl`: event schema of Codex CLI 0.166.0
  (`codex-rs/exec/src/exec_events.rs`), including `item.updated`,
  `aggregated_output`, `file_change.changes[]`, MCP `server`/`tool`,
  `todo_list`, `collab_tool_call`, `error` items, and the `declined` command
  status. Fixture: `fixtures/codex-exec-current-session.jsonl`. Older
  hand-written shapes (`output`, `path`, `tool_name`, `plan_update`) are still
  accepted.

The `v2.0.0` release consolidated the previously separate `pai-export-jsonl`,
`claude-code-jsonl`, and `codex-jsonl` adapter IDs into `agentops-jsonl`. They
were functionally identical (same `agentops.event.v1` schema, same parser),
differing only by a detection label; their provenance is now read from each
record's `source` field. This is a breaking change to the adapter identifier
surface — pass canonical exports without `--adapter` (auto-detected) or with
`--adapter agentops-jsonl`.

Native stream adapters are tested with synthetic fixtures and clear diagnostics
for unsupported shapes. They are not private transcript parsers.

`agentops run codex` and `agentops run claude` capture and ingest these explicit local artifacts
for producing these explicit local artifacts. Captured stdout is written to
ignored local paths such as `.agentops/captures/`; provider stderr remains
separate and is not part of the JSONL artifact.

## Unsupported Or Experimental

The following are intentionally outside the `v3.0.0` stable contract:

- Raw Claude Code transcript-file parsing.
- Private PAI memory store reads.
- Live hook tailing or real-time agent control.
- Hosted dashboard operation, auth, teams, or remote API compatibility.
- MCP write tools, live agent control, or remote MCP hosting.
- OTLP/protobuf export or collector upload.
- Npm publication. The package remains `"private": true` until a future release
  checklist explicitly approves publishing.
- Windows support claims. CI covers Ubuntu, and macOS is manually exercised.

The hook envelope documented in [hook envelope shape](ADAPTER_STRATEGY.md) is a
local template output shape, not a live ingestion API in `v3.0.0`.

## Reports

Markdown reports may add new sections over time, but `v1.0.0` preserves the
core user-facing sections:

- session summary
- timeline
- files touched
- commands run
- verification evidence
- risk flags
- usage when available

Repo reports preserve:

- review summary
- current git changes
- observed and unobserved git changes
- agent-only files
- verification and risk sections

The GitHub-format repo report remains stdout-only and does not post to GitHub.

## Storage And Migrations

The SQLite store is local implementation detail, but migrations are part of the
user experience. `v1.0.0` supports migrating known pre-1.0 local schemas covered
by `test/store-migration.test.ts`.

Users should not depend on raw table layouts for automation. Use
`agentops save json` for portable data.

## Privacy Contract

Public examples, fixtures, reports, screenshots, and release artifacts must not
include private transcripts, private PAI memory, credentials, local absolute
paths, account identifiers, or private repository names.

Run before public release:

```bash
bun run ci
bun run smoke:large-session
bun run smoke:dashboard
```
