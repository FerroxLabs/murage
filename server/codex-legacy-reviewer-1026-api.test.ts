import { chmodSync, existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fixtureOwnerShellSource } from "./testing/owner-shell-fixture.ts";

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
// where a send can be waiting when the owner presses Stop; "reply" holds nothing before the first token
const stopSteps = { status: "login/status", initialize: "initialize", thread: "thread/start", turn: "turn/start", reply: "reply", models: "model/list", room: "model/list" };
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

async function startFixture(restoring = false) {
  chmodSync(cli, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: `
    const fs = await import('node:fs');
    const { join } = await import('node:path');
    ${fixtureOwnerShellSource}
    const data = process.env.MURAGE_DATA_DIR;
    const home = join(data, 'codex-owner');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(join(home, 'auth.json'), '{}');
    fs.writeFileSync(join(home, 'config.toml'), ${JSON.stringify(reviewer)});
    const script = join(data, 'counter.mjs');
    fs.writeFileSync(script, ${JSON.stringify(counter)});
    const configPath = join(data, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.mcpServers = { counter: { command: process.execPath, args: [script, join(data, 'counter.log')] } };
    const message = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
    for (const [id, mode] of Object.entries(${restoring} ? { restored: "happy" } : { coldchat: "logged-out", coldroom: "logged-out", refused: "terminal-error", notices: "flux-notices", handshake: "unauthorized", othercause: "terminal-error", unread: "status-fails", proxy: "terminal-error", proxystart: "proxy-auth", proxyserver: "terminal-error", switched: "rejected-key", warm: "happy" })) {
      config.instances[id] = { driver: "codex", config: { cli: ${JSON.stringify(cli)} }, environment: {
        FAKE_CODEX_MODE: mode, FAKE_CODEX_MODE_FILE: join(data, id + ".mode"), FAKE_CODEX_CALL_LOG: join(data, id + ".calls"),
        FAKE_CODEX_LIMIT_TEXT: id === "othercause" ? "401 Unauthorized: Your account was deactivated" : id === "switched" ? "401 Unauthorized: Incorrect API key provided"
          : id === "proxy" ? "407 Proxy Authentication Required" : id.startsWith("proxy") ? "407: Proxy server authentication required" : message,
        FAKE_CODEX_REPLY_GATE: join(data, id + ".release"),
        FAKE_CODEX_NOTICES: JSON.stringify([{ error: { message: "Reconnecting... 5/5", additionalDetails: message }, willRetry: true }, { error: { message }, willRetry: false }]),
      } };
    }
    for (const [id, step] of Object.entries(${JSON.stringify(stopSteps)})) config.instances["stop" + id] = { driver: "codex", config: { cli: ${JSON.stringify(cli)} }, environment: {
      FAKE_CODEX_MODE: "room-hold", FAKE_CODEX_MODE_FILE: join(data, id + ".mode"), FAKE_CODEX_CALL_LOG: join(data, id + ".calls"),
      FAKE_CODEX_REPLY_GATE: join(data, id + ".release"), FAKE_CODEX_HOLD: step + " " + join(data, id + ".gate"),
    } };
    config.instances.legacy = { driver: 'codex', config: { cli: ${JSON.stringify(cli)}, fullAuto: false }, environment: {
      CODEX_HOME: home, FAKE_CODEX_VERSION: 'codex-cli 0.147.0', FAKE_CODEX_MODE: 'mcp-elicitation',
      FAKE_CODEX_USE_CONFIG_REVIEWER: '1', FAKE_CODEX_NO_WEB_SEARCH: '1', FAKE_CODEX_MCP_DISPATCH: '1',
      FAKE_CODEX_MCP_SERVER: 'counter', FAKE_CODEX_MCP_TOOL: 'increment', FAKE_CODEX_MCP_PARAMS: '{}',
      FAKE_CODEX_DUMP: join(data, 'reviewer.json'), FAKE_CODEX_DUMP_EACH_TURN: '1',
    } };
    // the same engine whose first turn holds before its call until the test opens review-gate
    config.instances.legacylive = { ...config.instances.legacy, environment: { ...config.instances.legacy.environment,
      FAKE_CODEX_REVIEW_GATE: join(data, 'review-gate'), FAKE_CODEX_DUMP: join(data, 'reviewer-live.json') } };
    if (${restoring}) config.instances = { restored: config.instances.restored };
    fs.writeFileSync(configPath, JSON.stringify(config));
  ` });
  desktopSecret = (await api("GET", "/api/desktop-secret")).body.secret;
}
beforeAll(() => startFixture(), 90_000);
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

