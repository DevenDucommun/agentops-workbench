import { appendFileSync, existsSync, readdirSync, statSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { defaultStateDir, enrolledRepository, enrollRepository, findRepositoryRoots, unenrollRepository } from "./enrollment";
import { withRecorderLocks } from "./forgetLock";
import { existingLegacyPath, forgottenPath, legacySpoolOwnership, recordedSessionId, recoverySessionId, recoverySpool, spoolGeneration, spoolPath, unforget } from "./spool";

// `agentops recorder enable|disable|status|forget` (spec R1.7). Dispatched from
// src/main.ts like `hook`, so it works in the release binary and `bun run
// agentops`. Enrollment is per repository and lives in the user state dir.

export const PLUGIN_INSTALL = "/plugin install agentops-recorder --marketplace DevenDucommun/agentops-workbench";

export type CommandResult = { stdout: string; stderr?: string; exitCode: number };
export type RecorderCommandOptions = { cwd?: string; env?: NodeJS.ProcessEnv };

const USAGE = "Usage: agentops recorder enable|disable|status\n       agentops recorder forget <session-id>\n";

export async function runRecorderCommand(args: string[], options: RecorderCommandOptions = {}): Promise<CommandResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stateDir = defaultStateDir(env);
  const roots = findRepositoryRoots(cwd);
  const [sub] = args;

  if (sub !== "enable" && sub !== "disable" && sub !== "status" && sub !== "forget") return { stdout: "", stderr: USAGE, exitCode: 1 };
  if (sub === "forget" && (args.length !== 2 || !args[1])) return { stdout: "", stderr: USAGE, exitCode: 1 };
  if (!roots) return { stdout: "", stderr: `Not inside a git repository: ${cwd}\nThe recorder is enabled per repository; run this from the repository you want recorded.\n`, exitCode: 1 };

  if (sub === "enable") {
    const repo = enrollRepository(cwd, stateDir);
    // Plugin scope is checked against this checkout: a project install in the
    // main checkout does not cover a session started in a linked worktree.
    const plugin = recorderPluginState(env, roots.checkout, realDirectory(cwd) ?? cwd);
    const hasBinary = binaryOnPath(env);
    const lines = [
      `Recorder enabled for ${repo}.`,
      pluginStatusLine(plugin)
    ];
    if (!hasBinary) lines.push(`Warning: the agentops binary is not on PATH, so the plugin's hooks will do nothing. Install it (docs/INSTALLATION.md) or set AGENTOPS_BIN.`);
    if (!gitignoresAgentops(repo)) lines.push("Warning: .agentops/ is not in .gitignore; recorded sessions are stored there. Run `agentops init` or add it.");
    return { stdout: `${lines.join("\n")}\n`, exitCode: 0 };
  }

  if (sub === "forget") return forgetSession(args[1] as string, forgetStores(cwd, env, roots.main), join(stateDir, "spool"));

  if (sub === "disable") {
    const removed = unenrollRepository(cwd, stateDir);
    const text = removed
      ? `Recorder disabled for ${roots.main}. New sessions are not recorded. Existing spools stay in ${join(stateDir, "spool")} and imported sessions stay in ${recorderStore(cwd, env, roots.main)} until you remove them (docs/RECORDER.md, "Removing recorded data").`
      : `Recorder was not enabled for ${roots.main}.`;
    return { stdout: `${text}\n`, exitCode: 0 };
  }

  const enrolled = enrolledRepository(cwd, stateDir) !== null;
  // Status reports what the hook and `agentops check` use from this directory:
  // AGENTOPS_DB resolved against the real working directory when set, otherwise
  // the repository's shared store; the turn-end verdict follows this directory's
  // agentops.config.json, or the checkout root's when it has none.
  const here = realDirectory(cwd) ?? cwd;
  const store = recorderStore(cwd, env, roots.main);
  const verdictConfigDir = existsSync(join(here, "agentops.config.json")) ? here : roots.checkout;
  const lines = [
    `Repository: ${roots.main}${roots.checkout !== roots.main ? ` (worktree ${roots.checkout})` : ""}`,
    `Recorder: ${enrolled ? "enabled" : "disabled"} (repository enrollment)`,
    `agentops binary on PATH: ${binaryOnPath(env) ? "yes" : "no"}`,
    `Turn-end verdict (recorder.verdict): ${configFlag(verdictConfigDir, "recorder", "verdict") === true ? "on" : "off"}`,
    `State directory: ${stateDir}`,
    `Recorded sessions in ${store}: ${await recordedSessions(store)}`,
    pluginStatusLine(recorderPluginState(env, roots.checkout, here))
  ];
  return { stdout: `${lines.join("\n")}\n`, exitCode: 0 };
}

