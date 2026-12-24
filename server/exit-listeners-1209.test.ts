// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean log 12-09: "MaxListenersExceededWarning: 11 exit listeners added to [process]". A booted server that runs the
// claude/murage-exec/grok/overlay/atomic turn paths again and again (their temp folders swept in between) keeps one Murage exit
// listener: process-exit.ts, plus server-child-crash.mjs's injected note, and Node never warns.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";

const CHILD = fileURLToPath(new URL("./testing/exit-listeners-1209-child.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "exit-listeners-1209-"));
// os.tmpdir() follows TMPDIR on POSIX and TEMP/TMP on Windows, so a fixture temp folder sets all three
const TEMP_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;
const tempEnv = (folder: string) => Object.fromEntries(TEMP_KEYS.map(key => [key, folder]));
const stubTemp = (folder: string) => {
  for (const key of TEMP_KEYS) vi.stubEnv(key, folder);
  expect(tmpdir(), "the fixture temp folder is this process's os.tmpdir()").toBe(folder);
};
// a test's own folders live in dir and go here, after every onTestFinished: the turn fixture (bindFixtureAdapter) keeps its
// messages.db open under os.tmpdir() until its own onTestFinished close, and Windows refuses to unlink an open file (EBUSY)
const openFixtureDbs = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(name => /(^|[\\/])murage-s4-[^\\/]+[\\/]messages\.db$/.test(name));
afterAll(() => {
  try { expect(openFixtureDbs(dir), "no turn fixture's messages.db is left (still open) where this file removes its folders").toEqual([]); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

it("EL1209-1: a booted server's turn paths, run 12 times with their temp folders swept, keep the exit listeners at 2, raise no MaxListeners warning, and still clean up at exit", () => {
  const result = spawnSync(process.execPath, [CHILD], {
    encoding: "utf8", timeout: 150_000,
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: dir, USERPROFILE: dir, ...tempEnv(dir), MURAGE_DATA_DIR: join(dir, ".murage"), MURAGE_PORT: "0", EXIT_LISTENERS_CHILD: "1" },
  });
  const line = result.stdout.split("\n").find(row => row.startsWith("EXIT-LISTENERS "));
  expect(line, `child exit ${result.status} ${result.signal}\n${result.stderr.slice(-3000)}`).toBeTruthy();
  const report = JSON.parse(line!.slice("EXIT-LISTENERS ".length)) as { exitListeners: number; warnings: string[]; kept: string[] };
  expect(report.exitListeners).toBeLessThanOrEqual(2);
  expect(report.warnings.filter(warning => warning.startsWith("MaxListenersExceededWarning"))).toEqual([]);
  // the one listener still runs every cleanup: the last round's claude isolation, murage-exec and grok stub folders are gone after exit
  expect(report.kept).toHaveLength(3);
  expect(report.kept.filter(folder => existsSync(folder))).toEqual([]);
}, 180_000);

it("EL1209-3: real grok turns through the grok driver (spawnArgs, grok.ts plugin shadows), their stub folder swept between turns, add no process exit listener, and the shared exit cleanup removes the last stub folder (ASTRA fbc1bd1eb8 :19735)", async () => {
  const grokDir = mkdtempSync(join(dir, "grok-"));
  const ROUNDS = 4;
  const stubs = () => readdirSync(grokDir).filter(name => name.startsWith("murage-grok-isolation-")).map(name => join(grokDir, name));
  try {
    stubTemp(grokDir);
    for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key)) vi.stubEnv(key, "");
    const { claudeIsolation } = await import("./drivers/claude.ts");
    const { GrokAgentDriver } = await import("./drivers/acp/grok.ts");
    const { recordAdmittedEvents } = await import("./testing/admitted-events.ts");
    const { bindFixtureAdapter } = await import("./testing/mcp-admission-fixture.ts");
    // an earlier turn path (claude isolation) already holds Murage's exit cleanup
    claudeIsolation({ HOME: grokDir }, grokDir, "linux");
    const primed = process.listenerCount("exit");
    let last: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      // a new owner home each round is a new isolation memo key, so the turn looks for its stub folder again after the sweep
      const home = join(grokDir, `home-${round}`);
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".grok"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "shadow-probe@fixture": true } }));
      const instance = await GrokAgentDriver.create({ instanceId: `exit-listeners-grok-${round}`, displayName: "Fixture", enabled: true,
        config: GrokAgentDriver.decodeConfig({ cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)), fullAuto: true }),
        environment: { HOME: home, USERPROFILE: home, GROK_HOME: join(home, ".grok"), FAKE_ACP_MODE: "happy", FAKE_ACP_MODELS: "fixture-model" } });
      try {
        bindFixtureAdapter(instance.adapter);
        const recorder = recordAdmittedEvents(instance.adapter);
        await instance.adapter.sendTurn({ threadId: `exit-listeners-grok-${round}`, text: "hello", cwd: home });
        expect(await recorder.until((e) => e.threadId === `exit-listeners-grok-${round}` && e.type === "turn.completed", 30_000)).toMatchObject({ ok: true });
        recorder.stop();
      } finally { await instance.dispose(); }
      // the turn made its plugin-shadow stub folder (the driver passed --plugin-dir)
      last = stubs();
      expect(last).toHaveLength(1);
      // a temp sweep removes it, except after the last round: the exit cleanup must remove that one
      if (round < ROUNDS - 1) for (const folder of last) rmSync(folder, { recursive: true, force: true });
    }
    expect(process.listenerCount("exit")).toBe(primed);
    const murage = process.listeners("exit").filter(listener => String(listener).includes("cleanups"));
    expect(murage).toHaveLength(1);
    (murage[0] as (code: number) => void)(0);
    expect(last.filter(folder => existsSync(folder))).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
}, 120_000);