it.each(["coldchat", "coldroom", "refused", "notices", "handshake", "othercause", "unread", "proxy", "proxystart", "proxyserver"])("first Codex message keeps the question and offers sign-in only on a known failure (%s)", async instanceId => {
  const create = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } })).body.bot;
  const bot = await create(instanceId);
  const room = instanceId === "coldroom" || instanceId === "notices"
    ? (await api("POST", "/api/groups", { name: "Team " + instanceId, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, memberIds: [bot.id, (await create("Peer " + instanceId)).id] })).body.group
    : undefined;
  const threadId = (room ?? bot).threadId;
  const sent = await api("POST", room ? `/api/groups/${room.id}/messages` : `/api/bots/${bot.id}/messages`,
    { text: "hello", sendId: crypto.randomUUID(), ...(room ? { mode: "chat", responderId: bot.id } : { threadId }) });
  expect(sent.status, sent.body.error).toBe(202);
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=30`)).body.messages as any[];
  await expect.poll(async () => (await messages()).some(m => m.tool?.ok === false || m.text === "done from fake codex"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => {
    const { bots, groups } = (await api("GET", "/api/bots?messages=0")).body;
    return room ? groups.find((g: any) => g.id === room.id)?.busyBotId : bots.find((b: any) => b.id === bot.id).busy;
  }, { timeout: 30_000 }).toBeFalsy();
  const rows = await messages();
  expect(rows.filter(m => m.role === "user").map(m => m.text)).toEqual(["hello"]);
  if (instanceId === "unread") {
    expect(rows.some(m => m.text === "done from fake codex")).toBe(true);
    return;
  }
  if (instanceId.startsWith("proxy")) {
    expect(rows.some(m => m.tool?.setup || m.tool?.authRequired)).toBe(false);
    expect((await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === instanceId).snapshot.authenticated).toBe(true);
    return;
  }
  // another cause of a 401 keeps its own words on the card
  const shown = instanceId === "othercause" ? "401 Unauthorized: Your account was deactivated" : "Sign in to Codex to continue.";
  expect(rows.filter(m => m.tool?.ok === false).map(m => m.tool)).toEqual([
    expect.objectContaining({ setup: true, name: `error: ${shown}` }),
    ...(room ? [expect.objectContaining({ name: `${bot.name} could not answer: Sign in to Codex to continue.` })] : []),
  ]);
  expect(JSON.stringify(rows)).not.toMatch(instanceId === "othercause" ? /done from fake codex/ : /401 Unauthorized|Missing bearer|api\.openai\.com|Reconnecting|done from fake codex/);
  const card = rows.find(m => m.tool?.setup);
  expect(card.turnId).toBe(rows.at(-1).turnId);
  if (!room) expect(card.tool.sourceMessageId).toBe(rows.find(m => m.role === "user").id);
  const engine = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === instanceId);
  expect(engine.snapshot.authenticated).toBe(false);

  const log = file(instanceId + ".calls");
  const starts = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.endsWith(" turn/start")).length : 0;
  const before = starts();
  expect(before).toBe(1);
  const messageId = rows.find(m => m.role === "user").id;
  for (const mode of ["happy", "api-key-configured"]) {
    writeFileSync(file(instanceId + ".mode"), mode);
    const probe = await api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true, ...(room ? {} : { threadId, botId: bot.id, messageId }) });
    expect(probe.status).toBe(200);
    expect(probe.body.authenticated).toBe(true);
    expect(!!probe.body.apiKeyConfigured).toBe(mode === "api-key-configured");
    expect(probe.body.resumed).not.toBe(true);
    expect(starts() - before).toBe(0);
  }
  const kept = await messages();
  expect(kept.find(m => m.id === messageId)?.text).toBe("hello");
  if (!room) expect(kept.at(-1).tool.name).toBe("Your message was not sent again.");
  const retry = await api("POST", room ? `/api/groups/${room.id}/messages` : `/api/bots/${bot.id}/messages/${messageId}/edit`,
    { text: "hello", sendId: crypto.randomUUID(), ...(room ? { mode: "chat", responderId: bot.id } : { threadId }) });
  expect(retry.status, retry.body?.error).toBe(202);
  await expect.poll(async () => (await messages()).some(m => m.text === "done from fake codex"), { timeout: 30_000 }).toBe(true);
  expect(starts() - before).toBe(1);
}, 90_000);

it.each(["switched", "warm", "restored"])("Codex waits for Send again across a busy room and a change of payer (%s)", async instanceId => {
  if (instanceId === "restored") {
    const original = fixture, secret = desktopSecret;
    await startFixture(true);
    onTestFinished(async () => {
      await fixture.close();
      fixture = original;
      desktopSecret = secret;
    });
  }
  const create = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } })).body.bot;
  const bot = await create(instanceId);
  const { threadId } = bot;
  const mode = (value: string) => writeFileSync(file(instanceId + ".mode"), value);
  const starts = () => readFileSync(file(instanceId + ".calls"), "utf8").split("\n").filter(line => line.endsWith(" turn/start")).length;
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=30`)).body.messages as any[];
  const state = async () => (await api("GET", "/api/bots?messages=0")).body;
  const idle = async () => !(await state()).bots.find((b: any) => b.id === bot.id).busy;
  async function send(text: string, edit = "") {
    const reply = await api("POST", `/api/bots/${bot.id}/messages${edit}`, { threadId, text, sendId: crypto.randomUUID() });
    expect(reply.status, reply.body?.error).toBe(202);
    await expect.poll(async () => {
      const rows = await messages();
      const last = rows.findLastIndex(m => m.role === "user" && m.text === text);
      return last >= 0 && rows.slice(last + 1).some(m => edit ? m.text === "done from fake codex" : m.tool?.ok === false || m.text === "done from fake codex");
    }, { timeout: 30_000 }).toBe(true);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
  }
  await send("first");
  expect(starts()).toBe(1);
  if (instanceId === "switched") expect.soft((await messages()).at(-1).tool).toMatchObject({ authRequired: true });
  mode(instanceId === "switched" ? "logged-out" : "unauthorized");
  await send("second");
  const rows = await messages();
  expect(rows.filter(m => m.role === "user").map(m => m.text)).toEqual(["first", "second"]);
  const messageId = rows.find(m => m.role === "user" && m.text === "second").id;
  expect.soft(rows.at(-1).tool).toMatchObject({ setup: true, sourceMessageId: messageId });
  expect.soft(starts()).toBe(2);
  if (instanceId === "restored") {
    await fixture.restart();
    desktopSecret = (await api("GET", "/api/desktop-secret")).body.secret;
  }
  const room = (await api("POST", "/api/groups", { name: "Team " + instanceId, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, memberIds: [bot.id, (await create("Peer " + instanceId)).id] })).body.group;
  mode("room-hold");
  const before = starts();
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hold", sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id })).status).toBe(202);
  await expect.poll(starts, { timeout: 30_000 }).toBe(before + 1);
  const busy = async () => (await state()).groups.find((g: any) => g.id === room.id).busyBotId;
  expect(await busy()).toBe(bot.id);
  mode("happy");
  const probe = await api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true, threadId, botId: bot.id, messageId });
  expect(probe.body).toMatchObject({ authenticated: true });
  expect(probe.body.apiKeyConfigured).toBeUndefined();
  expect(await busy()).toBe(bot.id);
  mode("api-key-configured");
  expect((await api("POST", "/api/engine-signin-probe", { instanceId })).body.apiKeyConfigured).toBe(true);
  writeFileSync(file(instanceId + ".release"), "go");
  await expect.poll(busy, { timeout: 30_000 }).toBeFalsy();
  await expect.poll(idle, { timeout: 30_000 }).toBe(true);
  expect({ resumed: !!probe.body.resumed, sends: starts() - before - 1 }).toEqual({ resumed: false, sends: 0 });
  expect((await messages()).at(-1).tool?.name).toBe("Your message was not sent again.");
  await send("second", `/${messageId}/edit`);
  expect(starts() - before - 1).toBe(1);
  expect((await messages()).some(m => m.text === "done from fake codex" && m.at > rows.at(-1).at)).toBe(true);
}, 90_000);

