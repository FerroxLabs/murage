import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const cli = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
const reviewer = 'approvals_reviewer = "auto_review"\n';
const counter = `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'tools/call') appendFileSync(process.argv[2], 'called\\n');
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'counter', version: '1' } }
    : { content: [{ type: 'text', text: 'counter called' }] } }));
}`;
let fixture: VerificationServer;
let desktopSecret: string;
const file = (name: string) => join(fixture.info.dataDir, name);
const calls = () => existsSync(file("counter.log")) ? readFileSync(file("counter.log"), "utf8").trim().split("\n").length : 0;
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(fixture.info.url + path, { method, headers: {
    "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSecret, "content-type": "application/json",
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  chmodSync(cli, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: `
    const fs = await import('node:fs');
    const { join } = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR;
    const home = join(data, 'codex-owner');
    fs.mkdirSync(home);
    fs.writeFileSync(join(home, 'auth.json'), '{}');
    fs.writeFileSync(join(home, 'config.toml'), ${JSON.stringify(reviewer)});
    const script = join(data, 'counter.mjs');
    fs.writeFileSync(script, ${JSON.stringify(counter)});
    const configPath = join(data, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.mcpServers = { counter: { command: process.execPath, args: [script, join(data, 'counter.log')] } };
    config.instances.legacy = { driver: 'codex', config: { cli: ${JSON.stringify(cli)}, fullAuto: false }, environment: {
      CODEX_HOME: home, FAKE_CODEX_VERSION: 'codex-cli 0.147.0', FAKE_CODEX_MODE: 'mcp-elicitation',
      FAKE_CODEX_USE_CONFIG_REVIEWER: '1', FAKE_CODEX_NO_WEB_SEARCH: '1', FAKE_CODEX_MCP_DISPATCH: '1',
      FAKE_CODEX_MCP_SERVER: 'counter', FAKE_CODEX_MCP_TOOL: 'increment', FAKE_CODEX_MCP_PARAMS: '{}',
      FAKE_CODEX_DUMP: join(data, 'reviewer.json'), FAKE_CODEX_DUMP_EACH_TURN: '1',
    } };
    // the same engine whose first turn holds before its call until the test opens review-gate
    config.instances.legacylive = { ...config.instances.legacy, environment: { ...config.instances.legacy.environment,
      FAKE_CODEX_REVIEW_GATE: join(data, 'review-gate'), FAKE_CODEX_DUMP: join(data, 'reviewer-live.json') } };
    fs.writeFileSync(configPath, JSON.stringify(config));
  ` });
  desktopSecret = (await api("GET", "/api/desktop-secret")).body.secret;
}, 90_000);
afterAll(async () => { await fixture?.close(); });

