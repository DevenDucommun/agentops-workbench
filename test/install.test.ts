import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
