// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H110b (DESIGN-H110B-1217.md), the 1.0.26 part, through the real server (node server/index.ts) started the headless way:
// no parent port, the keys in its start environment as docker -e or a unit file puts them. Made-up fixture values only.
//   HK1 a command of the same user (what a bot's shell command is) cannot read the server's environment or memory, and the
//       server is still configured from the key it was started with (the engines get their keys from that config). GUARD:
//       green on the base too, where the boot's protectPasswordProcess (index.ts) already made the server non-dumpable.
//   HK1b where that protection does not take (a heap-snapshot flag keeps it off), the boot says the environment is readable.
//   HK2 the boot says once that keys saved in the data folder stay readable by bot commands (1.0.27: a separate user).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { startDesktopShell, type DesktopShell } from "./testing/desktop-shell.ts";

const fx = (id: string) => `fixture-${id}`;
const homes: string[] = [];
const shells: DesktopShell[] = [];
afterEach(async () => {
  for (const shell of shells.splice(0)) await shell.stop();
  for (const home of homes.splice(0)) await removeTempDir(home, { strict: true });
});

async function bootHeadless(env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "headless-keys-"));
  homes.push(home);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const shell = await startDesktopShell({ home, env: { MURAGE_DATA_DIR: dataDir, ...env }, bootDeadlineMs: 90_000 });
  shells.push(shell);
  return shell;
}

/** A separate command of this same OS user reads one /proc file of the server: what it got, never the bytes themselves. */
function commandReads(file: string, value: string): string {
  const probe = `const fs=require("fs");try{const t=fs.readFileSync(process.argv[1],"latin1");process.stdout.write(t.includes(process.argv[2])?"key":"no-key")}catch(e){process.stdout.write("refused")}`;
  return spawnSync(process.execPath, ["-e", probe, file, value], { encoding: "utf8" }).stdout;
}

/** The same command reading the server's memory where the key would sit: open + read of /proc/<pid>/mem. */
function commandOpensMemory(pid: number): string {
  const probe = `const fs=require("fs");try{fs.closeSync(fs.openSync(process.argv[1],"r"));process.stdout.write("opened")}catch(e){process.stdout.write("refused")}`;
  return spawnSync(process.execPath, ["-e", probe, `/proc/${pid}/mem`], { encoding: "utf8" }).stdout;
}

describe.skipIf(process.platform !== "linux")("H110b headless keys", () => {
  test("HK1 a same-user command cannot read the server's environment or memory, and the server still uses its key", async () => {
    const key = fx("xai-h110b-0001");
    const shell = await bootHeadless({ XAI_API_KEY: key });
    const pid = shell.pid()!;
    expect({ environ: commandReads(`/proc/${pid}/environ`, key), mem: commandOpensMemory(pid) }).toEqual({ environ: "refused", mem: "refused" });
    const config = (await shell.desktop("GET", "/api/config")).body;
    expect(config.xai?.configured).toBe(true);
  }, 180_000);

  test("HK1b a boot whose process protection is off says the environment is readable by bot commands", async () => {
    const shell = await bootHeadless({ XAI_API_KEY: fx("xai-h110b-0002"), NODE_OPTIONS: "--heapsnapshot-signal=SIGUSR2" });
    expect(shell.stderr()).toContain("[keys] Commands your bots run can read the keys in this server's environment.");
  }, 180_000);

  test("HK2 the headless boot says saved keys in the data folder stay readable by bot commands", async () => {
    const shell = await bootHeadless({});
    expect(shell.stderr()).toContain("[keys] Commands your bots run can read keys saved in this data folder (config.json).");
  }, 180_000);
});