it.each(["ask-deny", "ask-allow", "full", "no-limits", "auto"] as const)("legacy Codex %s uses the right reviewer", async (level) => {
  const created = await api("POST", "/api/bots", { name: `Reviewer ${level}`, modelSelection: { instanceId: "legacy", model: "fake-model" } });
  expect(created.status).toBe(201);
  const { id, threadId } = created.body.bot as { id: string; threadId: string };
  const asking = level.startsWith("ask-");
  expect((await api("PATCH", `/api/bots/${id}`, { autoApprove: level === "auto", browser: false, computer: "off", composio: false })).status).toBe(200);
  if (level === "full" || level === "no-limits") {
    expect((await raiseLevel(api, id, level === "full" ? { fullAccess: true, acknowledgeFullAccess: true } : { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  }
  const before = calls();
  expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: "Run the fixture counter." })).status).toBe(202);
  const cards = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=30`)).body.messages as any[])
    .filter(message => message.card?.requestHandle);
  await expect.poll(async () => (await cards()).length > 0 || calls() > before, { timeout: 30_000 }).toBe(true);
  expect({ requests: (await cards()).length, calls: calls() - before }, "approval must precede the fixture tool call at Ask")
    .toEqual(asking ? { requests: 1, calls: 0 } : { requests: 0, calls: 1 });
  if (asking) {
    const [{ card }] = await cards();
    expect((await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: card.requestHandle, action: level === "ask-deny" ? "deny" : "allow" })).status).toBe(200);
  }
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === id)?.busy, { timeout: 30_000 }).toBe(false);
  expect(calls() - before).toBe(level === "ask-deny" ? 0 : 1);
  expect(readFileSync(file("codex-owner/config.toml"), "utf8")).toBe(reviewer);
}, 90_000);

it("legacy Codex moved from Automatic to Ask during a turn asks the owner before the call", async () => {
  const created = await api("POST", "/api/bots", { name: "Reviewer live", modelSelection: { instanceId: "legacylive", model: "fake-model" } });
  expect(created.status).toBe(201);
  const { id, threadId } = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${id}`, { autoApprove: true, browser: false, computer: "off", composio: false })).status).toBe(200);
  const before = calls();
  expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: "Run the fixture counter." })).status).toBe(202);
  await expect.poll(() => existsSync(file("review-gate.held")), { timeout: 30_000 }).toBe(true);
  expect((await api("PATCH", `/api/bots/${id}`, { autoApprove: false })).status).toBe(200);
  // The held call reads its reviewer once the gate opens: after the level change interrupted the turn, or after twenty seconds
  // (twice the posture barrier's ten-second wait for the open item, posture-barrier.ts).
  const interrupted = () => existsSync(file("reviewer-live.json")) && JSON.parse(readFileSync(file("reviewer-live.json"), "utf8")).interrupted === true;
  for (const end = Date.now() + 20_000; Date.now() < end && !interrupted();) await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(file("review-gate"), "open");
  const cards = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=30`)).body.messages as any[])
    .filter(message => message.card?.requestHandle);
  await expect.poll(async () => (await cards()).length > 0 || calls() > before, { timeout: 30_000 }).toBe(true);
  expect({ requests: (await cards()).length, calls: calls() - before }, "approval must precede the fixture tool call once the level is Ask")
    .toEqual({ requests: 1, calls: 0 });
  const [{ card }] = await cards();
  expect((await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: card.requestHandle, action: "deny" })).status).toBe(200);
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === id)?.busy, { timeout: 30_000 }).toBe(false);
  expect(calls() - before).toBe(0);
  expect(readFileSync(file("codex-owner/config.toml"), "utf8")).toBe(reviewer);
}, 90_000);

it("Codex 401 overrides local login status in Health, setup and instances until a turn succeeds", async () => {
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const {join} = await import('node:path');
    const configPath = join(process.env.MURAGE_DATA_DIR, 'config.json');
    const fs = await import('node:fs');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.instances.sample = {driver:'codex', config:{cli:${JSON.stringify(cli)}}, environment:{
      FAKE_CODEX_MODE:'unauthorized', FAKE_CODEX_MODE_FILE:join(process.env.MURAGE_DATA_DIR, 'answer')
    }};
    fs.writeFileSync(configPath, JSON.stringify(config));
  ` });
  try {
    const { secret } = await (await fetch(server.info.url + "/api/desktop-secret")).json() as { secret: string };
    async function request(path: string, body?: unknown) {
      const r = await fetch(server.info.url + "/api/" + path, { method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
        body: JSON.stringify(body) });
      expect(r.ok, path).toBe(true);
      return await r.json() as any;
    }
    const { bot } = await request("bots", { name: "Tester", modelSelection: { instanceId: "sample", model: "fake-model" } });
    const picker = async () => (await request("instances?fresh=1")).instances.find((e: any) => e.instanceId === "sample").snapshot;
    const read = async () => ({
      health: (await request("engine-health")).engines.find((e: any) => e.id === "sample")?.state,
      setup: (await request("setup?peek=1")).agents.some((e: any) => e.id === "sample"),
      login: (await request("instances")).instances.find((e: any) => e.instanceId === "sample").snapshot.authenticated,
    });
    const ready = { health: "ready", setup: true, login: true };
    expect(await read()).toEqual(ready);
    const send = async (text: string) => {
      await request(`bots/${bot.id}/messages`, { text, threadId: bot.threadId });
      await expect.poll(async () => (await request("bots?messages=0")).bots.find((b: any) => b.id === bot.id).busy, { timeout: 30_000 }).toBe(false);
      return (await request(`threads/${bot.threadId}/messages?limit=100`)).messages;
    };
    const first = await send("First message");
    expect(JSON.stringify(first)).toMatch(/401|sign.in|auth_required/i);
    const failure = first.find((row: any) => row.tool?.authRequired);
    expect(failure).toMatchObject({ turnId: expect.any(String), engine: { instanceId: "sample", driverKind: "codex" } });
    expect(await read()).toEqual({ health: "signed-out", setup: false, login: false });
    expect.soft((await picker()).billing).toBeUndefined();
    writeFileSync(join(server.info.dataDir, "answer"), "happy");
    expect(JSON.stringify(await send("Second message"))).toContain("done from fake codex");
    expect(await read()).toEqual(ready);
    expect(await picker()).toMatchObject({ authenticated: true, billing: "subscription" });
    writeFileSync(join(server.info.dataDir, "answer"), "logged-out");
    expect(await picker()).toMatchObject({ authenticated: false });
    expect((await request("engine-health")).engines.find((e: any) => e.id === "sample")).toMatchObject({ state: "signed-out", usedBy: 1 });
  } finally { await server.close(); }
}, 120_000);
