import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { removeTempDirSync } from "./cleanup.ts";

const require = createRequire(import.meta.url);
// build:server emits tsconfig.server.build.json into dist-server, and electron-builder.yml copies dist-server to the
// packaged server/ unfiltered. A file under any testing/ directory (harnesses, kill children, site drivers, fixtures)
// is test placement only and must never reach that tree.
const testingDir = /(?:^|[\\/])(?:testing|testdata)[\\/]/;
// Test-only roots outside a testing directory (each imports server/testing; only tests and testing/ import them).
const testOnlyRoots = [
  "server/cloud-home/engine-launch-fixture.js",
  "server/drivers/acp/grok-win-rollback-1025.on-1025.js",
  "server/drivers/acp/stop-fence-harness.js",
  "server/email/restore-data-ops-j4c-child.js",
  "server/engine-structure-check.js",
];

test("L8 the compiled server carries no file from any testing directory", () => {
  const out = mkdtempSync(join(tmpdir(), "server-emit-"));
  try {
    const compiler = require.resolve("typescript/bin/tsc");
    const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.server.build.json", "--outDir", out, "--noCheck"], {
      encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const emitted = readdirSync(out, { recursive: true, encoding: "utf8" });
    expect(emitted.some(path => /(?:^|[\\/])server[\\/]index\.js$/.test(path))).toBe(true);
    expect(emitted.some(path => /(?:^|[\\/])server[\\/]memory[\\/]worker\.js$/.test(path))).toBe(true);
    expect.soft(emitted.filter(path => testingDir.test(path)).sort()).toEqual([]);
    expect.soft(emitted.filter(path => testOnlyRoots.includes(path.replaceAll("\\", "/"))).sort()).toEqual([]);
  } finally {
    removeTempDirSync(out);
  }
}, 600_000);
