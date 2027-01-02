import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// r233: Fuigo 1.0.53 lets sessions in one Fuigo home list and message each other (FUIGO_PEER_MESSAGING) and show each
// other on a dashboard (FUIGO_DASHBOARD_REGISTRY). Bots on a desktop share the owner's home, so every Fuigo Murage starts
// carries both at "0", once, whatever the engine's settings, this process or the owner's shell say, in any casing.
// Each row reads the environment the started process really got. The reflection run is in headless-text-only.test.ts.
// Every value here is fake.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderDriver, SendTurnInput } from "../../contracts.ts";
import { probeNativeFuigo } from "../../fuigo-native-update.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import type { AcpConfig } from "./core.ts";
import { FuigoAgentDriver, scrubFuigoHandedEnv, withholdFuigoProviderEnv } from "./fuigo.ts";

const ownerShell = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock("../../env-path.ts", async (original) => {
  const real = await original<typeof import("../../env-path.ts")>();
  return {
    ...real,
    captureOwnerEnv: vi.fn(async () => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") env[name] = value;
      return { env: { ...env, ...ownerShell.value, PATH: real.augmentedPath() }, capture: "session" as const };
    }),
  };
});
// The update check runs its candidate in an OS sandbox this test cannot have; only that wrapper is replaced.
vi.mock("../../fuigo-probe-isolation.ts", () => ({
  createFuigoIsolation: async (command: string) => ({ command, prefix: [], cleanup: async () => {} }),
}));

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const FLUX = "sk-flux-fixture-only";
const ON = { FUIGO_PEER_MESSAGING: "1", FUIGO_DASHBOARD_REGISTRY: "1" };
const MIXED = { Fuigo_Peer_Messaging: "1", fuigo_dashboard_registry: "1" };
const OFF = [["FUIGO_DASHBOARD_REGISTRY", "0"], ["FUIGO_PEER_MESSAGING", "0"]];
const sharing = (env: Record<string, string | undefined>) =>
  Object.entries(env).filter(([name]) => /^FUIGO_(PEER_MESSAGING|DASHBOARD_REGISTRY)$/i.test(name)).sort(([a], [b]) => (a < b ? -1 : 1));
const homes: string[] = [];
const fresh = () => { const home = mkdtempSync(join(tmpdir(), "murage-fuigo-peers-")); homes.push(home); return home; };

beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => {
  ownerShell.value = {};
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) removeTempDirSync(home);
});

const route = { connectionId: "fixture", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "synthetic-unused-key", model: "fixture", revision: "1" } as const;

async function open(home: string, environment: Record<string, string>, fullAuto = false, engine = cli) {
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  return driver.create({ instanceId: "fuigo-peers", displayName: "Fuigo", enabled: true, config: driver.decodeConfig({ cli: engine, fullAuto }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: join(home, "spawn.json"), FAKE_ACP_MCP_READY: "1",
      FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: FLUX, ...environment } });
}
const spawned = (home: string) => sharing((JSON.parse(readFileSync(join(home, "spawn.json"), "utf8")) as { env: Record<string, string> }).env);

async function turn(options: { environment?: Record<string, string>; fullAuto?: boolean; login?: true; input?: Partial<SendTurnInput> } = {}) {
  const home = fresh();
  if (options.login) { mkdirSync(join(home, ".fuigo")); writeFileSync(join(home, ".fuigo", "auth.json"), "{}"); }
  const instance = await open(home, options.environment ?? {}, options.fullAuto);
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "fpeers", text: "hello", cwd: home, ...options.input });
    await recorder.until((event) => event.threadId === "fpeers" && event.type === "turn.completed", 15000);
    return spawned(home);
  } finally { recorder.stop(); await instance.dispose(); }
}

