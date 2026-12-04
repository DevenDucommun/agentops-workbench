// Compile standalone, zero-dependency `agentops` binaries for each supported
// platform via `bun build --compile`. Output lands in dist/. The release
// workflow uploads these as GitHub release assets; install.sh downloads them.
import { mkdirSync, rmSync } from "node:fs";
import { COMPILE_FLAGS } from "./compile-flags";

// The pinned compiler's default x64 target requires newer CPU instructions.
// A single baseline artifact also runs on older and translated x64 CPUs.
const targets = [
  { asset: "agentops-darwin-arm64", target: "bun-darwin-arm64" },
  { asset: "agentops-darwin-x64", target: "bun-darwin-x64-baseline" },
  { asset: "agentops-linux-x64", target: "bun-linux-x64-baseline" },
  { asset: "agentops-linux-arm64", target: "bun-linux-arm64" }
];

const [assetName, ...extra] = process.argv.slice(2);
const selected = assetName ? targets.filter(({ asset }) => asset === assetName) : targets;
if (extra.length || !selected.length) {
  console.error(`Expected one of: ${targets.map(({ asset }) => asset).join(", ")}`);
  process.exit(1);
}
if (!assetName) rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

for (const { asset, target } of selected) {
  const outfile = `dist/${asset}`;
  const proc = Bun.spawnSync([
    "bun",
    "build",
    "--compile",
    ...COMPILE_FLAGS,
    `--target=${target}`,
    "./src/main.ts",
    "--outfile",
    outfile
  ]);
  if (proc.exitCode !== 0) {
    process.stderr.write(proc.stderr.toString());
    process.stderr.write(`\nFailed to build ${asset} (${target}).\n`);
    process.exit(1);
  }
  console.log(`built ${outfile}`);
}

console.log(`\nDone. ${selected.length} binaries in dist/.`);