type PluginSetting = "enabled" | "disabled" | "unknown";
type CheckoutSetting = { file: string; value: PluginSetting };
export type PluginState =
  | { kind: "installed"; scope: string; key: string; user?: PluginSetting; overrides: CheckoutSetting[] }
  | { kind: "missing" }
  | { kind: "unknown"; reason: string };

/**
 * Whether Claude Code has the recorder plugin installed for `checkout` (the
 * root of the session's working tree), from plugins/installed_plugins.json
 * under CLAUDE_CONFIG_DIR, else $HOME/.claude. A user-scope install counts
 * everywhere; a project or local install only for exactly its own checkout, so
 * a worktree nested inside the main checkout is not covered by the main
 * checkout's install. A project or local install counts in its own directory
 * and below, but never across into another checkout. Installation and settings are reported separately.
 * An unreadable installation record or missing config directory reports "unknown".
 */
export function recorderPluginState(env: NodeJS.ProcessEnv, checkout: string, cwd: string = checkout): PluginState {
  const configDir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : "");
  if (!configDir) return { kind: "unknown", reason: "neither CLAUDE_CONFIG_DIR nor HOME is set" };
  const file = join(configDir, "plugins", "installed_plugins.json");
  let plugins: unknown;
  try {
    plugins = (JSON.parse(readFileSync(file, "utf8")) as { plugins?: unknown }).plugins;
  } catch (error) {
    // Only a record that is not there is "missing". A permission error or a
    // corrupt file leaves the answer unknown.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unknown", reason: `could not read ${file}` };
  }
  if (!plugins || typeof plugins !== "object") return { kind: "unknown", reason: `unrecognized format in ${file}` };
  const root = realDirectory(checkout) ?? checkout;
  const here = realDirectory(cwd) ?? cwd;
  const within = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);
  for (const [key, installs] of Object.entries(plugins as Record<string, unknown>)) {
    if (!key.startsWith("agentops-recorder@") || !Array.isArray(installs)) continue;
    for (const install of installs as { scope?: unknown; projectPath?: unknown }[]) {
      if (typeof install?.scope !== "string") continue;
      if (install.scope === "user") return withSettings(configDir, key, "user", root, here);
      if (typeof install.projectPath !== "string") continue;
      const project = realDirectory(install.projectPath) ?? install.projectPath;
      // Covers this directory, and stays inside this checkout: a main-checkout
      // install does not reach a worktree nested below it.
      if (within(here, project) && within(project, root)) return withSettings(configDir, key, install.scope, root, here, project);
    }
  }
  return { kind: "missing" };
}

// Show the settings themselves: AgentOps cannot know which sources a separate
// Claude launcher will load. An installation receipt is never an enablement flag.
function readPluginSetting(file: string, key: string): PluginSetting | undefined {
  try {
    const settings = JSON.parse(readFileSync(file, "utf8"));
    const value = settings.enabledPlugins?.[key];
    if (value === undefined) return undefined;
    if (value === true) return "enabled";
    if (value === false) return "disabled";
    return "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unknown";
  }
}

