// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-memperf (M300 r6 E, DESIGN-M300-FIRSTOPEN-WAL-1026 E1). The booted wiring of the early arm: the real server (index.ts) on a
// fixture home whose messages.db owes a revocation index build and one runner job. The I and J terms are set by armStartupWork only (the
// listen callback, index.ts before runAfterListen); each prints one counts-only end line when its writer finishes. Base 62fb6e889a has no
// arm: neither line is ever printed. The arm's admission behaviour itself is m300-earlyarm-1026.test.ts (W11 E rows).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createRevocationJob, type RevocationJob } from "./memory/memory-revocation.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let child: ChildProcess | undefined, home: string | undefined;
const idleLoad = "data:text/javascript," + encodeURIComponent(`
  import { systemLoad } from ${JSON.stringify(new URL("./system-load.ts", import.meta.url).href)};
  systemLoad.overloaded = () => false;
`);
afterEach(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
  child = home = undefined;
});

async function boot(port: number, log: { text: string }): Promise<void> {
  child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", idleLoad, join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home!, USERPROFILE: home!,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "" },
  });
  child.stdout!.on("data", chunk => { log.text += chunk; });
  child.stderr!.on("data", chunk => { log.text += chunk; });
  for (const end = Date.now() + 30_000; ;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error(`server never came up:\n${log.text.slice(-4000)}`);
    await sleep(150);
  }
}

describe.skipIf(process.platform === "win32")("M300 E booted", () => {
  it("E-boot the real listen callback arms the start: a file owing an index build and one runner job ends both terms with their counts-only lines", async () => {
    home = mkdtempSync(join(tmpdir(), "murage-earlyarm-boot-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
    const port = await freePortBlock([0, 1]);
    // the first start makes the file; it is stopped, then the fixture owes the work an older build would have left
    await boot(port, { text: "" });
    await waitForExit(child!, { signal: "SIGTERM" }); child = undefined;
    const db = new DatabaseSync(join(home, ".murage", "messages.db"));
    try {
      expect(db.prepare("UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,finished_at=NULL WHERE id=1").run().changes).toBe(1);
      createRevocationJob(db, { v: 2, id: "fixture-boot-job", phases: [], c: null } as unknown as RevocationJob);
    } finally { db.close(); }
    const log = { text: "" };
    await boot(port, log);
    const ended = (term: string) => new RegExp(`\\[memory\\] start work: term ${term} ended \\(done`).test(log.text);
    for (const end = Date.now() + 60_000; Date.now() < end && !(ended("I") && ended("J"));) await sleep(200);
    expect({ I: ended("I"), J: ended("J") }, `E-boot both terms armed at listen ended done:\n${log.text.split("\n").filter(line => line.includes("[memory]")).join("\n").slice(-4000)}`)
      .toEqual({ I: true, J: true });
  }, 150_000);
});
