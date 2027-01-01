// File tripwire only. The per-engine D3-e/D3-f tests are the guarantee.
// A launcher passed under an unrecognized name can escape this text scan.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";

const scan = (root = resolve(".")) => execFileSync("bash", [resolve("scripts/marks-launch-sites.sh"), root], { windowsHide: true, encoding: "utf8" }).trim().split("\n").filter(Boolean);
it("R16-d recognizes injected launchers, any receiver, imports and wrapper imports", () => {
  const root = mkdtempSync(join(tmpdir(), "marks-inventory-"));
  try {
    mkdirSync(join(root, "server"));
    const sources = ["deps.spawn('x')", "spawner.spawn('x')", "dependencies.spawn('x')", "this.spawn('x')", "deps.execFile('x')", 'import { spawnCli as launch } from "./procs.ts";', 'import cp from "node:child_process";', 'const cp = require("child_process");', 'const cp = import("node:child_process");', 'export { spawn } from "child_process";', 'class Host { private forkFn: Fork; }', 'function host(nodeFork = injected) {}'];
    sources.forEach((source, i) => writeFileSync(join(root, "server", `${i}.ts`), source));
    writeFileSync(join(root, "server", "none.ts"), "const executable = 1; const executableTarget = 2; const executor = 3; const execution = 4; regex.exec('x');");
    writeFileSync(join(root, "server", "ignored.test.ts"), sources[0]!);
    writeFileSync(join(root, "server", "ignored.d.ts"), sources[0]!);
    expect(scan(root)).toEqual(sources.map((_, i) => `server/${i}.ts`).sort());
  } finally { removeTempDirSync(root); }
});
it("R16-d committed D5 file list matches fresh generation", () => {
  const generated = execFileSync("bash", [resolve("scripts/marks-gen-d5-files.sh"), resolve(".")], { windowsHide: true, encoding: "utf8" });
  // MAIN RULING INT-CONFLICT-DEFAULT 41c3557cf2 2ab73f35bd: retain the exact closed reader inventory after integrated fixtures add direct verdict readers; scanner semantics are unchanged.
  expect(readFileSync(resolve("server/testing/pinned/d5-files.txt"), "utf8")).toBe(generated);
});
