// P15 FLIP (MAIN-RULING :35008, option (a)): with no MURAGE_ACP_POOL and no `features.warmAcpReuse` written, a plain Fuigo bot
// on Mac or Linux keeps its engine warm between owner turns (1 process for 2 turns on a booted server; base spawned 2).
// Every other ACP engine and Windows stay per turn (cold), and an explicit `warmAcpReuse: false` still turns Fuigo cold.
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { acpPoolingEnabled } from "./drivers/acp/core.ts";
import { setWarmAcpReuseSource, warmAcpReuseOn } from "./drivers/warm-acp-reuse-flag.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const CUSTOM_HOST = new URL("./drivers/acp/custom.ts", import.meta.url).href;
const instrumentation = `
process.env.NODE_ENV = 'test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
delete process.env.MURAGE_ACP_POOL;
const { customAcpSupport } = await import(${JSON.stringify(CUSTOM_HOST)}); customAcpSupport.fluxReach = () => "elsewhere";
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.features) { delete cfg.features.warmAcpReuse; delete cfg.features.warmS2r; }
const engine = (log) => ({ FAKE_ACP_SPAWN_LOG: path.join(dataDir, log), FAKE_ACP_RPC_FULL_LOG: path.join(dataDir, log + '.rpc'),
  FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1' });
cfg.instances.fuigoshape = { driver: 'fuigoAgent', displayName: 'Fuigo shape', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: engine('fuigo.spawns') };
cfg.instances.othershape = { driver: 'customAcp', displayName: 'Other shape', config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: false }, environment: engine('other.spawns') };
fs.writeFileSync(file, JSON.stringify(cfg));
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const lines = (name: string) => { const file = join(fixture.info.dataDir, name); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
const prompts = (log: string) => lines(`${log}.rpc`).map(line => JSON.parse(line)).filter(row => row.method === "session/prompt").length;

/** Two plain owner messages to a new bot on `instanceId`; returns the processes its engine started for them. */
async function twoPlainTurns(instanceId: string, log: string): Promise<number> {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === instanceId);
  expect(instance, instanceId).toBeTruthy();
  const created = await api("POST", "/api/bots", { name: `Plain ${instanceId}`, modelSelection: { instanceId, model: instance.models?.options?.[0]?.id || instance.models?.default || "fixture-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  rmSync(join(fixture.info.dataDir, log), { force: true });
  const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
  for (const [i, text] of ["first plain owner turn", "second plain owner turn"].entries()) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => prompts(log), { timeout: 40_000 }).toBe(i + 1);
    await expect.poll(busy, { timeout: 40_000 }).toBe(false);
  }
  return lines(log).length;
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("P15 warm Fuigo by default on a booted server (no env, no setting)", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    const env = { ...process.env };
    delete env.MURAGE_ACP_POOL;
    fixture = await launchVerificationServer(env, undefined, { instrumentationSource: instrumentation });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("P15-W1 a plain Fuigo bot's second owner turn reuses the first engine (1 process for 2 turns)", async () => {
    expect(await twoPlainTurns("fuigoshape", "fuigo.spawns")).toBe(1);
  }, 120_000);

  it("P15-N1 another ACP engine on the same server stays per turn (2 processes for 2 turns)", async () => {
    expect(await twoPlainTurns("othershape", "other.spawns")).toBe(2);
  }, 120_000);
});

describe("P15 the default predicate (acpPoolingEnabled and warmAcpReuseOn, read live by the ACP driver)", () => {
  const original = process.platform;
  const onPlatform = <T>(platform: NodeJS.Platform, read: () => T): T => {
    Object.defineProperty(process, "platform", { value: platform });
    try { return read(); } finally { Object.defineProperty(process, "platform", { value: original }); }
  };
  afterAll(() => setWarmAcpReuseSource(() => undefined));

  it("P15-N2 Windows stays cold for Fuigo with nothing set; Mac and Linux are warm", () => {
    setWarmAcpReuseSource(() => ({}));
    expect(acpPoolingEnabled({}, "win32", "fuigoAgent")).toBe(false);
    expect(onPlatform("win32", () => warmAcpReuseOn("fuigoAgent"))).toBe(false);
    for (const platform of ["darwin", "linux"] as const) {
      expect(acpPoolingEnabled({}, platform, "fuigoAgent")).toBe(true);
      expect(onPlatform(platform, () => warmAcpReuseOn("fuigoAgent"))).toBe(true);
    }
  });

  it("P15-N3 every other ACP engine stays cold with nothing set, on every OS", () => {
    setWarmAcpReuseSource(() => ({}));
    for (const kind of ["grokAgent", "customAcp", "opencodeGo", "geminiAgent", undefined]) {
      for (const platform of ["win32", "darwin", "linux"] as const) {
        expect(acpPoolingEnabled({}, platform, kind), `${kind} ${platform}`).toBe(false);
        expect(onPlatform(platform, () => warmAcpReuseOn(kind)), `${kind} ${platform}`).toBe(false);
      }
    }
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    for (const kind of ["grokAgent", "customAcp"]) expect(onPlatform("linux", () => warmAcpReuseOn(kind)), `${kind} written true`).toBe(false);
  });

  it("P15-N4 an explicit warmAcpReuse false keeps Fuigo cold; an explicit true and MURAGE_ACP_POOL=1 behave as before", () => {
    setWarmAcpReuseSource(() => ({ warmAcpReuse: false }));
    expect(acpPoolingEnabled({}, "linux", "fuigoAgent")).toBe(false);
    expect(onPlatform("linux", () => warmAcpReuseOn("fuigoAgent"))).toBe(false);
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    expect(onPlatform("win32", () => warmAcpReuseOn("fuigoAgent"))).toBe(true);
    expect(acpPoolingEnabled({}, "win32", "fuigoAgent")).toBe(false);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "linux", "customAcp")).toBe(true);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "win32", "fuigoAgent")).toBe(false);
  });
});
