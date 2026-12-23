// P15 FLIP (MAIN-RULING :35008, option (a)): with no MURAGE_ACP_POOL and no `features.warmAcpReuse` written, a plain Fuigo bot
// on Mac or Linux keeps its engine warm between owner turns (1 process for 2 turns on a booted server; base spawned 2).
// Every other ACP engine stays per turn, and an explicit `warmAcpReuse: false` still turns Fuigo cold.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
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
    // The pool closes an idle engine under 1.5 GB of free memory (drivers/warm-pool.ts), by design; a 7 GB CI Mac gets there. These
    // rows are about the default of the reuse switch, not the machine's memory, so the two memory limits are pinned.
    env.MURAGE_WARM_POOL_MIN_FREE_MB = "0"; env.MURAGE_WARM_POOL_BUDGET_MB = "65536";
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

// ASTRA :41023 HIGH 1 as a stated limit (MAIN-RULING :41314 (2)(3)(b)): on Windows the same booted-server row, on the real Fuigo
// (Murage launches only the checked fuigo.exe there, so the fake engine above cannot stand in). An ordinary owner send carries the
// agents tools (index.ts mount.agents), so it is a mounted turn, and in 1.0.26 a Windows mounted turn starts cold (row P15s): the
// Windows guard's own refusal line names it (the dispatch line itself names mounted-single-use for any refused mounted turn).
// Opt-in like fuigo-warm-real-1026.test.ts: FUIGO_REAL_ENGINE_BINARY; FUIGO_REAL_ENGINE_REQUIRED=1 turns a missing binary into a failure.
const REAL = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
describe.runIf((process.platform === "win32" || process.platform === "linux") && (Boolean(REAL) || process.env.FUIGO_REAL_ENGINE_REQUIRED === "1"))("P15w warm Fuigo by default on a booted Windows server (no env, no setting)", () => {
  const model = createServer(async (req, res) => {
    if (req.method === "GET") { res.writeHead(404).end(); return; }
    for await (const _ of req) { /* drain */ }
    const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model", object: "chat.completion.chunk" };
    res.setHeader("content-type", "text/event-stream");
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "WARM_FIXTURE_OK" }, null], [{}, "stop"]]) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  beforeAll(async () => {
    expect(REAL, "FUIGO_REAL_ENGINE_BINARY (the real Fuigo) is required").toBeTruthy();
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const port = (model.address() as { port: number }).port;
    const toml = ['[model."fixture-model"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
      'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""].join("\n");
    const env = { ...process.env };
    delete env.MURAGE_ACP_POOL;
    delete env.MURAGE_WARM_POOL_BUDGET_MB;
    fixture = await launchVerificationServer(env, undefined, { instrumentationSource: `
      process.env.NODE_ENV = 'test'; delete process.env.MURAGE_ACP_POOL;
      const fs = await import('node:fs'); const path = await import('node:path');
      const home = path.join(process.env.MURAGE_DATA_DIR, 'engine-home');
      fs.mkdirSync(path.join(home, '.fuigo'), { recursive: true });
      fs.writeFileSync(path.join(home, '.fuigo', 'config.toml'), ${JSON.stringify(toml)});
      const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg.features) { delete cfg.features.warmAcpReuse; delete cfg.features.warmS2r; }
      cfg.instances.fuigoReal = { driver: 'fuigoAgent', displayName: 'Fuigo', config: { cli: ${JSON.stringify(REAL)} },
        environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: path.join(home, '.fuigo'), FUIGO_API_KEY: 'sk-flux-' + 'fixture-only', FIXTURE_MODEL_KEY: 'fixture-only' } };
      fs.writeFileSync(file, JSON.stringify(cfg));
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); model.closeAllConnections(); model.close(); });

  // DESIGN-WINWARM-1221 W1 (base e51af0ad15: 'pool-refused reason=windows-mounted' on every send, each on its own engine): the 2nd and
  // 3rd ordinary owner sends reuse the engine the 1st started, through the real app.
  it.runIf(process.platform === "win32")("P15w-W1 an ordinary Fuigo bot's owner sends on Windows reuse the first send's engine", async () => {
    const created = await api("POST", "/api/bots", { name: "Plain Windows", modelSelection: { instanceId: "fuigoReal", model: "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
    const log = () => readFileSync(fixture.info.logPath, "utf8").split("\n");
    const dispatch = (lines: string[]) => lines.filter(line => line.includes(`acp dispatch thread=${bot.threadId} `));
    const sends: string[][] = [];
    for (const text of ["first ordinary owner send", "second ordinary owner send", "third ordinary owner send"]) {
      const from = log().length, before = dispatch(log()).length;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
      await expect.poll(() => dispatch(log()).length, { timeout: 120_000 }).toBe(before + 1);
      await expect.poll(busy, { timeout: 120_000 }).toBe(false);
      sends.push(log().slice(from - 1));
    }
    expect(sends.map(lines => lines.some(line => line.includes("acp pool-refused reason=windows-mounted"))), "no ordinary send is refused for windows-mounted").toEqual([false, false, false]);
    const lines = sends.map(lines => dispatch(lines).join("\n"));
    expect(lines.map(line => line.includes("process=reused")), lines.join("\n")).toEqual([false, true, true]);
    const shown = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
    expect(JSON.stringify(shown).split("WARM_FIXTURE_OK").length - 1, "every send answered").toBeGreaterThanOrEqual(3);
  }, 600_000);

  // MAIN-RULING :43465 Linux app canary: ordinary owner chats on the real Fuigo in a disposable workspace the owner trusted through
  // the standard folder-trust route first, so no send is ended by folder-trust-undecided (core.ts markFolderTrustUnfit).
  // Chat A is the folder's first use: after its first turn the engine has written the owner's trust into its own trust file, so the
  // trust pool identity gains upstreamTrusted and send 2 starts once more (contract_changed, a launch input: core.ts upstreamTrusted).
  // Chat B, the next chat in that trusted folder, is the steady state: sends 2 through 5 reuse the engine send 1 started.
  // Base e51af0ad15: chat B's sends go cold after post-turn activity; 19ab0e4c16: the new chat's own title frame right after its
  // first turn marks that engine unfit (frame-stale-prompt), so chat B's send 2 is cold.
  it.runIf(process.platform === "linux")("P15w-W1L Linux app canary: a chat in a trusted folder reuses turns 2 through 5", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "winwarm-canary-")));
    const chat = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigoReal", model: "fixture-model" } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const bot = created.body.bot;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, cwd: workspace })).status).toBe(200);
      const trust = await api("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId });
      expect(trust.status, JSON.stringify(trust.body)).toBe(200);
      const read = await api("GET", `/api/folder-trust?bot=${bot.id}&thread=${bot.threadId}`);
      expect([read.status, read.body.folder, read.body.record?.decision], JSON.stringify(read.body)).toEqual([200, workspace, "trust"]);
      const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
      const log = () => readFileSync(fixture.info.logPath, "utf8").split("\n");
      const dispatch = (lines: string[]) => lines.filter(line => line.includes(`acp dispatch thread=${bot.threadId} `));
      const sends: string[][] = [];
      for (const text of ["first ordinary owner send", "second ordinary owner send", "third ordinary owner send", "fourth ordinary owner send", "fifth ordinary owner send"]) {
        const from = log().length, before = dispatch(log()).length;
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
        await expect.poll(() => dispatch(log()).length, { timeout: 120_000 }).toBe(before + 1);
        await expect.poll(busy, { timeout: 120_000 }).toBe(false);
        sends.push(log().slice(from - 1));
      }
      const shown = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
      const lines = sends.map(lines => dispatch(lines).join("\n"));
      return { lines, reused: lines.map(line => line.includes("process=reused")), undecided: sends.map(lines => lines.some(line => line.includes("folder-trust-undecided"))),
        answered: JSON.stringify(shown).split("WARM_FIXTURE_OK").length - 1 };
    };
    try {
      const first = await chat("Plain Linux A");
      expect(first.undecided, "the owner's trust answers every send").toEqual([false, false, false, false, false]);
      expect(first.reused.slice(2), first.lines.join("\n")).toEqual([true, true, true]);
      expect(first.answered, "every send answered").toBeGreaterThanOrEqual(5);
      const next = await chat("Plain Linux B");
      expect(next.undecided, "the owner's trust answers every send").toEqual([false, false, false, false, false]);
      expect(next.reused, next.lines.join("\n")).toEqual([false, true, true, true, true]);
      expect(next.answered, "every send answered").toBeGreaterThanOrEqual(5);
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  }, 900_000);
});

describe("P15 the default predicate (acpPoolingEnabled and warmAcpReuseOn, read live by the ACP driver)", () => {
  const original = process.platform;
  const onPlatform = <T>(platform: NodeJS.Platform, read: () => T): T => {
    Object.defineProperty(process, "platform", { value: platform });
    try { return read(); } finally { Object.defineProperty(process, "platform", { value: original }); }
  };
  afterAll(() => setWarmAcpReuseSource(() => undefined));

  it("P15w Windows uses the shipped Fuigo default with nothing set", () => {
    setWarmAcpReuseSource(() => ({}));
    expect(onPlatform("win32", () => warmAcpReuseOn("fuigoAgent"))).toBe(true);
  });

  it("P15w the Windows ACP pool admits Fuigo by default", () => {
    setWarmAcpReuseSource(() => ({}));
    expect(acpPoolingEnabled({}, "win32", "fuigoAgent")).toBe(true);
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
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "win32", "fuigoAgent")).toBe(false);
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    expect(onPlatform("win32", () => warmAcpReuseOn("fuigoAgent"))).toBe(true);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "linux", "customAcp")).toBe(true);
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "win32", "customAcp")).toBe(false);
  });

  it("P15w an explicitly enabled Windows Fuigo can park even with the legacy pool override", () => {
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    expect(acpPoolingEnabled({ MURAGE_ACP_POOL: "1" }, "win32", "fuigoAgent")).toBe(true);
  });
});