describe("a bot turn never shares its session", () => {
  it("nothing set anywhere: both are off", async () => {
    expect(await turn()).toEqual(OFF);
  }, 30000);

  it.each([["upper case", ON], ["mixed case", MIXED]])("an inherited 1 loses, %s: from the engine's settings, this process and the owner's shell", async (_label, values) => {
    expect(await turn({ environment: values })).toEqual(OFF);
    ownerShell.value = values;
    expect(await turn()).toEqual(OFF);
    ownerShell.value = {};
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    expect(await turn()).toEqual(OFF);
  }, 60000);

  it.each<[string, Parameters<typeof turn>[0]]>([
    ["Ask", { input: { routeAsks: true, askLevel: true } }],
    ["Auto", { fullAuto: true, input: { stopLine: true } }],
    ["Full access", { fullAuto: true }],
    ["No limits", { input: { noLimits: true } }],
    ["a routine or team turn in the background", { input: { background: true } }],
    ["a model connection", { environment: { FAKE_ACP_SESSION_MODELS: "murage_selected" }, input: { providerRoute: route } }],
    ["a Fuigo sign-in, no key", { login: true, environment: { FUIGO_API_KEY: "" } }],
  ])("%s", async (_label, options) => {
    ownerShell.value = ON;
    expect(await turn({ ...options, environment: { ...ON, ...options!.environment } })).toEqual(OFF);
  }, 30000);

  it("a process warmed up before the next message", async () => {
    vi.stubEnv("MURAGE_ACP_POOL", "1");
    ownerShell.value = ON;
    const home = fresh(), pidFile = join(home, "pid"), instance = await open(home, { ...ON, FAKE_ACP_PID_FILE: pidFile }), recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "fpeers", text: "hello", cwd: home, warmIdentity: { botId: "bot-peers", audience: "owner", decidedOwner: true } });
      await recorder.until((event) => event.type === "turn.completed", 15000);
      // the first turn's own process ends, so the warm-up has to start one
      try { process.kill(Number(readFileSync(pidFile, "utf8"))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      writeFileSync(join(home, "spawn.json"), "");
      await vi.waitFor(async () => {
        await instance.adapter.prewarm!("fpeers");
        expect(readFileSync(join(home, "spawn.json"), "utf8"), "the warm-up started a process").not.toBe("");
      }, { timeout: 10000, interval: 100 });
      expect(spawned(home)).toEqual(OFF);
    } finally { recorder.stop(); await instance.dispose(); }
  }, 30000);
});

describe("Windows reads names in any casing", () => {
  it.each(["win32", "linux", "darwin"] as const)("%s: one upper-case 0 is left in the child's env and in the owner's map", (platform) => {
    const env: Record<string, string | undefined> = { ...ON, ...MIXED };
    withholdFuigoProviderEnv(env, platform);
    expect(sharing(env)).toEqual(OFF);
    const map: Record<string, string | undefined> = { ...ON, ...MIXED };
    scrubFuigoHandedEnv(map, env, platform);
    expect(sharing(map)).toEqual(OFF);
  });
});

/** A Fuigo that writes the environment of each start to `<out>.<n>`, then answers as the fake engine does. */
function recordingCli(home: string, body: string): { path: string; starts: () => [string, string][][] } {
  vi.stubEnv("USER", "Ü fixture");
  vi.stubEnv("LOGNAME", "session");
  const path = join(home, "fuigo-recording"), out = join(home, "start");
  writeFileSync(path, `#!/bin/sh\nn=0; while test -e "${out}.$n"; do n=$((n+1)); done\nexport -p > "${out}.$n"\n${body}\n`);
  chmodSync(path, 0o700);
  return { path, starts: () => {
    const all: [string, string][][] = [];
    for (let n = 0; existsSync(`${out}.${n}`); n++) {
      const env = Object.fromEntries([...readFileSync(`${out}.${n}`, "utf8").matchAll(/^export ([A-Za-z_][A-Za-z0-9_]*)=['"]?([^'"\n]*)/gm)].map((m) => [m[1], m[2]]));
      expect([env.USER, env.LOGNAME]).toEqual(["Ü fixture", "session"]);
      all.push(sharing(env) as [string, string][]);
    }
    return all;
  } };
}

describe.skipIf(process.platform === "win32")("starts with no turn (posix shell stub)", () => {
  it("the model list and the version check", async () => {
    vi.stubEnv("FUIGO_PEER_MESSAGING", "1");
    const home = fresh();
    const stub = recordingCli(home, `exec "${process.execPath}" --experimental-strip-types --no-warnings "${cli}" "$@"`);
    // a key of its own: an earlier empty model list backs the next `fuigo models` off per key (flux-key-health.ts)
    const instance = await open(home, { ...ON, USER: "other", LOGNAME: "other", FUIGO_API_KEY: "sk-flux-fixture-models-only" }, false, stub.path);
    try {
      expect((await instance.snapshot()).state).toBe("available");
      const starts = stub.starts();
      expect(starts.length).toBeGreaterThanOrEqual(2); // `fuigo models` on create, `fuigo --version` on snapshot
      for (const start of starts) expect(start).toEqual(OFF);
    } finally { await instance.dispose(); }
  }, 30000);

  it.skipIf(!["linux-x64", "darwin-arm64", "darwin-x64"].includes(`${process.platform}-${process.arch}`))("the check of a downloaded Fuigo before it is used", async () => {
    const home = fresh();
    const stub = recordingCli(home, `if test "$1" = "--version"; then echo 'fuigo 1.0.53 (ba7ad5430c61)'; exit 0; fi
while IFS= read -r line; do
case "$line" in
*initialize*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[{"id":"fuigo.api_key"}]}}\\n';;
*authenticate*) printf '{"jsonrpc":"2.0","id":2,"result":{}}\\n';;
*session/new*) printf '{"jsonrpc":"2.0","id":3,"result":{"sessionId":"isolated"}}\\n';;
esac
done`);
    await expect(probeNativeFuigo(stub.path, "1.0.53", home)).resolves.toMatchObject({ version: "1.0.53" });
    expect(stub.starts()).toEqual([OFF, OFF]);
  }, 30000);
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