function withSettings(configDir: string, key: string, scope: string, root: string, here: string, project = root): PluginState {
  const user = readPluginSetting(join(configDir, "settings.json"), key);
  const overrides: CheckoutSetting[] = [];
  for (const dir of new Set([root, project, here])) {
    for (const name of ["settings.json", "settings.local.json"]) {
      const file = join(dir, ".claude", name);
      const value = readPluginSetting(file, key);
      if (value !== undefined) overrides.push({ file: relative(root, file), value });
    }
  }
  return { kind: "installed", key, scope, user, overrides };
}

function pluginStatusLine(plugin: PluginState): string {
  if (plugin.kind === "installed") {
    return [
      `Plugin: installed (${plugin.scope} scope)`,
      `  ${plugin.key} in user settings: ${plugin.user ?? "disabled (no enablement entry)"}`,
      ...plugin.overrides.map(({ file, value }) => `  ${file}: ${value}`),
      "  Check your launcher’s effective setting with `claude plugin list --json`. Use /plugin to change it.",
    ].join("\n");
  }
  if (plugin.kind === "missing") return `Plugin: not installed. In Claude Code: ${PLUGIN_INSTALL}`;
  return `Plugin: could not check (${plugin.reason}). If it is not installed: ${PLUGIN_INSTALL}`;
}

/**
 * Removes one recorded session: its rows in the repository's store (events,
 * commands, files, flags and commit links cascade) and its spool and error
 * files, under the session's spool lock. Nothing else is touched, so other
 * sessions keep verifying.
 */