it.each(Object.keys(stopSteps))("Stop frees the chat wherever the Codex send is waiting (%s)", async id => {
  const { body: { bot } } = await api("POST", "/api/bots", { name: "Stop " + id, modelSelection: { instanceId: "stop" + id, model: "fake-model" } });
  const room = id === "room" ? (await api("POST", "/api/groups", { name: "Stop room", setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, memberIds: [bot.id] })).body.group : undefined;
  const { threadId } = room ?? bot;
  const base = room ? `/api/groups/${room.id}` : `/api/bots/${bot.id}`;
  const send = async (text: string) => expect((await api("POST", base + "/messages", { text, sendId: crypto.randomUUID(), ...(room ? { mode: "chat", responderId: bot.id } : { threadId }) })).status).toBe(202);
  const starts = () => existsSync(file(id + ".calls")) && readFileSync(file(id + ".calls"), "utf8").includes(" turn/start");
  writeFileSync(file(id + ".gate.arm"), "");
  if (stopSteps[id as keyof typeof stopSteps] === "model/list") utimesSync(cli, new Date(), new Date(Date.now() + (room ? 120_000 : 60_000))); // an updated Codex is asked for its models again
  await send("hello");
  await expect.poll(() => existsSync(file(id + ".gate.waiting")) || starts(), { timeout: 30_000 }).toBe(true);
  const stopped = api("POST", base + "/interrupt", { threadId });
  await new Promise(resolve => setTimeout(resolve, 300));
  writeFileSync(file(id + ".gate"), "");
  await stopped;
  await expect.poll(async () => {
    const { bots, groups } = (await api("GET", "/api/bots?messages=0")).body;
    return room ? groups.find((g: any) => g.id === room.id).busyBotId : bots.find((b: any) => b.id === bot.id).busy;
  }, { timeout: 20_000 }).toBeFalsy();
  writeFileSync(file(id + ".mode"), "happy");
  const count = () => existsSync(file(id + ".calls")) ? readFileSync(file(id + ".calls"), "utf8").split(" turn/start").length : 1;
  const before = count();
  await send("next");
  await expect.poll(async () => (await api("GET", `/api/threads/${threadId}/messages?limit=30`)).body.messages.some((m: any) => m.text === "done from fake codex"), { timeout: 20_000 }).toBe(true);
  expect(count() - before, "only the next question goes out").toBe(1);
}, 90_000);

it("Codex 401 overrides local login status in Health, setup and instances until a turn succeeds", async () => {
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const {join} = await import('node:path');
    const configPath = join(process.env.MURAGE_DATA_DIR, 'config.json');
    const fs = await import('node:fs');
    ${fixtureOwnerShellSource}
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
    await expect.poll(read, { timeout: 15_000 }).toEqual(ready);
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
