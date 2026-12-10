# Changelog

## v3.4.7

- PR reports lead with checks that passed after the last recorded edit and identify failed checks, reruns, and outstanding verification requirements.
- The installer warns when an earlier entry on `PATH` causes the shell to use a different AgentOps executable.

## v3.4.6

- When damaged or mixed legacy recorder data makes session ownership uncertain, the recorder preserves the original file and captures new events in a separate session. Inspection, reports and the dashboard flag the gap as `recorder-history-gap`.
- On filesystems without hard links, upgraded recorders can continue a verified legacy session under its original lock.
- When historical ownership is ambiguous, `agentops recorder forget` removes the separate recovery data and exits with a diagnostic identifying retained history and any retained recorder error file.

## v3.4.5

- The installer creates a missing user install directory. The macOS and Linux x64 binaries use the baseline x64 compiler targets, and the Linux binary runs in an emulated amd64 Debian container.
- Imports preserve distinct session IDs and changed paths that start with a Unicode byte-order mark. Invalid UTF-8 artifacts are rejected before import. Git-backed reports surface unreadable repository metadata.
- Explicitly configured verification commands count toward the quality gate. Retry warnings use recorded invocation and edit completion times. Older Codex stores with an ambiguous decline explain how to recover the missing evidence.
- The preview recorder preserves active sessions across upgrades when it can verify the legacy spool and the filesystem supports hard links. Session removal protects concurrent writes, and linked worktrees can disable raw payload storage in the shared database.
- The dashboard opens without requesting a missing favicon.

The recorder remains in preview. Hook latency can exceed the 50 ms p95 target. Damaged legacy spools and filesystems without hard-link support can require manual recovery during an upgrade.

## v3.4.4

- `agentops recorder status` and `recorder enable` show the recorder plugin’s installation scope, user enablement setting, and checkout overrides. This helps diagnose missed captures when a launcher reads only user settings.
- `agentops save pr` lists changed Git paths alongside session coverage and shows stored command exit codes. Inferred evidence and missing exit codes are labeled. Identical privacy-redaction notices are grouped by severity and message with an occurrence count.
- Hosted release acceptance tests the Codex fail, retry, and edit sequence under both default and strict policies.

## v3.4.3

- Codex inspection and saved Markdown reports count commands with results, verification runs, completed edits, and distinct changed paths. The timeline retains both start and completion events.
- New imports count changed paths before redaction. When older data cannot distinguish paths, the summary shows `Unknown`. Re-audit the original capture to recover the count.

## v3.4.2

- Claude Code test reruns using a trailing `2>&1` now cite the passing command. A later edit produces **Rerun needed** and points to the change.
- Release acceptance covers plain and redirected Claude reruns under default and strict gate policies.

## v3.4.1

- Recognize literal Codex verification commands and explicit skipped checks in final responses.
- Apply repository policy to dashboard readiness. Repositories can require fresh passing checks with `gates.requiredPassingChecks`.
- Keep MCP lookups read-only and report the compiled package version.
- Clarify the binary-only quickstart and check candidate binaries through the GitHub Action. The Claude recorder remains in preview.

## v3.4.0 - 2026-12-02