async function forgetSession(sessionId: string, stores: string[], spoolDir: string): Promise<CommandResult> {
  const { Database } = await import("bun:sqlite");
  // Hold the session's spool lock for the whole removal: a hook appending at
  // the same moment would otherwise recreate the spool mid-chain after it was
  // deleted. A held lock is never reclaimed, however old (a slow writer may still
  // be running); forget waits briefly, then gives up and deletes nothing.
  let locked: ReturnType<typeof withRecorderLocks<{ removed: string[]; warning?: string }>>;
  try {
    const spool = spoolPath(spoolDir, sessionId) as string;
    const recovery = recoverySpool(spool);
    const legacy = existingLegacyPath(spoolDir, sessionId);
    // The canonical lock serializes both current spool names.
    const paths = legacy ? [spool, recovery, legacy] : [spool, recovery];
    locked = withRecorderLocks(spoolDir, paths, FORGET_LOCK_TIMEOUT_MS, () => {
      const removed: string[] = [];
      // Exact names only: on a case-insensitive volume another spelling of the id
      // would otherwise reach this session's spool while SQLite matches exactly.
      const present = existingExactly(spoolDir);
      // Revalidate legacy ownership after locking the old name.
      const ownership = legacy && existingLegacyPath(spoolDir, sessionId) ? legacySpoolOwnership(legacy, sessionId) : undefined;
      const partial = ownership === "ambiguous";
      const owned = partial ? [recovery] : [spool, recovery, ...(legacy && ownership === "owned" ? [legacy] : [])];
      // Record the generation being removed before the rows go: an import of it
      // that is already running checks this inside its write transaction, so it
      // either commits before the delete below or stores nothing.
      const generations = new Map<string, string>();
      const cappedHeads: string[] = [];
      for (const path of owned) {
        if (!present.has(basename(path))) continue;
        const content = readFileSync(path, "utf8");
        const generation = spoolGeneration(content);
        if (generation !== null) generations.set(path, generation);
        // An older all-capped chain could be imported under a
        // content-derived ID. Its first stored event hash proves ownership.
        try {
          const first = JSON.parse(content.split("\n", 1)[0]);
          if (first.truncated && first.seq === 1 && typeof first.hash === "string" &&
              first.eventId === `${sessionId}:1`) cappedHeads.push(first.hash);
        } catch { /* A torn first line supplies no ownership evidence. */ }
      }
      // Take an exclusive lock on every store before deleting from any, so a busy
      // store, or one a reader holds, stops forget with every store unchanged.
      // EXCLUSIVE (not IMMEDIATE) also locks out readers, so no COMMIT below can
      // wait on one after another store has committed. All stores share one wait budget.
      const deadline = Date.now() + FORGET_STORE_BUSY_TIMEOUT_MS;
      const open: InstanceType<typeof Database>[] = [];
      const marked = new Map<string, string>();
      try {
        for (const [path, generation] of generations) {
          writeFileSync(join(path + ".lock", "generation"), generation, { mode: 0o600 });
          appendFileSync(forgottenPath(path), `${generation}\n`, { mode: 0o600 });
          marked.set(path, generation);
        }
        try {
          for (const store of stores) {
            if (!storeExists(store)) continue;
            const db = new Database(store);
            open.push(db);
            db.exec(`PRAGMA busy_timeout = ${Math.max(1, deadline - Date.now())}`);
            db.exec("PRAGMA foreign_keys = ON");
            db.exec("BEGIN EXCLUSIVE");
          }
          // Exact id only. A redacted id is shared by every id of its kind, so it
          // never identifies one session.
          const changes = open.map((db) => {
            const remove = db.query("DELETE FROM sessions WHERE id = CAST(? AS TEXT)");
            let count = remove.run(Buffer.from(recoverySessionId(sessionId))).changes;
            if (!partial) count += remove.run(Buffer.from(recordedSessionId(sessionId))).changes;
            for (const hash of cappedHeads) {
              count += db.query(`DELETE FROM sessions WHERE source_adapter = 'claude-hooks'
                AND substr(id, -33, 1) IN ('-', '_', '~') AND substr(id, -32) NOT GLOB '*[^a-f0-9]*'
                AND id IN (SELECT session_id FROM events WHERE seq = 1 AND event_hash = ?)`).run(hash).changes;
            }
            return count;
          });
          for (const db of open) db.exec("COMMIT");
          open.forEach((db, i) => {
            if ((changes[i] ?? 0) > 0) removed.push(`session ${sessionId} from ${db.filename}`);
          });
        } catch (error) {
          for (const db of open) if (db.inTransaction) db.exec("ROLLBACK");
          throw error;
        } finally {
          for (const db of open) db.close();
        }
      } catch (error) {
        // Nothing was deleted: later imports of this spool must still happen.
        for (const [path, generation] of marked) unforget(path, generation);
        throw error;
      }
      for (const file of owned.flatMap((path) => [path, path.replace(/\.jsonl$/, ".errors.jsonl")])) {
        if (!existingExactly(spoolDir).has(basename(file))) continue;
        rmSync(file, { force: true });
        removed.push(file);
      }
      if (!partial) return { removed };
      const errors = spool.replace(/\.jsonl$/, ".errors.jsonl");
      const sidecar = present.has(basename(errors)) ? ` Retained recorder errors: ${errors}.` : "";
      return { removed, warning: `Legacy spool ownership is ambiguous. The earlier spool and historical session rows remain for manual review.${sidecar}\n` };
    });
  } catch (error) {
    // Listing, reading and the store delete fail before anything is removed; run
    // forget again once the cause is fixed to finish.
    return { stdout: "", stderr: `Could not forget session ${sessionId}: ${error instanceof Error ? error.message : String(error)}. Run it again once this is fixed.\n`, exitCode: 1 };
  }
  if (!locked.ok) {
    const busy = locked.reason === "lock-timeout";
    return {
      stdout: "",
      stderr: busy
        ? `Session ${sessionId} is being recorded right now (its spool is locked). Nothing was removed; try again when the session has ended. If no session is running, a crashed hook left ${spoolPath(spoolDir, sessionId)}.lock behind; delete it and retry.\n`
        : `Could not lock session ${sessionId}: ${locked.detail}. Nothing was removed.\n`,
      exitCode: 1
    };
  }
  const { removed, warning } = locked.value;
  const result = removed.length
    ? `Removed:\n${removed.map((item) => `- ${item}`).join("\n")}`
    : `Nothing recorded for session ${sessionId} in the checked locations.`;
  const checked = stores.map((store) => `- ${store}`).join("\n");
  return { stdout: `${result}\nStore paths checked:\n${checked}\nSpool directory checked: ${spoolDir}\n`, stderr: warning, exitCode: warning ? 1 : 0 };
}