it("EL1209-2: a real acp turn (gemini, Murage's own mounts) makes its mcp-listed marker folder without a process exit listener of its own, and the shared exit cleanup removes the folder", async () => {
  const acpDir = mkdtempSync(join(dir, "acp-"));
  try {
    stubTemp(acpDir);
    for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key)) vi.stubEnv(key, "");
    const { claudeIsolation } = await import("./drivers/claude.ts");
    const { GeminiAgentDriver } = await import("./drivers/acp/gemini.ts");
    const { SPAWNED_PROXIES } = await import("./proxy-paths.ts");
    const { recordAdmittedEvents } = await import("./testing/admitted-events.ts");
    const { bindFixtureAdapter } = await import("./testing/mcp-admission-fixture.ts");
    // an earlier turn path (claude isolation) already holds Murage's exit cleanup
    claudeIsolation({ HOME: acpDir }, acpDir, "linux");
    const primed = process.listenerCount("exit");
    const instance = await GeminiAgentDriver.create({ instanceId: "exit-listeners-acp", displayName: "Fixture", enabled: true,
      config: GeminiAgentDriver.decodeConfig({ cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)), fullAuto: true }),
      environment: { HOME: acpDir, USERPROFILE: acpDir, FAKE_ACP_MODE: "happy", FAKE_ACP_MODELS: "fixture-model", FAKE_ACP_MCP_CONNECT: "1" } });
    try {
      bindFixtureAdapter(instance.adapter);
      const recorder = recordAdmittedEvents(instance.adapter);
      await instance.adapter.sendTurn({ threadId: "exit-listeners-acp", text: "hello", cwd: acpDir, integrations: {
        agents: { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { MURAGE_COMMS_TOKEN: "fixture-only" } },
        memory: { command: process.execPath, args: [SPAWNED_PROXIES.memory], env: { MURAGE_MEMORY_TOKEN: "fixture-only" } },
      } });
      expect(await recorder.until((e) => e.threadId === "exit-listeners-acp" && e.type === "turn.completed", 30_000)).toMatchObject({ ok: true });
      recorder.stop();
    } finally { await instance.dispose(); }
    const markers = readdirSync(acpDir).filter(name => name.startsWith("murage-mcp-listed-")).map(name => join(acpDir, name));
    expect(markers).toHaveLength(1);
    expect(process.listenerCount("exit")).toBe(primed);
    // Murage's one exit listener (process-exit.ts, loaded by the test setup), not vitest's own, removes the marker folder
    const murage = process.listeners("exit").filter(listener => String(listener).includes("cleanups"));
    expect(murage).toHaveLength(1);
    (murage[0] as (code: number) => void)(0);
    expect(markers.filter(folder => existsSync(folder))).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
}, 60_000);
