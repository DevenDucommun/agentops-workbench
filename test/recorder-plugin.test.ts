import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { PLUGIN_INSTALL, runRecorderCommand } from "../src/recorder/command";
import { enrolledRepository } from "../src/recorder/enrollment";

const ROOT = join(import.meta.dir, "..");
const readJson = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

// The events spike S1 recommends registering.
const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"];

describe("plugin packaging", () => {
  test("marketplace manifest lists agentops-recorder from ./plugin", () => {
    const marketplace = readJson(".claude-plugin/marketplace.json");
    expect(marketplace).toMatchObject({ name: "agentops-workbench", owner: { name: expect.any(String) } });
    expect(marketplace.plugins).toEqual([expect.objectContaining({ name: "agentops-recorder", source: "./plugin" })]);
    expect(PLUGIN_INSTALL).toBe("/plugin install agentops-recorder --marketplace DevenDucommun/agentops-workbench");
  });

  test("plugin manifest names the plugin and hooks.json registers one command per recorded event", () => {
    expect(readJson("plugin/.claude-plugin/plugin.json")).toMatchObject({ name: "agentops-recorder", license: "MIT" });
    // Release checklist: the plugin's version matches the CLI's.
    expect(readJson("plugin/.claude-plugin/plugin.json").version).toBe(readJson("package.json").version);
    const { hooks } = readJson("plugin/hooks/hooks.json");
    expect(Object.keys(hooks)).toEqual(EVENTS);
    for (const event of EVENTS) {
      expect(hooks[event]).toEqual([{ matcher: "", hooks: [{ type: "command", command: expect.stringContaining(` hook ${event};`) }] }]);
    }
  });

  const command = (event: string) => readJson("plugin/hooks/hooks.json").hooks[event][0].hooks[0].command as string;
  const sh = (cmd: string, env: Record<string, string>, stdin = "{}") => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", ...env }, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("a hook command exits 0 silently when the agentops binary is missing", () => {
    for (const event of EVENTS) {
      expect(sh(command(event), { AGENTOPS_BIN: "agentops-binary-that-does-not-exist" })).toEqual({ code: 0, out: "", err: "" });
      expect(sh(command(event), {})).toEqual({ code: 0, out: "", err: "" });
    }
  });

  test("a hook command runs the binary with its event name and passes stdin and stdout through", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentops-plugin-cmd-"));
    const fake = join(dir, "fake-agentops");
    writeFileSync(fake, '#!/bin/sh\nprintf "args=%s %s stdin=" "$1" "$2"\ncat\n');
    chmodSync(fake, 0o755);
    expect(sh(command("Stop"), { AGENTOPS_BIN: fake }, '{"x":1}')).toEqual({ code: 0, out: 'args=hook Stop stdin={"x":1}', err: "" });
  });
});