/** How long forget waits for a hook to finish appending before giving up. */
const FORGET_LOCK_TIMEOUT_MS = 2000;
/**
 * How long forget waits, in total across every store, for other connections to
 * finish before giving up.
 */
const FORGET_STORE_BUSY_TIMEOUT_MS = 2500;

/**
 * Whether the store exists. Only a missing file means there is none; a store
 * that cannot be reached (a directory without permission) is an error, so
 * forget stops before removing the spool instead of reporting success.
 */
function storeExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** File names in a directory, exactly as stored. A missing directory has none; any other error propagates. */
function existingExactly(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

function binaryOnPath(env: NodeJS.ProcessEnv): boolean {
  return Bun.which(env.AGENTOPS_BIN || "agentops", { PATH: env.PATH ?? "" }) !== null;
}

function gitignoresAgentops(repo: string): boolean {
  try {
    return readFileSync(join(repo, ".gitignore"), "utf8")
      .split(/\r?\n/)
      .some((line) => /^\/?\.agentops\/?$/.test(line.trim()));
  } catch {
    return false;
  }
}

function configFlag(repo: string, section: string, key: string): unknown {
  try {
    return JSON.parse(readFileSync(join(repo, "agentops.config.json"), "utf8"))?.[section]?.[key];
  } catch {
    return undefined;
  }
}

async function recordedSessions(store: string): Promise<number> {
  if (!existsSync(store)) return 0;
  const { Database } = await import("bun:sqlite");
  const db = new Database(store, { readonly: true });
  try {
    const row = db.query("SELECT COUNT(*) AS n FROM sessions WHERE source_adapter = 'claude-hooks'").get() as { n: number } | null;
    return row?.n ?? 0;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

/**
 * Every store the session can be in from this directory, whether or not the
 * repository is enrolled now. With AGENTOPS_DB set, hooks, audit and check all
 * use it. Otherwise store.ts defaultStorePath picks the repository's store when
 * enrolled, and this directory's `.agentops/agentops.db` or the repository's
 * when not; enrollment can change between a restore and forget, so both count.
 * Deduplicated by real path.
 */
function forgetStores(cwd: string, env: NodeJS.ProcessEnv, mainRoot: string): string[] {
  const here = realDirectory(cwd) ?? cwd;
  const candidates = env.AGENTOPS_DB !== undefined
    ? [recorderStore(cwd, env, mainRoot)]
    : [join(mainRoot, ".agentops", "agentops.db"), join(here, ".agentops", "agentops.db")];
  const byRealPath = new Map<string, string>();
  for (const store of candidates) {
    const real = realDirectory(store) ?? store;
    if (!byRealPath.has(real)) byRealPath.set(real, store);
  }
  return [...byRealPath.values()];
}

/** The store the hook imports into from `cwd`: AGENTOPS_DB resolved against the real directory, else the repository's shared store. */
function recorderStore(cwd: string, env: NodeJS.ProcessEnv, mainRoot: string): string {
  return env.AGENTOPS_DB !== undefined ? resolve(realDirectory(cwd) ?? cwd, env.AGENTOPS_DB) : join(mainRoot, ".agentops", "agentops.db");
}

/** The real path of a directory, or null when it cannot be resolved. */
function realDirectory(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