The evidence ledger release. Final-response claims about tests, lint,
typecheck and builds now get a verdict that cites the run behind it. This
release also includes the Claude Code recorder as a **preview**: it stays
preview until its dogfood gate (#157) passes, and its plugin is installed from
the marketplace on `main`.

### Added

- Claims ledger (T2.1): each test, lint, typecheck or build claim in the
  final response gets a verdict from the latest matching run before it, and
  cites that run: `supported`, `unsupported` (no run), `contradicted` (the run
  failed, raising `contradicted-claim`), `stale` (a file changed after the
  passing run, so it needs a rerun) or `unverified` (only inferred evidence;
  see evidence tiers below). An unfinished run is never evidence.
- The ledger is shown in the session report, the PR comment and the dashboard
  (T2.5).
- Stall rules (T2.3): the same command re-run after a failure with no change in
  between, and repeated edits to the same file, raise stall flags.
- Verification evidence agrees across the gate, the dashboard and the Action
  (#160): verification needs a recorded outcome, a file change after a passing
  run means it must be rerun, required verification commands block dashboard
  readiness, and the Action summary and comment cite the failed command, its
  outcome and its step. Echoed commands and Make dry runs are not verification
  (#161).
- `agentops slow-turns` reports recurring delays across completed Codex turns,
  traces slow steps to the calls behind them, and attributes explicit waits to
  the jobs they waited on.
- Claude Code recorder (preview, T1.4-T1.8): the `agentops-recorder` plugin
  records every session in repositories enabled with `agentops recorder
  enable`, through Claude Code hooks. Records are redacted at write time and
  hash-chained per session, and each session is imported into the
  repository's store when it ends, with links to the commits it made. Also
  `agentops recorder disable`, `status` and `forget <session-id>`, an optional
  turn-end verdict line, and the `claude-hooks` adapter. See
  [docs/RECORDER.md](docs/RECORDER.md).

- The Action reports its sticky comment: outputs `comment-id` and
  `comment-action` (`created` or `updated`) when `comment` is true.
- Action input `comment-key` keeps a separate sticky comment per key, so
  several gates on one pull request do not overwrite each other. The default
  comment is unchanged.
- A hosted workflow, run on pull requests labeled `action-comment-test`,
  checks that one comment is created and then updated in place. It uses a key
  unique to each run, so it never touches other gate comments.

### Changed

- `agentops` no longer loads `.env` from its working directory: not in
  release binaries, `bin/agentops` or `bun run agentops`. Release binaries and
  `bin/agentops` also ignore `bunfig.toml` there (`bun run` reads the
  checkout's own). As a recorder hook it
  starts in the session's directory, and listing a large directory for `.env`
  files added about 30 ms to every hook call (#157). A repository's `.env`
  also no longer configures agentops; set variables in the environment instead.
- `agentops recorder status` reports whether the Claude Code plugin is
  installed for the current directory (a project install in the main checkout
  does not cover a linked worktree), from Claude Code's installed-plugins record,
  and `recorder enable` shows the install command only when it is needed. A
  project or local install counts in its own directory and below but never in
  another checkout (such as a worktree nested inside it), a plugin disabled in
  Claude Code's settings is reported as disabled, a record that cannot be read
  is reported as unknown, and `enable` does not promise recording while the
  plugin is disabled or the hooks cannot find `agentops`.

- The gate's verification prerequisites (`required-verification` and each
  `required-command:*`) use the claims ledger's own-outcome rule (#175). A
  command whose only outcome is a bare success status such as `completed`, with
  no exit code or linked result, no longer meets them. Sessions that relied on
  such a command now fail those checks; record the exit code.
- The dashboard's observed/inferred command counts and the Markdown report
  use each run's stored evidence tier (#173). A pasted `$ bun test` line is
  counted and labeled as inferred evidence, matching the ledger, the gate and
  the `audit` receipt.
- Evidence tiers and the `unverified` verdict (T2.7, evidence trust model).
  Each command and tool call is stored with an evidence tier: `observed` from a
  structured source with its own outcome, `inferred` from plain text or with no
  outcome of its own. Only an observed shell run of a configured command, word
  for word, supports a claim. A claim whose only matching evidence is inferred
  (a pasted transcript, a run with no outcome, a narrowed or wrapped command, a
  non-shell tool, a result recorded after the final response) is now
  `unverified` instead of `supported` or `unsupported`, and fails the new
  `unverified-claims` gate check whatever `allowUnsupportedFinalClaims` says.
  **Gate outcomes can change:**
  - A plain-text forensic import that used to pass on `$ bun test` /
    `exit code 0` now fails, and inferred commands no longer satisfy
    `requireVerification` or `requiredVerificationCommands`.
  - Plain-text claims are read from every non-user line, so a later
    `Final: Done.` no longer hides an earlier `Assistant: Tests passed.`
  - A generic JSONL row stored by an earlier version without its raw payload
    is inferred until the capture is re-imported, because the store cannot
    tell whether it was marked inferred. Recorder, Claude Code and Codex rows,
    and rows whose payload was retained, are classified as before.

  Set `gates.allowUnverifiedClaims: true` to pass the gate on unverified
  claims; they are still shown as unverified. A failed run still contradicts a
  claim whatever its tier, including a failure attributed to a command in text.
  The opt-in never applies to a plain-text transcript, whose outcomes are
  guessed from prose.
- Claim detection reads underscores as spaces, so Markdown emphasis
  (`_Tests_ passed.`) no longer hides a claim.
- Claude Code stream: each `permission_denials` entry applies once, to the
  first `tool_use` with the denied input. A reused `tool_use` id no longer
  marks an earlier, executed call as denied and hides its failure, and several
  denials on one id are each matched to their own call.
- `agentops audit` imports and analyzes a session in one transaction, so an
  interrupted audit can no longer store a session without its risk flags.

- Blocked risky commands (T2.4): a destructive or permission-changing command
  that was denied or declined never ran, so it raises a low `blocked-attempt`
  flag instead of a high `destructive-command` (or medium `permission-change`)
  flag. `gates.maxBlockedAttempts` (default 2) fails the gate on repeated
  attempts. Gate outcomes can change: the bundled
  `codex-exec-current-session` fixture, whose only high risk was a declined
  command, now passes. Set `risk.treatBlockedAsExecuted: true` to count
  blocked commands as executed again. A Codex command's start and completion
  rows now count as one command either way (they were counted twice before).
  The dashboard's readiness uses the same high-risk and blocked-attempt counts
  as the gate.

### Fixed

- A repository report after a commit, plain-text command pairing, `demo`
  outside a checkout, and four gate and import defects found reviewing `main`
  (#148, #149).
- A clipped final response stored by v3.2.0 requires review instead of passing
  (`final-response-completeness`), and re-imports keep their commit links.
- The CLI keeps its exit status when a pipe reader stops early, including
  on macOS when the closed reader is reported as `ENOTCONN` rather than
  `EPIPE`.
- Recorder appends that retry coordinate with existing spool locks (#163).

## v3.2.0 - 2026-11-02

Additive: GitHub Action for PR gating, current-CLI adapter refresh, and a
dev-tooling catch-up. No breaking changes.

### Added

- **GitHub Action** (`action.yml`): `uses: DevenDucommun/agentops-workbench@<ref>`
  installs a pinned AgentOps release, audits each artifact, runs
  `agentops check --format github`, writes the result to the job summary, and
  fails the job when a gate fails. It has an opt-in sticky PR comment and the
  outputs `status`, `failed` and `report`. Artifacts are treated as untrusted:
  state stays under `$RUNNER_TEMP`, and artifact content never reaches paths,
  arguments or logs. See `docs/QUALITY_GATES.md#github-action`.

### Changed

- Dev tooling: Biome 1.9.4 → 2.5.13 (config migrated to the v2 schema) and
  TypeScript 5.9 → 7.0. No source changes were needed; lint, typecheck and
  tests pass unchanged.
- Dependabot now uses the `bun` ecosystem. The `npm` ecosystem cannot update
  `bun.lock`, which left every Biome bump failing CI's `--frozen-lockfile`
  install and made the npm update job error out on 2026-09-26.

### Fixed

- **Codex exec adapter** now reads the real `codex exec --json` schema (checked
  against Codex CLI 0.166.0). Previously, against real output, command output
  (`aggregated_output`), files touched (`file_change.changes[]`) and MCP tool
  names (`server`/`tool`) were silently dropped. It also handles `item.updated`,
  `todo_list`, `collab_tool_call` (subagents), `error` items and the
  `declined` command status. The older fixture shapes still parse.
- **Claude Code stream adapter** (checked against Claude Code 2.1.316):
  - The session model comes from the `init` record, not the `<synthetic>`
    placeholder on error messages.
  - Failed runs report `terminal_reason` and the result text.
  - API-error assistant messages become error events.
  - Hook runs are summarized as one event each, with outcome and exit code.
    Hook stdout and stderr are not stored.
  - Tool uses listed in `permission_denials` are recorded once with status
    `denied`, never as an executed command or file change.
- Denied (Claude) and declined (Codex) commands no longer count as
  verification evidence in the analyzer or quality gate.
  - Detection skips the leading hook records, so a real 2.x stream detects at
    full confidence.

## v3.1.0 - 2026-07-01

Additive: one-command install.

### Added

- **Standalone binaries** for macOS and Linux (arm64/x64), built with
  `bun build --compile` (`bun run build:binaries`). Self-contained — the Bun
  runtime and SQLite are bundled in, so nothing else is required at runtime.
- **`install.sh`** installer: `curl -fsSL .../install.sh | sh` detects OS/arch,
  downloads the matching binary from the latest release, and installs it to
  `/usr/local/bin` (overridable via `AGENTOPS_INSTALL_DIR` / `AGENTOPS_VERSION`).
- Release workflow (`.github/workflows/release.yml`) builds the four binaries and
  uploads them as assets when a release is published.

### Changed

- Dashboard assets (`dashboard.html/css/js`) are now embedded via
  `with { type: "text" }` imports instead of runtime `readFileSync`, so the
  dashboard works inside a compiled binary. No behavior change from source.
- README/INSTALLATION lead with the binary install; the Bun clone is the
  development path.

## v3.0.0 - 2026-06-30

Breaking product simplification. Fewer commands and fewer concepts for the user:
two get-data-in intents, three save kinds.

### Removed (breaking)

- `capture` command — folded into `agentops run`. `run` captures and ingests by
  default; `run --no-ingest` writes the JSONL artifact only.
- `import` command — folded into `agentops audit --quiet` (ingest only, no
  inspection or gate).
- `save repo-json` / `save trace` / `save gate` kinds. `save` is now
  `report｜pr｜json`; repo-scoped and OpenInference JSON are flags on `json`
  (`save json --repo`, `save json --format openinference`). For the gate JSON
  use `check --save`. Removed kinds print a migration hint.

### Changed

- `agentops run` accepts `--no-ingest` and the former capture options
  (`--output`, `--ephemeral`, `--sandbox`, `--model`, `--profile`,
  `--include-hook-events`, `--no-session-persistence`, `--permission-mode`).
- `agentops audit` accepts `--quiet`.
- Help text now frames the surface as two intents (`run` vs `audit`) and three
  save kinds.

## v2.0.0 - 2026-06-30

Breaking simplification pass. The simple verbs (`look`, `check`, `save`,
`open`, `audit`, `run`, `status`) are now the single command surface.

### Removed (breaking)

- Duplicate advanced CLI commands `review`, `inspect`, `report`, `export`,
  `gate`, `repo-report`, `pr`, `dashboard`, and the `ingest` / `show` aliases.
  Use `look` (inspect/review), `save report|json|repo-json|trace|pr`
  (report/export/repo-report/pr), `check` (gate), and `open` (dashboard).
- Consolidated the `claude-code-jsonl`, `codex-jsonl`, and `pai-export-jsonl`
  adapter IDs into `agentops-jsonl` (they shared one schema and parser);
  provenance is read from each record's `source` field. Adapters: 7 → 4.
- Packaging smoke scripts for the unshipped npm/binary distribution path
  (`smoke:install`, `smoke:package`, `smoke:pack-install`,
  `smoke:release-archive`).
- Tracked generated `report.md` from the repo root.

### Changed

- `agentops check` gains `--format text|json|github`, preserving the CI
  gate-comment output previously on `agentops gate`.
- Moved historical planning/research/release docs under `docs/archive/`.
- Top-level help now documents only the simplified surface.

### Notes

- Two niche sub-options are not re-exposed on the simple verbs: the
  Markdown-only repo report (`repo-report --format markdown`) and
  `export --include-raw-payloads`. Their library functions remain.

## v1.11.0 - 2026-06-30

### Added

- `agentops status`, `agentops look`, `agentops check`, `agentops open`, and
  `agentops save` as simplified intent-based commands for regular use.
- Running `agentops` with no arguments now prints the current status and next
  recommended commands.
- `agentops save` writes a default local bundle: report, PR comment, quality
  gate JSON, and session JSON.

### Changed

- Top-level help now leads with the simplified product workflow and moves
  lower-level commands under advanced compatibility.

## v1.10.0 - 2026-06-30

### Added

- `agentops export --format openinference-json` for deterministic
  OpenInference-style JSON span bundles.
- Export tests covering stable span IDs, AgentOps evidence attributes, token
  usage attributes, and raw payload omission.

## v1.9.1 - 2026-06-30

### Changed

- Release archive smoke now expects the full MCP protocol test count.

## v1.9.0 - 2026-06-30

### Added

- `agentops mcp`, a local stdio MCP server for read-only session lookup,
  inspection, Markdown reports, quality gates, and repo reports.
- MCP protocol tests for initialize, tool listing, session lookup, gate output,
  and report output.
- MCP documentation covering client configuration, available tools, and
  privacy boundaries.

## v1.8.0 - 2026-06-30

### Added

- `agentops init` for one-command local setup: create `.agentops/`, ensure
  `.agentops/` is ignored, write a default config when missing, run readiness
  checks, and print one recommended next command.
- `agentops doctor --fix` for the same safe local setup fixes without
  overwriting existing config.
- `agentops demo --serve` to import synthetic demo sessions and start the
  local dashboard in one command.

## v1.7.1 - 2026-06-30

### Changed

- `agentops doctor` now checks that `.agentops/` is ignored by git.
- `agentops demo` now prints the local dashboard command with host/port and
  the dashboard URL.

## v1.7.0 - 2026-06-30

### Added

- `agentops doctor` for local readiness checks and recommended next command.
- `agentops demo` to import synthetic demo sessions and show immediate review,
  gate, and dashboard next steps.
- `agentops audit <artifact>` as a one-command import, review, and quality
  gate flow for saved JSONL artifacts or forensic transcripts.
- `agentops pr [latest|session-id]` as a short GitHub-ready repo report
  command.

### Changed

- Top-level help now shows the guided first-run commands first and moves
  lower-level commands under an advanced section.
- Empty session guidance now consistently points users to `agentops demo`,
  `agentops audit`, and `agentops run`.

## v1.6.0 - 2026-06-30

### Added

- Reproducible demo artifacts generated from synthetic sessions under
  `docs/demo/`.
- `bun run demo:artifacts` and `bun run smoke:demo-artifacts` for regenerating
  and checking public demo artifacts.

### Changed

- CI now checks that tracked demo artifacts are current.
- Installation and packaging docs now make the source-archive/clone
  distribution decision explicit for the current release line.

## v1.5.0 - 2026-06-30

### Added

- `agentops gate [latest|session-id]` deterministic quality gates with text,
  JSON, and GitHub-format output.
- Configurable gate policy for observed verification evidence, required
  verification command substrings, high-severity risk thresholds,
  generated-file churn, and unsupported final claims.
- GitHub-format repo reports now include quality gate status.
- Quality gate CI documentation for local GitHub Actions workflows that upload
  sanitized reports without uploading raw transcripts.

## v1.4.0 - 2026-06-30

### Added

- Initial `forensic-text` adapter for best-effort import of saved terminal
  transcripts and copied coding-agent text through `agentops import`.
- Synthetic forensic fixtures for command-rich terminal logs, Codex
  final-output-only text, Claude text output, final-answer-only text, and
  copied chat text.
- Evidence-quality report language for forensic imports, including observed vs
  inferred command labels and weak-transcript risk flags.
- Dashboard evidence-quality payload and card for structured JSONL vs forensic
  text imports.
- Dashboard claim/evidence status now distinguishes inferred forensic evidence
  from verified command evidence.
- `agentops import` now prints forensic evidence-quality diagnostics for
  plain-text transcripts, including weak-transcript warnings.
- Analyzer/report logic now treats inferred forensic verification as review
  evidence instead of observed proof for final success claims.
- `agentops adapters --input` now reports forensic plain-text marker counts,
  including observed commands, inferred commands, file mentions, and provider
  markers.

### Changed

- `agentops import` help and diagnostics now describe session artifacts or
  transcripts instead of JSONL-only inputs.

## v1.3.0 - 2026-06-29

### Added

- `agentops run codex <prompt>` and `agentops run claude <prompt>` as the
  simplified live-capture entrypoints.
- `agentops review [latest|session-id]` for the default post-capture review
  flow.
- `agentops import <artifact>` as the user-facing retrospective import command,
  with `agentops ingest` retained as a compatibility alias.
- `--out <file>` support for review, report, repo-report, and export flows.
- Clearer CLI diagnostics for passing output filenames as commands or passing
  the SQLite database to import/ingest.

### Changed

- README, CLI docs, capture guide, installation docs, and release checklist now
  teach the simpler `run` -> `review` and `import` -> `review` workflows.
- Roadmap now separates `v1.3.0` simplified capture/import UX from `v1.4.0`
  retrospective forensic import for lower-fidelity plain terminal transcripts.

## v1.2.0 - 2026-06-29

### Added

- Decision Dashboard merge-readiness summary for selected sessions.
- Claim-vs-evidence matrix for tests, lint, typecheck, build, and final
  success claims.
- Risk severity drilldown with linked event, command, file, and evidence
  context.
- Two-session run comparison for readiness, risks, verification, files,
  commands, usage, and risk categories.
- Dashboard JSON evidence bundle export endpoint and `JSON evidence` link.
- Synthetic dashboard demo states for ready, needs-review, blocked, empty, and
  comparison flows.
- Current v1.2 dashboard screenshot asset.

### Changed

- Dashboard smoke now covers decision payloads, evidence export hygiene, risk
  drilldown, run comparison, and representative demo states.
- Dashboard docs and README now describe the v1.2 decision dashboard workflow.

## v1.1.0 - 2026-06-29

### Added

- `agentops capture codex` for local `codex exec --json` capture workflows.
- `agentops capture claude` for local Claude Code `stream-json` capture
  workflows.
- Opt-in Codex and Claude Code hook templates that write bounded local
  `agentops.hook-envelope.v1` JSONL artifacts.
- Synthetic hook-envelope fixture coverage.

### Changed

- Claude Code stream detection now recognizes streams that begin with hook
  system events before the session init event.
- Capture docs now describe first-class capture commands, stdout/stderr
  separation, redaction review, and hook template installation boundaries.

## v1.0.0 - 2026-06-28

### Added

- Stable compatibility policy for schemas, adapters, CLI commands, config,
  reports, exports, migrations, and privacy defaults.
- Clone smoke coverage for session reports, repo reports, GitHub-format repo
  reports, JSON export, adapter fixture detection, and dashboard checks.

### Changed

- Package metadata now reports `1.0.0` while npm publication remains deferred
  and `"private": true` stays intentional.
- README, roadmap, CLI, adapter, schema, export, config, packaging, dashboard,
  and PAI docs now point to the same stable/experimental support boundaries.

## v0.9.0 - 2026-06-28

### Added

- Packed npm tarball install smoke that runs the CLI from extracted package contents.
- Dashboard smoke script covering the HTML shell, session API, usage summary, and Markdown report endpoint.
- Golden Markdown report regression fixture and test.
- Reusable release template.

### Changed

- CI now runs package smoke, packed install smoke, large-session smoke, and dashboard smoke.
- Packaging strategy now explicitly defers npm publication through `v1.0.0` and keeps `"private": true` intentional.
- Release checklist is reusable for every release instead of being tied to initial public readiness.

## v0.8.0 - 2026-06-28

### Added

- `agentops export --session <id> --format json` for deterministic session JSON export.
- `agentops export --session <id> --format json --scope repo` for repo-aware JSON export.
- `agentops.export.v1` documentation with privacy defaults and compatibility notes.
- Sanitized hook-envelope JSONL documentation for future local capture integrations.
- OpenTelemetry/GenAI standards mapping notes.
- Export compatibility tests.

### Changed

- OTLP export is explicitly deferred until after `v1.0.0`; future OTLP work should transform `agentops.export.v1`.

## v0.7.0 - 2026-06-28

### Added

- `agentops config --check` for config validation and suppression guardrails.
- Native Claude Code and Codex edge fixtures for partial streams, failed commands, permission-denied output, and retry-like flows.
- Line-specific diagnostics for unsupported native Claude Code and Codex JSONL record shapes.
- Redaction regression coverage for credential-like values, local paths, emails, and nested transcript payloads.
- SQLite migration regression coverage for older local database schemas.
- Large synthetic session smoke for ingest, analysis, and report generation.

### Changed

- CI smoke now covers config validation, native edge fixtures, and the large-session baseline.

## v0.6.0 - 2026-06-28

### Added

- Safe capture guide for native Codex JSONL, Claude Code stream JSON, and PAI/KAI-style post-hoc exports.
- Dashboard Markdown report export for selected sessions.
- Specific evidence-claim flags for missing test, lint, typecheck, and build command evidence.

### Changed

- Markdown reports now group risk flags by severity.
- Documented that generated-file and retry/loop detectors remain in the `v0.7.0` hardening milestone pending broader fixture coverage.

## v0.5.0 - 2026-06-28

### Added

- Native `claude -p --output-format stream-json` JSONL adapter with synthetic fixture coverage.
- Dashboard session search and adapter filtering.
- Npm source package strategy, explicit package contents, and package dry-run smoke.

## v0.4.0 - 2026-06-28

### Added

- Native `codex exec --json` JSONL adapter with synthetic fixture coverage.
- Dashboard MCP/tool usage summary backed by SQLite.
- Release archive smoke script for validating GitHub source archives.
- Claude Code stream JSON fixture research and public-safe fixture plan.

## v0.3.0 - 2026-06-28

### Added

- Optional token and cost usage metadata ingestion, storage, and report rendering.
- Installation strategy documentation and install smoke verification.
- Native Claude Code and Codex adapter research with recommended CLI JSONL targets.
- Local dashboard foundation with SQLite-backed session, timeline, risk, command, and file views.

## v0.2.0 - 2026-06-28

### Added

- `agentops adapters` and `agentops adapters --input <file>` for adapter discovery and detection diagnostics.
- `agentops sessions` for listing ingested sessions.
- `agentops inspect --session <id|latest>` for compact session inspection.
- Sanitized AgentOps JSONL export adapters for Claude Code and Codex.
- Synthetic Claude Code and Codex fixture coverage.
- CLI reference documentation.

### Notes

- Claude Code and Codex support currently means normalized, sanitized AgentOps JSONL exports.
- Native runtime transcript parsing remains planned future work.

## v0.1.0 - 2026-06-28

### Added

- Canonical AgentOps JSONL ingestion.
- PAI export JSONL ingestion.
- Local SQLite session store.
- Markdown session reports.
- Local repo reports.
- GitHub-ready PR comment report output.
- Configurable risk and evidence checks.
- `agentops scan-publication` baseline public-readiness scan.

### Security And Release

- Public-readiness checklist passed.
- Main branch protection enabled.
- Required `Test` and `GitGuardian Security Checks` checks enabled.
- GitHub secret scanning, push protection, and Dependabot security updates enabled.