describe("agentops recorder", () => {
  function repo() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-recorder-cmd-")));
    const dir = join(root, "repo");
    mkdirSync(join(dir, "src"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q", dir]);
    return { dir, env: { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state") } };
  }

  test("enable, status and disable round-trip, from a subdirectory too", async () => {
    const { dir, env } = repo();
    const off = await runRecorderCommand(["status"], { cwd: dir, env });
    expect(off.stdout).toContain("Recorder: disabled");
    expect(off.stdout).toContain("Recorded sessions in");

    const on = await runRecorderCommand(["enable"], { cwd: join(dir, "src"), env });
    expect(on.exitCode).toBe(0);
    expect(on.stdout).toContain(`Recorder enabled for ${dir}.`);
    expect(on.stdout).toContain(PLUGIN_INSTALL);
    expect(on.stdout).toContain("agentops binary is not on PATH");
    expect(on.stdout).toContain(".agentops/ is not in .gitignore");
    expect(enrolledRepository(dir, env.AGENTOPS_STATE_DIR)).toBe(dir);
    expect((await runRecorderCommand(["status"], { cwd: dir, env })).stdout).toContain("Recorder: enabled");

    const disabled = await runRecorderCommand(["disable"], { cwd: dir, env });
    expect(disabled.stdout).toContain(`Recorder disabled for ${dir}.`);
    expect(enrolledRepository(dir, env.AGENTOPS_STATE_DIR)).toBeNull();
    expect((await runRecorderCommand(["disable"], { cwd: dir, env })).stdout).toContain("was not enabled");
  });

  test("enable skips the warnings when the binary is on PATH and .agentops/ is ignored", async () => {
    const { dir, env } = repo();
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n.agentops/\n");
    const bin = mkdtempSync(join(tmpdir(), "agentops-bin-"));
    writeFileSync(join(bin, "agentops"), "#!/bin/sh\n");
    chmodSync(join(bin, "agentops"), 0o755);
    const out = await runRecorderCommand(["enable"], { cwd: dir, env: { ...env, PATH: `${bin}:/usr/bin:/bin` } });
    expect(out.stdout).not.toContain("Warning");
  });

  test("usage errors and non-repositories exit 1", async () => {
    const { env } = repo();
    expect(await runRecorderCommand([], { env })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Usage: agentops recorder") });
    expect(await runRecorderCommand(["bogus"], { env })).toMatchObject({ exitCode: 1 });
    const notRepo = realpathSync(mkdtempSync(join(tmpdir(), "agentops-not-repo-")));
    expect(await runRecorderCommand(["enable"], { cwd: notRepo, env })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Not inside a git repository") });
  });

  // src/main.ts is the compiled binary's entry; bin/agentops is the package.json
  // bin used by source and PATH installs. Both must dispatch recorder and hook.
  for (const entry of [join("src", "main.ts"), join("bin", "agentops")]) {
    test(`${entry} dispatches recorder and hook`, () => {
      const { dir, env } = repo();
      const run = (args: string[], stdin = "") =>
        Bun.spawnSync([process.execPath, join(ROOT, entry), ...args], { cwd: dir, env: { ...env, HOME: process.env.HOME ?? "" }, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
      const status = run(["recorder", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout.toString()).toContain("Recorder: disabled");
      const hook = run(["hook", "Stop"], "{}");
      expect(hook.exitCode).toBe(0);
      expect(hook.stderr.toString()).toBe("");
    });
  }
});

describe("review 6009787233: recorder status matches what the hook and check use", () => {
  const setup = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-status-")));
    const dir = join(root, "repo");
    mkdirSync(join(dir, "pkg"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q", dir]);
    return { dir, env: { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state") } };
  };

  test("with AGENTOPS_DB set, status counts the sessions in that store", async () => {
    const { dir, env } = setup();
    const { openStore, ingestTranscript } = await import("../src/store");
    const { parseClaudeHooksJsonl } = await import("../src/claudeHooks");
    const { defaultConfig } = await import("../src/config");
    const custom = join(dir, "custom.db");
    const store = openStore(custom);
    const line = JSON.stringify({ session_id: "status-1", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "hi" });
    ingestTranscript(store, parseClaudeHooksJsonl("s.jsonl", `${line}\n`, defaultConfig), defaultConfig);
    store.db.close();
    const out = (await runRecorderCommand(["status"], { cwd: dir, env: { ...env, AGENTOPS_DB: "custom.db" } })).stdout;
    expect(out).toContain(`Recorded sessions in ${custom}: 1`);
  });

  test("from a package directory, status reports that directory's turn-end verdict setting", async () => {
    const { dir, env } = setup();
    writeFileSync(join(dir, "pkg", "agentops.config.json"), JSON.stringify({ recorder: { verdict: true } }));
    expect((await runRecorderCommand(["status"], { cwd: join(dir, "pkg"), env })).stdout).toContain("Turn-end verdict (recorder.verdict): on");
    expect((await runRecorderCommand(["status"], { cwd: dir, env })).stdout).toContain("Turn-end verdict (recorder.verdict): off");
  });
});

test("recorder disable names the store AGENTOPS_DB points to", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-disable-")));
  const dir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", dir]);
  const env = { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state"), AGENTOPS_DB: "review.db" };
  await runRecorderCommand(["enable"], { cwd: dir, env });
  const out = (await runRecorderCommand(["disable"], { cwd: dir, env })).stdout;
  expect(out).toContain(join(dir, "review.db"));
});

describe("#157 dogfood: recorder status and enable detect the installed plugin", () => {
  function setup(installs: unknown) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-plugin-state-")));
    const dir = join(root, "repo");
    mkdirSync(join(dir, "src"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q", dir]);
    const config = join(root, "claude");
    if (installs !== undefined) {
      mkdirSync(join(config, "plugins"), { recursive: true });
      writeFileSync(join(config, "plugins", "installed_plugins.json"), typeof installs === "string" ? installs : JSON.stringify({ version: 2, plugins: installs }));
    }
    return { root, dir, env: { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state"), CLAUDE_CONFIG_DIR: config } };
  }
  const status = async (dir: string, env: Record<string, string>) => (await runRecorderCommand(["status"], { cwd: join(dir, "src"), env })).stdout;

  test("a user-scope install without an enablement entry is disabled in user settings", async () => {
    const { dir, env } = setup({ "agentops-recorder@agentops-workbench": [{ scope: "user", version: "3.3.0-dev" }] });
    const out = await status(dir, env);
    expect(out).toContain("Plugin: installed (user scope)");
    expect(out).not.toContain(PLUGIN_INSTALL);
    // AGENTOPS_BIN names an executable that exists, so the hooks can run.
    const on = (await runRecorderCommand(["enable"], { cwd: dir, env: { ...env, AGENTOPS_BIN: "/bin/sh" } })).stdout;
    expect(on).toContain("in user settings: disabled (no enablement entry)");
    expect(out).toContain("in user settings: disabled (no enablement entry)");
    expect(on).not.toContain("sessions here are recorded");
    expect(on).not.toContain(PLUGIN_INSTALL);
  });

  test("a project install counts only in its own project", async () => {
    const mine = setup({});
    const here = setup({ "agentops-recorder@other-marketplace": [{ scope: "project", projectPath: mine.dir }] });
    // The fixture's install record points at another repository: not installed here.
    expect(await status(here.dir, here.env)).toContain(`Plugin: not installed. In Claude Code: ${PLUGIN_INSTALL}`);
    const own = setup({});
    writeFileSync(join(own.env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "agentops-recorder@agentops-workbench": [{ scope: "local", projectPath: own.dir }] } }));
    expect(await status(own.dir, own.env)).toContain("Plugin: installed (local scope)");
  });

  test("no install record, another plugin only, or an unreadable record", async () => {
    const none = setup(undefined);
    expect(await status(none.dir, none.env)).toContain(`Plugin: not installed. In Claude Code: ${PLUGIN_INSTALL}`);
    const other = setup({ "agentops-recorder-fork@x": [{ scope: "user" }], "something@y": [{ scope: "user" }] });
    expect(await status(other.dir, other.env)).toContain("Plugin: not installed.");
    const broken = setup("{not json");
    expect(await status(broken.dir, broken.env)).toContain(`Plugin: could not check (could not read ${join(broken.env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json")}). If it is not installed: ${PLUGIN_INSTALL}`);
  });

  test("without HOME or CLAUDE_CONFIG_DIR the check is reported as unknown, never as installed", async () => {
    const { dir, env } = setup(undefined);
    const { CLAUDE_CONFIG_DIR: _, ...bare } = env;
    expect(await status(dir, bare)).toContain("Plugin: could not check (neither CLAUDE_CONFIG_DIR nor HOME is set)");
  });
});

describe("review 6160352318: plugin checks follow the session's directory and stay honest", () => {
  function setup(installs: (dirs: { main: string; worktree: string }) => unknown) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-plugin-wt-")));
    const main = join(root, "main");
    const worktree = join(root, "wt");
    mkdirSync(main);
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", main, "-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", ...a]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("worktree", "add", "-q", worktree);
    const config = join(root, "claude");
    mkdirSync(join(config, "plugins"), { recursive: true });
    const body = installs({ main, worktree });
    writeFileSync(join(config, "plugins", "installed_plugins.json"), typeof body === "string" ? body : JSON.stringify({ plugins: body }));
    return { main, worktree, env: { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state"), CLAUDE_CONFIG_DIR: config } };
  }

  test("a project install in the main checkout does not count in a linked worktree", async () => {
    const { main, worktree, env } = setup(({ main }) => ({ "agentops-recorder@agentops-workbench": [{ scope: "project", projectPath: main }] }));
    expect((await runRecorderCommand(["status"], { cwd: main, env })).stdout).toContain("Plugin: installed (project scope)");
    expect((await runRecorderCommand(["status"], { cwd: worktree, env })).stdout).toContain("Plugin: not installed.");
    const on = (await runRecorderCommand(["enable"], { cwd: worktree, env })).stdout;
    expect(on).not.toContain("New Claude Code sessions here are recorded");
    expect(on).toContain(PLUGIN_INSTALL);
  });

  test("enable reports an unreadable plugin record as unknown, not as missing", async () => {
    const { main, env } = setup(() => "{not json");
    const on = (await runRecorderCommand(["enable"], { cwd: main, env })).stdout;
    expect(on).toContain("Plugin: could not check (could not read");
    expect(on).not.toContain("recorded once the plugin is installed");
  });

  test("`bun run agentops` does not load .env", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.agentops).toBe("bun --no-env-file ./src/main.ts");
  });
});

describe("review 6160461238: plugin check edge cases", () => {
  function setup(nestedWorktree: boolean) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-plugin-edge-")));
    const main = join(root, "main");
    mkdirSync(main);
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", main, "-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", ...a]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const worktree = join(main, ".worktrees", "wt");
    if (nestedWorktree) git("worktree", "add", "-q", worktree);
    const config = join(root, "claude");
    mkdirSync(join(config, "plugins"), { recursive: true });
    const env = { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state"), CLAUDE_CONFIG_DIR: config };
    const record = (plugins: unknown) => writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins }));
    return { main, worktree, config, env, record };
  }

  test("a project install in the main checkout does not count in a worktree nested inside it", async () => {
    const { main, worktree, env, record } = setup(true);
    record({ "agentops-recorder@agentops-workbench": [{ scope: "local", projectPath: main }] });
    expect((await runRecorderCommand(["status"], { cwd: main, env })).stdout).toContain("Plugin: installed (local scope)");
    expect((await runRecorderCommand(["status"], { cwd: worktree, env })).stdout).toContain("Plugin: not installed.");
    expect((await runRecorderCommand(["enable"], { cwd: worktree, env: { ...env, AGENTOPS_BIN: "/bin/sh" } })).stdout).not.toContain("New Claude Code sessions here are recorded");
  });

  test.skipIf(process.getuid?.() === 0)("a record that exists but cannot be read is unknown, not missing", async () => {
    const { main, config, env, record } = setup(false);
    record({ "agentops-recorder@agentops-workbench": [{ scope: "user" }] });
    chmodSync(join(config, "plugins"), 0o000);
    try {
      expect((await runRecorderCommand(["status"], { cwd: main, env })).stdout).toContain("Plugin: could not check (could not read");
      expect((await runRecorderCommand(["enable"], { cwd: main, env })).stdout).toContain("Plugin: could not check (could not read");
    } finally {
      chmodSync(join(config, "plugins"), 0o755);
    }
  });

  test("enable does not promise recording when the hooks cannot find agentops", async () => {
    const { main, env, record } = setup(false);
    record({ "agentops-recorder@agentops-workbench": [{ scope: "user" }] });
    const on = (await runRecorderCommand(["enable"], { cwd: main, env: { ...env, AGENTOPS_BIN: join(main, "missing-agentops") } })).stdout;
    expect(on).not.toContain("New Claude Code sessions here are recorded");
    expect(on).toContain("Plugin: installed (user scope)");
    expect(on).toContain("agentops binary is not on PATH");
  });
});

describe("review 6160763668: local installs from a subdirectory, and disabled plugins", () => {
  function setup() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agentops-plugin-r3-")));
    const dir = join(root, "repo");
    mkdirSync(join(dir, "src"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q", dir]);
    const config = join(root, "claude");
    mkdirSync(join(config, "plugins"), { recursive: true });
    const env = { PATH: "/usr/bin:/bin", AGENTOPS_STATE_DIR: join(root, "state"), CLAUDE_CONFIG_DIR: config, AGENTOPS_BIN: "/bin/sh" };
    const record = (plugins: unknown) => writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins }));
    return { dir, config, env, record };
  }
  const key = "agentops-recorder@agentops-workbench";

  test("a local install made from repo/src counts in repo/src and below, not at the repository root", async () => {
    const { dir, env, record } = setup();
    record({ [key]: [{ scope: "local", projectPath: join(dir, "src") }] });
    expect((await runRecorderCommand(["status"], { cwd: join(dir, "src"), env })).stdout).toContain("Plugin: installed (local scope)");
    expect((await runRecorderCommand(["enable"], { cwd: join(dir, "src"), env })).stdout).toContain("Plugin: installed (local scope)");
    expect((await runRecorderCommand(["status"], { cwd: dir, env })).stdout).toContain("Plugin: not installed.");
  });

  test("a plugin disabled in user settings is reported as disabled, and enable does not promise recording", async () => {
    const { dir, config, env, record } = setup();
    record({ [key]: [{ scope: "user" }] });
    writeFileSync(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { [key]: false } }));
    expect((await runRecorderCommand(["status"], { cwd: dir, env })).stdout).toContain("in user settings: disabled");
    const on = (await runRecorderCommand(["enable"], { cwd: dir, env })).stdout;
    expect(on).not.toContain("New Claude Code sessions here are recorded");
    expect(on).toContain("in user settings: disabled");
  });

  test("checkout-local enablement is visible separately from user-only launch settings", async () => {
    const { dir, config, env, record } = setup();
    record({ [key]: [{ scope: "user" }] });
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { [key]: true } }));
    for (const sub of ["status", "enable"]) {
      const { stdout } = await runRecorderCommand([sub], { cwd: dir, env });
      expect(stdout).toContain("in user settings: disabled (no enablement entry)");
      expect(stdout).toContain(".claude/settings.local.json: enabled");
      expect(stdout).not.toContain("sessions here are recorded");
    }

    writeFileSync(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { [key]: true } }));
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [key]: true } }));
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { [key]: false } }));
    const { stdout } = await runRecorderCommand(["status"], { cwd: dir, env });
    expect(stdout).toContain("in user settings: enabled");
    expect(stdout).toContain(".claude/settings.json: enabled");
    expect(stdout).toContain(".claude/settings.local.json: disabled");
  });

  test("unreadable settings leave enablement unknown without losing the installation", async () => {
    const { dir, config, env, record } = setup();
    record({ [key]: [{ scope: "user" }] });
    writeFileSync(join(config, "settings.json"), "{broken");
    const { stdout } = await runRecorderCommand(["status"], { cwd: dir, env });
    expect(stdout).toContain("Plugin: installed (user scope)");
    expect(stdout).toContain("in user settings: unknown");
  });
});
