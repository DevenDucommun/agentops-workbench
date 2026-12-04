import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("a user install creates its destination without sudo and cleans up incomplete downloads", () => {
  const root = mkdtempSync(join(tmpdir(), "agentops-install-"));
  const tools = join(root, "tools");
  const temp = join(root, "temp");
  const target = join(root, "user prefix", "bin");
  mkdirSync(temp);
  mkdirSync(tools);
  const stub = (name: string, script: string) => {
    writeFileSync(join(tools, name), "#!/bin/sh\n" + script);
    chmodSync(join(tools, name), 0o755);
  };
  stub("curl", 'echo downloaded > "$4"\nexit "$CURL_EXIT"');
  stub("sudo", "exit 94");
  const run = (exit: number) => spawnSync("sh", [join(import.meta.dir, "../install.sh")], {
    env: { ...process.env, PATH: tools + ":" + process.env.PATH, TMPDIR: temp, AGENTOPS_INSTALL_DIR: target, AGENTOPS_VERSION: "v0", CURL_EXIT: String(exit) }
  });
  expect(run(22).status).toBe(22);
  expect(readdirSync(temp)).toEqual([]);
  expect(existsSync(join(target, "agentops"))).toBe(false);
  expect(run(0).status).toBe(0);
  expect(readFileSync(join(target, "agentops"), "utf8")).toBe("downloaded\n");
});

// #211: an older agentops earlier on PATH keeps running after an install.
function shadowSetup() {
  const root = mkdtempSync(join(tmpdir(), "agentops-install-shadow-"));
  const tools = join(root, "tools");
  // A space and an apostrophe, so the suggested commands must quote the path.
  const older = join(root, "older bin's");
  const target = join(root, "target");
  const temp = join(root, "temp");
  for (const dir of [tools, older, target, temp]) mkdirSync(dir);
  writeFileSync(join(tools, "curl"), '#!/bin/sh\necho downloaded > "$4"\n');
  chmodSync(join(tools, "curl"), 0o755);
  writeFileSync(join(older, "agentops"), "#!/bin/sh\necho old\n");
  chmodSync(join(older, "agentops"), 0o755);
  const run = (path: string, installDir = target, shell = "sh") => spawnSync(shell, [join(import.meta.dir, "../install.sh")], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, PATH: path, TMPDIR: temp, AGENTOPS_INSTALL_DIR: installDir, AGENTOPS_VERSION: "v0" },
  });
  return { root, tools, older, target, run };
}

test("install.sh stays executable", () => {
  expect(statSync(join(import.meta.dir, "../install.sh")).mode & 0o111).toBe(0o111);
});

test("the suggested removal command works on a path with a space and an apostrophe", () => {
  const { tools, older, target, run } = shadowSetup();
  const { stderr } = run([tools, older, target, "/usr/bin", "/bin"].join(":"));
  const command = stderr.split("\n").find((line) => line.includes("remove the other copy: "))?.split("remove the other copy: ")[1];
  expect(command).toBeDefined();
  expect(existsSync(join(older, "agentops"))).toBe(true);
  expect(spawnSync("sh", ["-c", command as string]).status).toBe(0);
  expect(existsSync(join(older, "agentops"))).toBe(false);
  expect(stderr).toContain(`AGENTOPS_INSTALL_DIR='${older.replace("'", "'\\''")}' sh`);
});

for (const shell of ["sh", "/bin/dash"]) {
  test.skipIf(!existsSync(shell.startsWith("/") ? shell : "/bin/sh"))(`suggested commands keep a literal backslash in the path (${shell})`, () => {
    const { root, tools, target, run } = shadowSetup();
    const older = join(root, "team\\tools");
    mkdirSync(older);
    writeFileSync(join(older, "agentops"), "#!/bin/sh\necho old\n");
    chmodSync(join(older, "agentops"), 0o755);
    const { stderr } = run([tools, older, target, "/usr/bin", "/bin"].join(":"), target, shell);
    expect(stderr).toContain(`on your PATH is ${join(older, "agentops")},`);
    const remove = stderr.split("\n").find((line) => line.includes("remove the other copy: "))?.split("remove the other copy: ")[1];
    const dir = stderr.match(/AGENTOPS_INSTALL_DIR=(.*) sh$/m)?.[1];
    expect(spawnSync(shell, ["-c", `printf %s ${dir}`], { encoding: "utf8" }).stdout).toBe(older);
    expect(spawnSync(shell, ["-c", remove as string]).status).toBe(0);
    expect(existsSync(join(older, "agentops"))).toBe(false);
  });
}

test("no warning when the PATH entry is a symlink to the installed binary", () => {
  const { root, tools, older, target, run } = shadowSetup();
  const links = join(root, "links");
  mkdirSync(links);
  symlinkSync(join(target, "agentops"), join(links, "agentops"));
  expect(run([tools, links, older, target, "/usr/bin", "/bin"].join(":")).stderr).not.toContain("Warning");
});

test.skipIf(!existsSync("/bin/dash"))("warns under dash when a relative PATH entry finds the older copy", () => {
  const { tools, target, run } = shadowSetup();
  const result = run([tools, "older bin's", target, "/usr/bin", "/bin"].join(":"), target, "/bin/dash");
  expect(result.status).toBe(0);
  expect(result.stderr).toContain("Warning: `agentops` on your PATH is /");
  expect(result.stderr).toContain("older bin's/agentops");
});

test("warns, naming both paths, when an older agentops earlier on PATH shadows the install", () => {
  const { tools, older, target, run } = shadowSetup();
  const result = run([tools, older, target, "/usr/bin", "/bin"].join(":"));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed.");
  expect(result.stderr).toContain(`Warning: \`agentops\` on your PATH is ${join(older, "agentops")}, not ${join(target, "agentops")}.`);
  expect(result.stderr).toContain("AGENTOPS_BIN");
});

test("warns when the install directory is not on PATH but another agentops is", () => {
  const { tools, older, target, run } = shadowSetup();
  const result = run([tools, older, "/usr/bin", "/bin"].join(":"));
  expect(result.status).toBe(0);
  expect(result.stderr).toContain(`on your PATH is ${join(older, "agentops")}, not ${join(target, "agentops")}`);
});

test("no warning when the installed copy is the one PATH resolves, even spelled with a trailing slash", () => {
  const { tools, older, target, run } = shadowSetup();
  expect(run([tools, target, older, "/usr/bin", "/bin"].join(":")).stderr).not.toContain("Warning");
  expect(run([tools, target, older, "/usr/bin", "/bin"].join(":"), target + "/").stderr).not.toContain("Warning");
});

test("no warning when agentops is not on PATH at all", () => {
  const { tools, run } = shadowSetup();
  const result = run([tools, "/usr/bin", "/bin"].join(":"));
  expect(result.status).toBe(0);
  expect(result.stderr).not.toContain("Warning");
});
