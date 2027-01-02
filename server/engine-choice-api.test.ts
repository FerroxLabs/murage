// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs through the real Fuigo driver. With the packaged engine, count actual model requests at a loopback Flux stand-in.
import { createLocalEngineLogin } from "../electron/engine-login-local.mjs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
const calls: string[] = [];
const prompts: string[] = [];
const router = createServer(async (req, res) => {
  if (req.method === "GET") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: ["flux-fast", "flux-auto"].map(id => ({ id, object: "model", owned_by: "fixture" })) }));
    return;
  }
  const chunks = [];
  for await (const part of req) chunks.push(part);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls.push(body.model);
  prompts.push(JSON.stringify(body.messages));
  const base = { id: "fixture", created: 0, model: body.model };
  const message = { role: "assistant", content: "Fixture Flux reply" };
  if (!body.stream) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }] }));
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  for (const [delta, finish_reason] of [[message, null], [{}, "stop"]]) {
    res.write("data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
const proof = async () => {
  const { secret } = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};
beforeAll(async () => {
  router.listen(0, "127.0.0.1");
  await once(router, "listening");
  const flux = "http://127.0.0.1:" + (router.address() as { port: number }).port + "/v1";
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), "server", file)).href);
  const cli = binary ?? join(process.cwd(), "server/testing/fake-acp-cli.ts");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    process.env.VITEST = 'true';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const dir = process.env.MURAGE_DATA_DIR;
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (url.split('?')[0].endsWith('/testing/fake-late-terminal-driver.ts')) {
        const source = readFileSync(new URL(url.split('?')[0]), 'utf8');
        return {format:'module-typescript',shortCircuit:true,source:source
          .replaceAll('setup: true, authRequired: true,', 'setup: true, authRequired: !input.environment.FAKE_LATE_SIGNED_OUT?.endsWith("missing"),')
          .replaceAll('stopReason: "auth_required"', 'stopReason: input.environment.FAKE_LATE_SIGNED_OUT?.endsWith("missing") ? "failed" : "auth_required"')};
      }
      if (!url.split('?')[0].endsWith('/server/index.ts')) return next(url, context);
      const source = readFileSync(new URL(url.split('?')[0]), 'utf8');
      const move = 'const result = store.casEngineMove(record.id,';
      const dispatch = 'const sentWith = resumeTarget(bot.modelSelection, bot.id, threadId);';
      if (!source.includes(move) || !source.includes(dispatch)) throw Error('fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source
        .replace('engineSignInResume.observe(event);', 'if(event.type === "turn.completed" && event.stopReason === "spawn_error") process.getBuiltinModule("fs").writeFileSync(join(process.env.MURAGE_DATA_DIR!, "launch-failed"), event.threadId); engineSignInResume.observe(event, existsSync(join(process.env.MURAGE_DATA_DIR!, "expired")) ? Date.now() - 31 * 60000 : Date.now());')
        .replace('const { senderSubject } = input;', 'if (input.fromLine && existsSync(join(process.env.MURAGE_DATA_DIR!, "refuse-resend"))) throw new Error("Send unavailable"); const { senderSubject } = input;')
        .replace('if (batch.fromLine && batch.fromLine.sendId !==', 'if (batch.fromLine && existsSync(join(process.env.MURAGE_DATA_DIR!, "hold-line"))) { process.getBuiltinModule("fs").writeFileSync(join(process.env.MURAGE_DATA_DIR!, "line-held"), ""); while (existsSync(join(process.env.MURAGE_DATA_DIR!, "hold-line"))) await new Promise(resolve => setTimeout(resolve, 10)); } if (batch.fromLine && batch.fromLine.sendId !==')
        .replace('}).finally(settled);', '}).then(result => { if (batch.fromLine && existsSync(join(process.env.MURAGE_DATA_DIR!, "line-held"))) process.getBuiltinModule("fs").writeFileSync(join(process.env.MURAGE_DATA_DIR!, "line-result"), String(result)); return result; }).finally(settled);')
        .replace(dispatch, dispatch+' if (instance.instanceId === "guard") throw new SignInRequiredError("Sign in", "codex", bot.id);')
        .replace(move, 'if (existsSync(join(process.env.MURAGE_DATA_DIR!, "disk-full"))) throw Object.assign(new Error("disk full"), {code:"ENOSPC"}); const result = ((value) => {if (existsSync(join(process.env.MURAGE_DATA_DIR!, "change-route"))) process.getBuiltinModule("fs").writeFileSync(join(process.env.MURAGE_DATA_DIR!, "overlay.json"), JSON.stringify({endpoints:{fuigo_api_base_url:"http://127.0.0.1:1/v1"}})); if (existsSync(join(process.env.MURAGE_DATA_DIR!, "exit-after-move"))) process.exit(79); return value;})(store.casEngineMove(record.id,')
        .replace('gen, selection), ownerThreadId });', 'gen, selection), ownerThreadId }));')};
    }});
    const file = join(dir,'config.json'), cfg = JSON.parse(readFileSync(file,'utf8'));
    process.env.FLUX_API_KEY = ['sk','flux','f'.repeat(42)].join('-');
    const { BUILT_IN_DRIVERS } = await import(${moduleUrl("drivers/builtIn.ts")});
    const { makeLateTerminalDriver } = await import(${moduleUrl("testing/fake-late-terminal-driver.ts")});
    const late = makeLateTerminalDriver(), create = late.create.bind(late);
    late.create = async input => {
      const instance = await create(input);
      if (input.instanceId.startsWith('overlap')) instance.checkReply = async () => {
        if (existsSync(join(dir,input.instanceId+'-checking'))) throw Error('Update the engine to continue.');
        writeFileSync(join(dir,input.instanceId+'-checking'), '');
        while (!existsSync(join(dir,input.instanceId+'-release'))) await new Promise(resolve => setTimeout(resolve, 10));
        return 'ready';
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(late);
    for (const id of ['overlap','overlap-start','overlap-stop','blocked','worked','login','guard','missing','unknown','unproven']) cfg.instances[id] = {driver:'fakeLateTerminal',displayName:id,
      environment:{FAKE_LATE_SIGNED_OUT:join(dir,id), FAKE_LATE_BILLING:id==='unknown'||id==='unproven'?'unknown':'subscription', ...(id==='worked'?{FAKE_LATE_SIGNED_OUT_AFTER:'text'}:{})}};
    cfg.instances.login.environment.FAKE_LATE_DUMP = join(dir, "login.log");
    const {mkdirSync} = await import('node:fs');
    for (const [id, driver] of [['subscription','grokAgent'], ['terminal','copilotAgent']]) {
      const home = join(dir,id+'-home'), script = join(dir,id+'.cjs');
      mkdirSync(home, {recursive:true});
      writeFileSync(script, 'if(require("node:fs").existsSync('+JSON.stringify(join(dir,id))+')) process.env.'+
        (id==='subscription'?'FAKE_ACP_AUTH_REJECT="1"':'FAKE_ACP_MODE="auth-required"')+';import('+JSON.stringify(${moduleUrl("testing/fake-acp-cli.ts")})+')');
      const gate = join(home, 'ready');
      writeFileSync(gate, '');
      cfg.instances[id] = {driver, displayName:id,config:{cli:JSON.stringify(process.execPath)+' '+JSON.stringify(script)},
        environment:{GROK_HOME:home,COPILOT_HOME:home,FAKE_ACP_MCP_READY_GATE_FILE:gate,FAKE_ACP_PROMPT_DUMP:join(home,'prompt'),FAKE_ACP_MODE:'text', FAKE_ACP_VERSION:'1.0.106',
          FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODELS:'auto,grok-4.7'}};
    }
    const claude = BUILT_IN_DRIVERS.find(d => d.driverKind === "claudeAgent");
    const start = claude.create.bind(claude);
    claude.create = async input => {
      const instance = await start(input);
      if (input.instanceId === "account") {
        const snapshot = instance.snapshot.bind(instance);
        let confirmed = false;
        instance.snapshot = async options => {
          if (options?.checkLogin && existsSync(join(dir, "account.hold"))) {
            if (confirmed) {
              writeFileSync(join(dir, "account.waiting"), "");
              while (existsSync(join(dir, "account.hold"))) await new Promise(resolve => setTimeout(resolve, 10));
            }
            confirmed = true;
          }
          return snapshot(options);
        };
        const send = instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn = turn => {
          if (existsSync(join(dir, "account.next"))) writeFileSync(join(dir, "account.other"), "");
          return send(turn);
        };
      }
      return instance;
    };
    const accountCli = join(dir,'account.cjs');
    writeFileSync(accountCli, 'const fs=require("node:fs"),file='+JSON.stringify(join(dir,"account"))+';'+
      'if(process.argv.includes("auth") && process.argv.includes("status"))console.log(JSON.stringify({loggedIn:!fs.existsSync(file),apiProvider:"firstParty",authMethod:"claude.ai",orgId:fs.existsSync(file+".other")?"other":"first"}));'+
      'else {if(fs.existsSync(file))process.env.FAKE_CLAUDE_MODE="not-logged-in";import('+JSON.stringify(${moduleUrl("testing/fake-claude-cli.ts")})+')}');
    cfg.instances.account = {driver:'claudeAgent',displayName:'Account',config:{cli:JSON.stringify(process.execPath)+' '+JSON.stringify(accountCli)},
      environment:{FAKE_CLAUDE_DUMP_LOG:join(dir,"account.log"),FAKE_CLAUDE_DUMP:join(dir,"account.turn"),FAKE_CLAUDE_DUMP_EACH_TURN:"1"}};
    const {customAcpSupport} = await import(${moduleUrl("drivers/acp/custom.ts")});
    customAcpSupport.fluxReach = () => 'elsewhere';
    cfg.instances.absent = { driver:'customAcp', displayName:'Absent', config:{ cli:join(dir,'no-such-program') } };
    for (const instance of Object.values(cfg.instances)) if (instance.driver === 'fuigoAgent') instance.enabled = false;
    writeFileSync(join(dir,'overlay.json'), '{}');
    cfg.instances.fuigo = {driver:'fuigoAgent', displayName:'Fuigo',config:{cli:${JSON.stringify(cli)}},
      environment:{...(existsSync(join(dir,'change-route')) ? {FUIGO_CONFIG_PATH:join(dir,'overlay.json')} : {}),...(existsSync(join(dir,'own-gateway')) ? {FUIGO_API_BASE_URL:${JSON.stringify(flux)}} : {}),FAKE_ACP_MODELS:'flux-auto,flux-fast',FAKE_ACP_MCP_READY:'1'}};
    // Keep the packaged client offline. Redirect its network only at the child boundary.
    if (${Boolean(binary)}) {
      const cp = (await import('node:child_process')).default, spawn = cp.spawn;
      cp.spawn = (command, args, options) => {
        if (command === ${JSON.stringify(cli)}) options = {...options, env:{...options.env,
          FUIGO_API_BASE_URL:${JSON.stringify(flux)}, FUIGO_MODELS_BASE_URL:${JSON.stringify(flux)}}};
        return spawn(command, args, options);
      };
      (await import('node:module')).syncBuiltinESMExports();
    }
    writeFileSync(file, JSON.stringify(cfg));
  ` });
  await proof();
}, 30000);
afterAll(async () => { await fixture?.close(); router.close(); });

const request = (path: string, body?: unknown, method = body ? "POST" : "GET") =>
  fetch(fixture.info.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
async function api<T = unknown>(path: string, body?: unknown, method?: string) {
  const response = await request(path, body, method);
  expect(response.status, path).toBeLessThan(300);
  return response.json() as Promise<T>;
}
type Chat = { id: string; threadId: string; engineRev?: number; messageId?: string };
const lines = async (bot: Chat) => (await api<{ messages: { id: string; role: string; kind: string; text?: string; tool?: { ok?: boolean; name?: string; sourceMessageId?: string; setup?: boolean; authRequired?: boolean; providerError?: unknown } }[] }>("/api/threads/" + bot.threadId + "/messages?limit=100")).messages;
const answers = async (bot: Chat) => (await lines(bot)).filter(m => m.role === "bot" && m.kind === "text" && m.text?.includes(binary ? "Fixture Flux reply" : "hello from fake acp"));
async function stopped(instanceId: string) {
  writeFileSync(join(fixture.info.dataDir, instanceId), "");
  const { bot } = await api<{bot: Chat}>("/api/bots", { name: "Scout", modelSelection: { instanceId, model: instanceId === "account" ? "sonnet" : instanceId === "subscription" ? "grok-4.7" : instanceId === "terminal" ? "auto" : instanceId === "absent" ? "agent-default" : "late-1" } });
  await api("/api/bots/" + bot.id, { computer: "off", browser: false, composio: false }, "PATCH");
  await api("/api/bots/" + bot.id + "/messages", { threadId: bot.threadId, text: "Send one fixture answer" });
  await expect.poll(async () => (await lines(bot)).some(m => m.tool?.authRequired || (instanceId === "terminal" && m.tool?.setup) || (["missing", "absent"].includes(instanceId) && m.tool?.setup) || (instanceId === "guard" && m.tool?.providerError)), { timeout: 20000 }).toBe(true);
  return { ...bot, messageId: (await lines(bot)).find(m => m.role === "user")!.id };
}
async function crash() {
  const child = fixture.child, done = once(child, "exit");
  child.kill("SIGKILL");
  await done;
  await fixture.restart();
  await proof();
}
const press = (bot: Chat) => request("/api/bots/" + bot.id + "/use-fuigo", { threadId: bot.threadId, engineRev: bot.engineRev ?? 0, fluxAuto: true, messageId: bot.messageId });

it.each([false, true])("one Fuigo answer for two presses, restart before press = %s", async restart => {
  const bot = await stopped("blocked");
  if (restart) await crash();
  const before = calls.length;
  const results = await Promise.all([press(bot), press(bot)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await results.find(r => r.ok)!.json()).toMatchObject({ bot: { modelSelection: { instanceId: "fuigo", model: "flux-auto" } } });
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  expect((await lines(bot)).filter(m => m.role === "user")).toHaveLength(1);
  if (binary) expect(calls.slice(before)).toEqual(["flux-auto"]);
  expect((await press({ ...bot, engineRev: (bot.engineRev ?? 0) + 1 })).status).toBe(409);
}, 60000);

it("a confirmed login after a crash resumes only its own stopped line", async () => {
  const bot = await stopped("login");
  await crash();
  unlinkSync(join(fixture.info.dataDir, "login"));
  for (let i = 0; i < 2; i++) await api("/api/engine-signin-probe", { instanceId: "login", signedIn: true, threadId: bot.threadId });
  await expect.poll(async () => (await lines(bot)).filter(m => m.text === "Hello from late").length, { timeout: 10000 }).toBe(1);
}, 60000);

it("a Settings sign-in after a restart says that old and new questions still wait, and sends none", async () => {
  const bots = [await stopped("login"), await stopped("login")];
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000"); // the running server writes here too
    // the first one has waited two hours, past the limit for running by itself
    expect(db.prepare("UPDATE transcript_index_state SET cursor=cursor-7200000 WHERE name GLOB 'engine_stop:*' AND instr(name,?)>0").run(bots[0]!.threadId).changes).toBe(1);
  } finally { db.close(); }
  await crash();
  unlinkSync(join(fixture.info.dataDir, "login"));
  for (let i = 0; i < 2; i++) expect(await api("/api/engine-signin-probe", { instanceId: "login", signedIn: true })).toMatchObject({ authenticated: true, waiting: 2 });
  await new Promise(resolve => setTimeout(resolve, 1200));
  for (const bot of bots) {
    const all = await lines(bot);
    expect(all.filter(m => m.tool?.name === "Your message was not sent again.")).toHaveLength(1);
    expect(all.some(m => m.text === "Hello from late")).toBe(false);
  }
}, 60000);

it("a Settings sign-in names no engine when the chat's project folder sends Claude to another provider", async () => {
  const path = (file: string) => join(fixture.info.dataDir, file), other = "http://127.0.0.1:9/other-provider";
  for (const file of ["account.other", "account.next"]) if (existsSync(path(file))) unlinkSync(path(file));
  const folder = mkdtempSync(join(tmpdir(), "other-provider-"));
  try {
    mkdirSync(join(folder, ".claude"));
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: other } }));
    const bot = await stopped("account");
    const call = async (method: string, route: string, body?: unknown) => { const r = await request(route, body, method); return { status: r.status, body: await r.json() as any }; };
    expect((await raiseLevel(call, bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    // refused while the stopped turn is still ending
    await expect.poll(async () => (await call("PATCH", "/api/bots/" + bot.id + "/tasks/" + bot.threadId, { cwd: folder })).status, { timeout: 20000 }).toBe(200);
    unlinkSync(path("account"));
    if (existsSync(path("account.turn"))) unlinkSync(path("account.turn"));
    expect(await api<any>("/api/engine-signin-probe", { instanceId: "account", signedIn: true })).toMatchObject({ authenticated: true, waiting: 1 });
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(existsSync(path("account.turn"))).toBe(false);
    const all = await lines(bot), notices = all.slice(all.findIndex(m => m.tool?.authRequired) + 1).map(m => m.tool?.name);
    // the owner's own Send again goes to the folder's provider, not to the account just signed in to
    await api("/api/bots/" + bot.id + "/messages/" + bot.messageId + "/edit", { threadId: bot.threadId, text: "Send one fixture answer" });
    await expect.poll(() => existsSync(path("account.turn")), { timeout: 20000 }).toBe(true);
    const turn = JSON.parse(readFileSync(path("account.turn"), "utf8")) as { cwd: string; argv: string[]; settingsFiles: { env?: Record<string, string> }[] };
    expect([turn.cwd, turn.argv.includes("--setting-sources"), turn.settingsFiles.some(file => file.env?.ANTHROPIC_BASE_URL && file.env.ANTHROPIC_BASE_URL !== other)]).toEqual([folder, false, false]);
    expect(notices).toEqual(["Your message was not sent again."]);
  } finally { rmSync(folder, { recursive: true, force: true }); }
}, 60000);

it("work before an auth error is never sent again, even after restart", async () => {
  const bot = await stopped("worked");
  await crash();
  const before = calls.length;
  expect((await press({ ...bot, messageId: undefined })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(await answers(bot)).toHaveLength(0);
  expect(calls).toHaveLength(before);
}, 60000);

it("an unconfirmed surface cannot spend or move a bot", async () => {
  const bot = await stopped("blocked");
  const response = await fetch(fixture.info.url + "/api/bots/" + bot.id + "/use-fuigo", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, engineRev: bot.engineRev ?? 0, fluxAuto: true }) });
  expect([401, 403, 404]).toContain(response.status);
  expect(await answers(bot)).toHaveLength(0);
}, 30000);

it("a foreign chat cannot authorize a move", async () => {
  const bot = await stopped("blocked");
  const response = await press({ ...bot, threadId: "another-chat" });
  expect(response.status).toBe(409);
  expect(await answers(bot)).toHaveLength(0);
}, 30000);

it("a later owner line replaces the old stopped line", async () => {
  const bot = await stopped("blocked");
  unlinkSync(join(fixture.info.dataDir, "blocked"));
  await api("/api/bots/" + bot.id + "/messages", { threadId: bot.threadId, text: "Newer message" });
  await expect.poll(async () => (await lines(bot)).some(m => m.text === "Hello from late"), { timeout: 10000 }).toBe(true);
  expect((await press({ ...bot, messageId: undefined })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(await answers(bot)).toHaveLength(0);
}, 30000);

it("a crash after the roster write still gives one Flux answer", async () => {
  const bot = await stopped("blocked");
  const marker = join(fixture.info.dataDir, "exit-after-move");
  writeFileSync(marker, "");
  const exited = once(fixture.child, "exit");
  const before = calls.length;
  await press(bot).catch(() => undefined);
  expect((await exited)[0]).toBe(79);
  unlinkSync(marker);
  await fixture.restart();
  await proof();
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  await crash();
  expect((await press(bot)).status).toBe(409);
  expect(await answers(bot)).toHaveLength(1);
  if (binary) expect(calls.slice(before)).toEqual(["flux-auto"]);
  expect((await press({ ...bot, engineRev: (bot.engineRev ?? 0) + 1 })).status).toBe(409);
}, 60000);

it("a home sign-in refusal before submission keeps the owner message", async () => {
  const bot = await stopped("guard");
  expect((await lines(bot)).find(m => m.tool?.providerError)?.tool?.sourceMessageId).toBe(bot.messageId);
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
}, 30000);

it("a missing engine keeps its idle setup failure for an explicit Flux choice only", async () => {
  const bot = await stopped("missing");
  expect((await lines(bot)).some(m => m.tool?.authRequired)).toBe(false);
  await crash();
  unlinkSync(join(fixture.info.dataDir, "missing"));
  await api("/api/engine-signin-probe", { instanceId: "missing", signedIn: true });
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  expect((await lines(bot)).some(m => m.text === "Hello from late")).toBe(false);
}, 60000);

it("the error card carries the direct owner input id", async () => {
  const bot = await stopped("blocked");
  expect((await lines(bot)).find(m => m.tool?.authRequired)?.tool?.sourceMessageId).toBe(bot.messageId);
});

it.each([false, true])("an older card cannot spend on a second stop, restart = %s", async restart => {
  const first = await stopped("blocked");
  await api("/api/bots/" + first.id + "/messages", { threadId: first.threadId, text: "Second private request" });
  await expect.poll(async () => (await lines(first)).filter(m => m.tool?.authRequired).length, { timeout: 10000 }).toBe(2);
  const second = (await lines(first)).find(m => m.text === "Second private request")!;
  if (restart) await crash();
  const before = calls.length;
  const stale = await press(first);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: expect.stringMatching(/message|chat/i) });
  expect((await press({ ...first, messageId: second.id })).status).toBe(200);
  await expect.poll(async () => (await answers(first)).length, { timeout: 15000 }).toBe(1);
  if (binary) expect(prompts.slice(before)).toEqual([expect.stringContaining("Second private request")]);
}, 60000);

it("a scoped sign-in cannot take another stopped message", async () => {
  const bot = await stopped("login");
  unlinkSync(join(fixture.info.dataDir, "login"));
  const body = { instanceId: "login", signedIn: true, threadId: bot.threadId, botId: bot.id };
  const stale = await request("/api/engine-signin-probe", { ...body, messageId: "other" });
  expect(stale.status).toBe(409);
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  expect((await lines(bot)).some(m => m.text === "Hello from late")).toBe(false);
}, 30000);

it.each(["default", "task"])("Inbox %s changes only the named pick and sends nothing", async scope => {
  const { bot } = await api<{bot: Chat}>("/api/bots", { name: "Scout", modelSelection: { instanceId: "login", model: "late-1" } });
  const path = "/api/bots/" + bot.id;
  await api(path, { computer: "off", browser: false, composio: false }, "PATCH");
  const pick = { instanceId: "blocked", model: "late-1" };
  await api(path + "/tasks/" + bot.threadId, { modelSelection: pick }, "PATCH");
  writeFileSync(join(fixture.info.dataDir, "blocked"), "");
  await api(path + "/messages", { threadId: bot.threadId, text: "Pinned chat only" });
  await expect.poll(async () => (await lines(bot)).some(m => m.tool?.authRequired), { timeout: 10000 }).toBe(true);
  const snapshot = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).find((b: Chat) => b.id === bot.id);
  const before = calls.length;
  const response = await request(path + "/use-fuigo", { engineRev: snapshot().engineRev ?? 0, fluxAuto: true,
    inboxInstanceId: scope === "default" ? "login" : "blocked", ...(scope === "task" && { threadId: bot.threadId }) });
  expect(response.status).toBe(200);
  expect(snapshot().modelSelection.instanceId).toBe(scope === "task" ? "login" : "fuigo");
  expect(snapshot().tasks.find((t: Chat) => t.threadId === bot.threadId).modelSelection).toEqual(scope === "task" ? { instanceId: "fuigo", model: "flux-auto" } : pick);
  if (scope === "default") {
    const messageId = (await lines(bot)).find(m => m.role === "user")!.id;
    expect((await press({ ...bot, engineRev: snapshot().engineRev, messageId })).status).toBe(200);
    await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  }
  if (binary) expect(calls.length - before).toBe(scope === "task" ? 0 : 1);
}, 30000);

it("real missing ACP executable keeps its setup stop through restart", async () => {
  const bot = await stopped("absent");
  expect((await lines(bot)).find(m => m.tool?.setup)?.tool?.sourceMessageId).toBe(bot.messageId);
  await expect.poll(() => readFileSync(join(fixture.info.dataDir, "launch-failed"), "utf8")).toBe(bot.threadId);
  expect((await lines(bot)).some(m => m.tool?.authRequired)).toBe(false);
  await crash();
  const before = calls.length;
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  if (binary) expect(calls.slice(before)).toEqual(["flux-auto"]);
  expect((await press({ ...bot, engineRev: (bot.engineRev ?? 0) + 1 })).status).toBe(409);
}, 60000);

it("disk full after selection permits the same card to retry immediately", async () => {
  const bot = await stopped("blocked");
  const marker = join(fixture.info.dataDir, "disk-full");
  writeFileSync(marker, "");
  const before = calls.length;
  try { expect((await press(bot)).ok).toBe(false); } finally { unlinkSync(marker); }
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
  if (binary) expect(calls.slice(before)).toEqual(["flux-auto"]);
  expect((await press({ ...bot, engineRev: (bot.engineRev ?? 0) + 1 })).status).toBe(409);
}, 30000);

it("backup keeps a saved stop without foreign objects", async () => {
  const bot = await stopped("blocked");
  const done = once(fixture.child, "exit");
  fixture.child.kill("SIGKILL");
  await done;
  try {
    const dir = fixture.info.dataDir;
    if (process.env.ENGINE_CHOICE_COPY) cpSync(dir, process.env.ENGINE_CHOICE_COPY, { recursive: true });
    const { snapshotInstallationDatabase } = await import("./installation-database-snapshot.ts");
    const backup = await snapshotInstallationDatabase(dir, dir + ".snapshot");
    unlinkSync(dir + ".snapshot");
    expect(backup).toMatchObject({ status: "copied" });
    expect("foreign" in backup ? backup.foreign : []).toEqual([]);
  } finally { await fixture.restart(); await proof(); }
  expect((await press(bot)).status).toBe(200);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(1);
}, 60000);

it("a selection without a message cannot spend a waiting line", async () => {
  const bot = await stopped("blocked");
  const before = calls.length;
  expect((await press({ ...bot, messageId: undefined })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 3000));
  await crash();
  expect(await answers(bot)).toHaveLength(0);
  expect(calls).toHaveLength(before);
}, 30000);

it("a superseded stop cannot change the roster", async () => {
  const bot = await stopped("blocked");
  unlinkSync(join(fixture.info.dataDir, "blocked"));
  await api("/api/bots/" + bot.id + "/messages", { threadId: bot.threadId, text: "Already handled" });
  await expect.poll(async () => (await lines(bot)).some(m => m.text === "Hello from late"), { timeout: 10000 }).toBe(true);
  expect((await press(bot)).status).toBe(409);
  expect(await answers(bot)).toHaveLength(0);
}, 30000);

it("Settings renewal after an abandoned switch leaves the other Grok chat waiting", async () => {
  const instanceId = "subscription";
  const file = join(fixture.info.dataDir, instanceId + "-home", "auth.json");
  writeFileSync(file, "{}");
  const first = await stopped(instanceId);
  const second = await stopped(instanceId);
  unlinkSync(join(fixture.info.dataDir, instanceId));
  writeFileSync(file, JSON.stringify({ "https://auth.x.ai::fixture": { key: "fixture" } }));
  const confirm = (bot: Chat) => api("/api/engine-signin-probe", { instanceId, signedIn: true,
    botId: bot.id, threadId: bot.threadId, messageId: bot.messageId });
  await confirm(first);
  await expect.poll(async () => (await answers(first)).length, { timeout: 10000 }).toBe(1);
  expect(resends(first)).toHaveLength(1);
  expect(resends(second)).toHaveLength(0);

  let close!: (result: string) => void;
  const closed = new Promise<string>(resolve => { close = resolve; });
  const sender = { send: (_: string, value: { result?: string }) => { if (value.result) close(value.result); } };
  const runner = createLocalEngineLogin({
    api: async (path, body) => ({ status: 200, body: await api(path, body) }),
    spawn: () => { throw Error("unexpected launch"); }, killTree() {},
    launchTerminal: async () => ({ ok: true, supervisor: { alive: () => false, stop: async () => {} } }),
    limits: { supervisorPollMs: 20 },
  });
  try {
    expect(await runner.openTerminal({ sender, instanceId })).toMatchObject({ ok: true });
    expect(await closed).toBe("signed-in");
    expect(resends(second)).toHaveLength(0);
    expect(await answers(second)).toHaveLength(0);
    expect((await lines(second)).filter(row => row.role === "user").map(row => row.id)).toEqual([second.messageId]);
    await confirm(second);
    await expect.poll(async () => (await answers(second)).length, { timeout: 10000 }).toBe(1);
    expect(resends(second)).toHaveLength(1);
    expect(resends(first)).toHaveLength(1);
  } finally { await runner.shutdown(); }
}, 60000);

it.each(["card", "Settings", "cancelled"])("Grok login from %s clears only a proven rejection", async entry => {
  const instanceId = "subscription";
  const file = join(fixture.info.dataDir, instanceId + "-home", "auth.json");
  const save = (valid: boolean) => writeFileSync(file, JSON.stringify({ "https://auth.x.ai::fixture": valid ? { key: "fixture" } : {} }));
  save(false);
  const bot = await stopped(instanceId);
  unlinkSync(join(fixture.info.dataDir, instanceId));
  const card = { botId: bot.id, threadId: bot.threadId, messageId: bot.messageId };
  const confirm = { instanceId, signedIn: true, ...(entry === "Settings" ? {} : card) };
  save(entry !== "cancelled");
  const snapshot = async () => {
    const rows = await api<any>("/api/instances?fresh=1");
    return (rows.instances ?? rows).find((row: any) => row.instanceId === instanceId).snapshot;
  };
  expect((await snapshot()).authenticated).toBe(false);
  const result = await api("/api/engine-signin-probe", confirm);
  if (entry === "cancelled") {
    expect(result).toMatchObject({ authenticated: false });
    expect((await snapshot()).billing).toBeUndefined();
    expect((await snapshot()).authenticated).toBe(false);
    expect(await answers(bot)).toHaveLength(0);
    return;
  }
  expect.soft((await snapshot()).billing).toBe("subscription");
  expect.soft((await snapshot()).authenticated).toBe(true);
  expect.soft((await snapshot()).signInAnswerIsLocalHint).toBeUndefined();
  await request("/api/engine-signin-probe", confirm);
  await expect.poll(async () => (await answers(bot)).length, { timeout: 10000 }).toBe(1);
  expect((await lines(bot)).filter(row => row.role === "user")).toHaveLength(1);
}, 60000);

it.each(["same", "other", "empty"])("the restored chat finishes once (%s)", async choice => {
  const instanceId = "subscription";
  const home = join(fixture.info.dataDir, instanceId + "-home");
  const gate = join(home, "ready"), prompt = join(home, "prompt");
  const select = (value: string) => writeFileSync(join(home, "auth.json"), JSON.stringify({ "https://auth.x.ai::fixture": { key: value } }));
  select("");
  const bot = await stopped(instanceId);
  await crash();
  unlinkSync(join(fixture.info.dataDir, instanceId));
  select("first");
  for (const path of [gate, gate + ".waiting", prompt]) if (existsSync(path)) unlinkSync(path);
  try {
    expect(await api("/api/engine-signin-probe", { instanceId, signedIn: true, botId: bot.id, threadId: bot.threadId, messageId: bot.messageId })).toMatchObject({ resumed: true });
    await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 10000 }).toBe(true);
    expect(existsSync(prompt)).toBe(false);
    if (choice !== "same") select(choice === "empty" ? "" : choice);
  } finally { writeFileSync(gate, ""); }
  const done = async () => (await api<any>("/api/bots?messages=0")).bots.find((b: Chat) => b.id === bot.id)?.busy;
  await expect.poll(done, { timeout: 20000 }).toBe(false);
  expect(existsSync(prompt)).toBe(choice === "same");
  const rows = await lines(bot);
  expect(rows.filter(m => m.role === "user").map(m => m.id)).toEqual([bot.messageId]);
  if (choice !== "same") {
    expect(rows.some(m => m.tool?.name?.includes("Murage didn't send your message again"))).toBe(true);
    select("second");
    await api(`/api/bots/${bot.id}/messages/${bot.messageId}/edit`, { threadId: bot.threadId, text: "Send one fixture answer" });
  }
  await expect.poll(async () => (await answers(bot)).length, { timeout: 10000 }).toBe(1);
}, 60000);

it.each(["card", "Settings", "Cancel"])("Copilot %s uses only this login's real reply", async entry => {
  const instanceId = "terminal";
  const bot = await stopped(instanceId);
  const confirm = { instanceId, signedIn: true, botId: bot.id, threadId: bot.threadId, messageId: bot.messageId };
  type Closed = { result: string; replyProof?: string };
  let close!: (value: Closed) => void, checked!: () => void, release!: () => void;
  const result = new Promise<Closed>(resolve => { close = resolve; });
  const ready = new Promise<void>(resolve => { checked = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const sender = { send: (_channel: string, value: Closed) => { if (value.result) close(value); } };
  const runner = createLocalEngineLogin({
    api: async (path, body) => {
      const response = await request(path, body);
      const answer = await response.json() as any;
      if (path === "/api/engine-setup-check") {
        expect(answer.result).toBe("ready");
        checked();
        await pending;
      }
      return { status: response.status, body: answer };
    },
    spawn: () => { throw Error("terminal only"); }, killTree() {},
    launchTerminal: async () => { unlinkSync(join(fixture.info.dataDir, instanceId)); return { ok: true, supervisor: { alive: () => false, stop: async () => {} } }; },
    limits: { supervisorPollMs: 20 },
  });
  const started = await runner.openTerminal({ sender, instanceId, scoped: entry !== "Settings" });
  if (!started.ok) throw Error(started.code);
  await Promise.race([ready, result.then(answer => { throw Error(answer.result); })]);
  const hint = await api("/api/engine-signin-probe", confirm);
  expect.soft(hint).toMatchObject({ authenticated: null, notice: "Your message was not sent again." });
  const stop = entry === "Cancel" && runner.stop({ sender, id: started.id });
  release();
  await stop;
  const closed = await result;
  if (entry === "Cancel") {
    expect(closed.result).toBe("stopped");
    expect(closed.replyProof).toBeUndefined();
    expect(await answers(bot)).toHaveLength(0);
    return;
  }
  expect(closed.result).toBe("signed-in");
  if (entry === "card") {
    expect(await answers(bot)).toHaveLength(0);
    const verified = await api("/api/engine-signin-probe", { ...confirm, replyProof: closed.replyProof });
    expect.soft(verified).toEqual({ authenticated: true, notice: "Your message was not sent again." });
    expect.soft(await api("/api/engine-signin-probe", { ...confirm, replyProof: closed.replyProof })).toMatchObject({ authenticated: null, notice: "Your message was not sent again." });
  }
  const waiting = await lines(bot);
  expect(waiting.filter(row => row.tool?.name === "Your message was not sent again.")).toHaveLength(1);
  expect(waiting.filter(row => row.role === "user")).toHaveLength(1);
  expect.soft(await answers(bot)).toHaveLength(0);
  const original = waiting.find(row => row.id === bot.messageId)!;
  await api("/api/bots/" + bot.id + "/messages/" + bot.messageId + "/edit", { threadId: bot.threadId, text: original.text });
  await expect.poll(async () => (await answers(bot)).length, { timeout: 10000 }).toBe(1);
  expect((await lines(bot)).filter(row => row.role === "user").map(row => row.text)).toEqual([original.text, original.text]);
}, 60000);

it("an account without proof of a plan cannot resume a waiting message", async () => {
  const bot = await stopped("unproven");
  unlinkSync(join(fixture.info.dataDir, "unproven"));
  const body = { instanceId: "unproven", signedIn: true, threadId: bot.threadId, botId: bot.id, messageId: bot.messageId };
  const response = await request("/api/engine-signin-probe", body);
  expect(await response.json()).toEqual({ authenticated: true, notice: "Your message was not sent again." });
  await new Promise(resolve => setTimeout(resolve, 500));
  expect((await lines(bot)).some(m => m.text === "Hello from late")).toBe(false);
}, 30000);

it("a confirmed card login resumes its own message once", async () => {
  const bot = await stopped("login");
  unlinkSync(join(fixture.info.dataDir, "login"));
  const body = { instanceId: "login", signedIn: true, threadId: bot.threadId, botId: bot.id, messageId: bot.messageId };
  const accepted = await request("/api/engine-signin-probe", body);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ authenticated: true, resumed: true });
  expect((await request("/api/engine-signin-probe", body)).status).toBe(409);
  await expect.poll(async () => (await lines(bot)).filter(m => m.text === "Hello from late").length, { timeout: 10000 }).toBe(1);
  const before = calls.length;
  const move = await press(bot);
  expect(move.status).toBe(200);
  expect(await move.json()).toMatchObject({ bot: { modelSelection: { model: "flux-auto" } }, notice: expect.stringContaining("not sent again") });
  expect((await press(bot)).status).toBe(409);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(await answers(bot)).toHaveLength(0);
  expect(calls).toHaveLength(before);
}, 30000);

it.each(["worked", "expired"])("a %s card confirms login without resending", async kind => {
  const marker = join(fixture.info.dataDir, "expired");
  if (kind === "expired") writeFileSync(marker, "");
  const instanceId = kind === "worked" ? "worked" : "login";
  const bot = await stopped(instanceId);
  if (kind === "expired") unlinkSync(marker);
  unlinkSync(join(fixture.info.dataDir, instanceId));
  const body = { instanceId, signedIn: true, threadId: bot.threadId, botId: bot.id, messageId: bot.messageId };
  const response = await request("/api/engine-signin-probe", body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ authenticated: true, notice: "Your message was not sent again." });
  await new Promise(resolve => setTimeout(resolve, 500));
  expect((await lines(bot)).some(m => m.text === "Hello from late")).toBe(false);
}, 30000);

it.each(["worked", "expired", "legacy"])("a %s card moves without resending", async kind => {
  const marker = join(fixture.info.dataDir, "expired");
  if (kind === "expired") writeFileSync(marker, "");
  const bot = await stopped(kind === "worked" ? "worked" : "blocked");
  if (kind === "expired") unlinkSync(marker);
  const before = calls.length;
  if (kind === "worked") expect((await press({ ...bot, messageId: "another-line" })).status).toBe(409);
  const response = await press(kind === "legacy" ? { ...bot, messageId: undefined } : bot);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    bot: { modelSelection: { instanceId: "fuigo", model: "flux-auto" } },
    notice: "Scout now uses Fuigo on Flux. Your message was not sent again.",
  });
  expect((await press(bot)).status).toBe(409);
  expect(await answers(bot)).toHaveLength(0);
  await crash();
  expect(await answers(bot)).toHaveLength(0);
  expect(calls).toHaveLength(before);
}, 30000);

it("a failed resend reports the committed move", async () => {
  const bot = await stopped("blocked");
  const marker = join(fixture.info.dataDir, "refuse-resend");
  writeFileSync(marker, "");
  const before = calls.length;
  try {
    const response = await press(bot);
    expect(await response.json()).toMatchObject({
      bot: { modelSelection: { instanceId: "fuigo", model: "flux-auto" } },
      notice: "Scout now uses Fuigo on Flux. Check the conversation before sending again.",
    });
    expect(response.status).toBe(200);
    expect((await press(bot)).status).toBe(409);
    expect(await answers(bot)).toHaveLength(0);
    expect(calls).toHaveLength(before);
  } finally { unlinkSync(marker); }
}, 30000);

function resends(bot: Chat) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT seq FROM owner_sends WHERE thread_id=? AND send_id=?").all(bot.threadId, "signin-resume:" + bot.messageId);
  } finally { db.close(); }
}

it("an own gateway cannot receive an instant choice", async () => {
  const marker = join(fixture.info.dataDir, "own-gateway");
  writeFileSync(marker, "");
  try {
    await crash();
    const bot = await stopped("blocked");
    const response = await press(bot);
    expect(resends(bot)).toHaveLength(0);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "fuigo_unavailable", ownGateway: true });
    expect(await answers(bot)).toHaveLength(0);
  } finally { unlinkSync(marker); await crash(); }
}, 60000);

it.each([true, false])("unknown billing waits for Send, scoped = %s", async scoped => {
  const bot = await stopped("unknown");
  unlinkSync(join(fixture.info.dataDir, "unknown"));
  const result = await api("/api/engine-signin-probe", { instanceId: "unknown", signedIn: true,
    ...(scoped && { botId: bot.id, threadId: bot.threadId, messageId: bot.messageId }) });
  expect(resends(bot)).toHaveLength(0);
  expect((await lines(bot)).filter(m => m.text === "Hello from late")).toHaveLength(0);
  expect(result).toMatchObject({ authenticated: true, ...(scoped && { notice: expect.any(String) }) });
}, 30000);

it.each(["default", "expired sibling", "named chat"])("Inbox only sends a named chat's waiting message: %s", async scope => {
  const pinned = scope === "named chat";
  const expired = join(fixture.info.dataDir, "expired");
  if (scope === "expired sibling") writeFileSync(expired, "");
  const bot = await stopped("blocked");
  const path = "/api/bots/" + bot.id;
  let other: Chat | undefined;
  if (scope === "expired sibling") {
    unlinkSync(expired);
    const { task } = await api<{ task: { threadId: string } }>(path + "/tasks", { title: "Other chat" });
    const chat = { id: bot.id, threadId: task.threadId };
    await api(path + "/messages", { threadId: chat.threadId, text: "Other request" });
    await expect.poll(async () => (await lines(chat)).some(m => m.tool?.authRequired), { timeout: 10000 }).toBe(true);
    other = { ...chat, messageId: (await lines(chat)).find(m => m.role === "user")!.id };
  }
  if (pinned) {
    await api(path + "/tasks/" + bot.threadId, { modelSelection: { instanceId: "blocked", model: "late-1" } }, "PATCH");
    await api(path + "/messages", { threadId: bot.threadId, text: "Pinned request" });
    await expect.poll(async () => (await lines(bot)).filter(m => m.tool?.authRequired).length, { timeout: 10000 }).toBe(2);
    bot.messageId = (await lines(bot)).find(m => m.text === "Pinned request")!.id;
  }
  await crash();
  const setup = await api<{signedOutAgents: { id: string; usedBy: { id: string; threadId?: string; messageId?: string }[] }[]}>("/api/setup?peek=1");
  const row = setup.signedOutAgents.find(a => a.id === "blocked")?.usedBy.find(u => u.id === bot.id && u.threadId === (pinned ? bot.threadId : undefined));
  expect(row).toBeDefined();
  const roster = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).find((b: Chat) => b.id === bot.id);
  const body = { inboxInstanceId: "blocked", engineRev: roster().engineRev ?? 0, fluxAuto: true, threadId: row?.threadId, messageId: row?.messageId };
  if (!pinned) {
    expect.soft(row?.messageId).toBeUndefined();
    const forged = await request(path + "/use-fuigo", { ...body, messageId: (other ?? bot).messageId });
    expect.soft(forged.status).toBe(409);
    expect(await forged.json()).toMatchObject({ code: "stale" });
    expect(roster().modelSelection.instanceId).toBe("blocked");
  }
  const presses = await Promise.all([request(path + "/use-fuigo", body), request(path + "/use-fuigo", body)]);
  expect(resends(bot)).toHaveLength(pinned ? 1 : 0);
  expect(row?.messageId).toBe(pinned ? bot.messageId : undefined);
  expect(presses.map(r => r.status).sort()).toEqual([200, 409]);
  expect(roster().modelSelection.instanceId).toBe(pinned ? "blocked" : "fuigo");
  await expect.poll(async () => (await answers(bot)).length, { timeout: 15000 }).toBe(pinned ? 1 : 0);
  expect((await lines(bot)).filter(m => m.role === "user")).toHaveLength(pinned ? 2 : 1);
  if (other) {
    expect(resends(other)).toHaveLength(0);
    expect(await answers(other)).toHaveLength(0);
    expect((await lines(other)).filter(m => m.role === "user").map(m => m.text)).toEqual(["Other request"]);
  }
}, 60000);

it("a gateway change during the move stops the prompt at launch", async () => {
  const marker = join(fixture.info.dataDir, "change-route");
  writeFileSync(marker, "");
  try {
    await crash();
    const bot = await stopped("blocked");
    const seen = new Set((await lines(bot)).map(m => m.id));
    expect((await press(bot)).status).toBe(200);
    await expect.poll(async () => (await lines(bot)).some(m => !seen.has(m.id) && m.role === "bot" && (m.tool?.ok === false || m.kind === "text")), { timeout: 15000 }).toBe(true);
    expect(await answers(bot)).toHaveLength(0);
  } finally { unlinkSync(marker); await crash(); }
}, 60000);

it("an Inbox press cannot spend a newer line", async () => {
  const bot = await stopped("blocked");
  const path = "/api/bots/" + bot.id;
  await api(path + "/messages", { threadId: bot.threadId, text: "Later request" });
  await expect.poll(async () => (await lines(bot)).filter(m => m.tool?.authRequired).length, { timeout: 10000 }).toBe(2);
  const stale = await request(path + "/use-fuigo", { inboxInstanceId: "blocked", engineRev: bot.engineRev ?? 0, fluxAuto: true, messageId: bot.messageId });
  expect(stale.status).toBe(409);
  expect(resends(bot)).toHaveLength(0);
  expect(await answers(bot)).toHaveLength(0);
}, 30000);

it.each(["offer", "Inbox", "card", "login", "queue"])("an abandoned edit stays private at %s", async site => {
  const bot = await stopped("blocked");
  const path = "/api/bots/" + bot.id;
  const { threadId, messageId } = bot;
  const edit = await api<{message: {id: string}}>(path + "/messages/" + messageId + "/edit", { threadId, text: "Revised request" });
  await expect.poll(async () => (await lines(bot)).some(m => m.tool?.sourceMessageId === edit.message.id), { timeout: 10000 }).toBe(true);
  bot.messageId = edit.message.id;
  const switchBack = () => api(path + "/active-branch", { threadId, messageId });
  if (site === "queue") {
    const gate = join(fixture.info.dataDir, "hold-line");
    writeFileSync(gate, "");
    try {
      expect((await press(bot)).status).toBe(200);
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "line-held"))).toBe(true);
      await switchBack();
    } finally { unlinkSync(gate); }
    const result = join(fixture.info.dataDir, "line-result");
    await expect.poll(() => existsSync(result)).toBe(true);
    expect(readFileSync(result, "utf8")).toBe("failed");
    expect(await answers(bot)).toHaveLength(0);
    return;
  }
  await switchBack();
  if (site === "offer") {
    const setup = await api<{signedOutAgents: { id: string; usedBy: { id: string; messageId?: string }[] }[]}>("/api/setup?peek=1");
    const row = setup.signedOutAgents.find(a => a.id === "blocked")?.usedBy.find(u => u.id === bot.id);
    expect(row).toBeDefined();
    expect(row?.messageId).not.toBe(edit.message.id);
    return;
  }
  if (site === "login") unlinkSync(join(fixture.info.dataDir, "blocked"));
  const response = site === "login" ? await request("/api/engine-signin-probe", { instanceId: "blocked", signedIn: true, botId: bot.id, threadId, messageId: bot.messageId })
    : site === "card" ? await press(bot) : await request(path + "/use-fuigo", { inboxInstanceId: "blocked", fluxAuto: true, engineRev: bot.engineRev ?? 0, messageId: bot.messageId });
  expect(resends(bot)).toHaveLength(0);
  expect(response.status).toBe(409);
}, 30000);

it.each([false, true])("a delayed picker save respects the newer model, thread = %s", async thread => {
  const { bot } = await api<{bot: Chat}>("/api/bots", { name: "Scout", modelSelection: { instanceId: "blocked", model: "late-1" } });
  const path = "/api/bots/" + bot.id + (thread ? "/tasks/" + bot.threadId : "");
  const save = (instanceId: string, ifEngineRev?: number) => request(path, {
    ...(!thread && { settingsScope: "defaults" }), ifEngineRev, modelSelection: { instanceId, model: instanceId === "fuigo" ? "flux-auto" : "late-1" },
  }, "PATCH");
  const original = bot.engineRev ?? 0;
  expect((await save("login")).ok).toBe(true);
  const stale = await save("fuigo", original);
  expect(stale.status).toBe(409);
  const roster = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).find((b: Chat) => b.id === bot.id);
  const choice = () => (thread ? roster().tasks.find((task: Chat) => task.threadId === bot.threadId) : roster()).modelSelection.instanceId;
  expect(choice()).toBe("login");
  expect((await save("fuigo", roster().engineRev)).ok).toBe(true);
  expect(choice()).toBe("fuigo");
});

function overlappingLogin(held = false) {
  const results: string[] = [], replies: string[] = [], reasons: string[] = [];
  const sender = { send: (_: string, value: { result?: string; message?: string }) => {
    if (value.result) results.push(value.result);
    if (value.message) reasons.push(value.message);
  } };
  const runner = createLocalEngineLogin({
    api: async (path, body) => {
      const answer = await api<{ result?: string }>(path, body);
      if (path.endsWith("recipe")) Object.assign(answer, { kind: "terminal", argv: ["fixture"] });
      if (answer.result) replies.push(answer.result);
      return { status: 200, body: answer };
    },
    spawn: () => { throw Error("unexpected launch"); }, killTree() {},
    launchTerminal: async () => ({ ok: true, supervisor: { alive: () => held, stop: async () => {} } }),
    limits: { supervisorPollMs: 20 },
  });
  return { runner, sender, results, replies, reasons };
}

it.each(["start", "stop"])("an ordinary check loses its result at login %s", async edge => {
  const instanceId = "overlap-" + edge;
  const { runner, sender } = overlappingLogin(true);
  const begin = () => runner.openTerminal({ sender, instanceId });
  const start = edge === "stop" ? await begin() : undefined;
  if (start && !start.ok) throw Error(start.code);
  const previous = api("/api/engine-setup-check", { instanceId });
  try {
    await expect.poll(() => existsSync(join(fixture.info.dataDir, instanceId + "-checking"))).toBe(true);
    if (start?.ok) expect(await runner.stop({ sender, id: start.id })).toEqual({ ok: true });
    else expect(await begin()).toMatchObject({ ok: true });
  } finally { writeFileSync(join(fixture.info.dataDir, instanceId + "-release"), ""); }
  expect(await previous).toMatchObject({ result: "refused" });
  await runner.shutdown();
});

it("a second login gets its own refusal after Cancel even when the first reply succeeds late", async () => {
  const instanceId = "overlap";
  const bot = await stopped(instanceId);
  unlinkSync(join(fixture.info.dataDir, instanceId));
  const { runner, sender, results, replies, reasons } = overlappingLogin();
  const first = await runner.openTerminal({ sender, instanceId });
  if (!first.ok) throw Error(first.code);
  try {
    await expect.poll(() => existsSync(join(fixture.info.dataDir, instanceId + "-checking"))).toBe(true);
    expect(await runner.stop({ sender, id: first.id })).toEqual({ ok: true });
    expect(await runner.openTerminal({ sender, instanceId })).toMatchObject({ ok: true });
    await expect.poll(() => results).toEqual(["stopped", "not-finished"]);
  } finally { writeFileSync(join(fixture.info.dataDir, instanceId + "-release"), ""); }
  await runner.shutdown();
  expect(replies).toEqual(["refused", "refused"]);
  expect(reasons).toEqual(["Update the engine to continue."]);
  expect(resends(bot)).toHaveLength(0);
  expect(await answers(bot)).toHaveLength(0);
});

it.each([false, true])("a second desktop chat finishes once (change %s)", async change => {
  const path = (file: string) => join(fixture.info.dataDir, file);
  const calls = () => readFileSync(path("account.log"), "utf8").trim().split("\n").length;
  for (const file of ["account.other", "account.next"]) if (existsSync(path(file))) unlinkSync(path(file));
  const bot = await stopped("account");
  const before = calls();
  unlinkSync(path("account"));
  if (change) writeFileSync(path("account.next"), "");
  expect(await api("/api/engine-signin-probe", { instanceId: "account", signedIn: true, botId: bot.id, threadId: bot.threadId, messageId: bot.messageId })).toMatchObject({ resumed: true });
  await expect.poll(() => change ? existsSync(path("account.other")) : calls() > before, { timeout: 20000 }).toBe(true);
  await expect.poll(async () => (await api<any>("/api/bots?messages=0")).bots.find((b: Chat) => b.id === bot.id)?.busy, { timeout: 20000 }).toBe(false);
  expect(calls() - before).toBe(change ? 0 : 1);
  expect((await lines(bot)).filter(m => m.role === "user").map(m => m.id)).toEqual([bot.messageId]);
}, 60000);

it("the desktop picker keeps the question available for one retry", async () => {
  const path = (file: string) => join(fixture.info.dataDir, file);
  for (const file of ["account.other", "account.next", "login"]) if (existsSync(path(file))) unlinkSync(path(file));
  const bot = await stopped("account");
  const { threadId, messageId } = bot;
  const chat = "/api/bots/" + bot.id;
  const calls = (file: string) => readFileSync(path(file), "utf8").split("\n").filter(Boolean).length;
  const before = calls("account.log");
  writeFileSync(path("login.log"), "");
  unlinkSync(path("account"));
  writeFileSync(path("account.hold"), "");
  try {
    expect(await api("/api/engine-signin-probe", { instanceId: "account", signedIn: true, botId: bot.id, threadId, messageId })).toMatchObject({ resumed: true });
    await expect.poll(() => existsSync(path("account.waiting"))).toBe(true);
    await api(chat + "/tasks/" + threadId, { modelSelection: { instanceId: "login", model: "late-1" } }, "PATCH");
  } finally { unlinkSync(path("account.hold")); }
  const sent = () => [calls("account.log") - before, calls("login.log")];
  const held = async () => (await lines(bot)).some(m => m.tool?.name?.includes("Murage didn't send your message again"));
  await expect.poll(async () => sent().some(Boolean) || await held(), { timeout: 20000 }).toBe(true);
  expect(sent()).toEqual([0, 0]);
  expect(await held()).toBe(true);
  expect((await lines(bot)).filter(m => m.role === "user").map(m => m.id)).toEqual([messageId]);
  await api(chat + "/messages/" + messageId + "/edit", { threadId, text: "Send one fixture answer" });
  await expect.poll(async () => (await lines(bot)).filter(m => m.text === "Hello from late").length, { timeout: 10000 }).toBe(1);
  expect(sent()).toEqual([0, 1]);
}, 60000);
