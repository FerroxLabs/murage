// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs through the real Fuigo driver. With the packaged engine, count actual model requests at a loopback Flux stand-in.
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cpSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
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
    import { readFileSync, writeFileSync } from 'node:fs';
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
        .replace(dispatch, dispatch+' if (instance.instanceId === "guard") throw new SignInRequiredError("Sign in", "codex", bot.id);')
        .replace(move, 'if (existsSync(join(process.env.MURAGE_DATA_DIR!, "disk-full"))) throw Object.assign(new Error("disk full"), {code:"ENOSPC"}); const result = ((value) => {if (existsSync(join(process.env.MURAGE_DATA_DIR!, "exit-after-move"))) process.exit(79); return value;})(store.casEngineMove(record.id,')
        .replace('gen, selection), ownerThreadId });', 'gen, selection), ownerThreadId }));')};
    }});
    const file = join(dir,'config.json'), cfg = JSON.parse(readFileSync(file,'utf8'));
    process.env.FLUX_API_KEY = ['sk','flux','f'.repeat(42)].join('-');
    const { BUILT_IN_DRIVERS } = await import(${moduleUrl("drivers/builtIn.ts")});
    const { makeLateTerminalDriver } = await import(${moduleUrl("testing/fake-late-terminal-driver.ts")});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    for (const id of ['blocked','worked','login','guard','missing']) cfg.instances[id] = {driver:'fakeLateTerminal',displayName:id,
      environment:{FAKE_LATE_SIGNED_OUT:join(dir,id), ...(id==='worked'?{FAKE_LATE_SIGNED_OUT_AFTER:'text'}:{})}};
    const {customAcpSupport} = await import(${moduleUrl("drivers/acp/custom.ts")});
    customAcpSupport.fluxReach = () => 'elsewhere';
    cfg.instances.absent = { driver:'customAcp', displayName:'Absent', config:{ cli:join(dir,'no-such-program') } };
    for (const instance of Object.values(cfg.instances)) if (instance.driver === 'fuigoAgent') instance.enabled = false;
    cfg.instances.fuigo = {driver:'fuigoAgent', displayName:'Fuigo',config:{cli:${JSON.stringify(cli)}},
      environment:{FUIGO_API_BASE_URL:${JSON.stringify(flux)},FUIGO_MODELS_BASE_URL:${JSON.stringify(flux)},FAKE_ACP_MODELS:'flux-auto,flux-fast',FAKE_ACP_MCP_READY:'1'}};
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
const lines = async (bot: Chat) => (await api<{ messages: { id: string; role: string; kind: string; text?: string; tool?: { sourceMessageId?: string; setup?: boolean; authRequired?: boolean; providerError?: unknown } }[] }>("/api/threads/" + bot.threadId + "/messages?limit=100")).messages;
const answers = async (bot: Chat) => (await lines(bot)).filter(m => m.role === "bot" && m.kind === "text" && m.text?.includes(binary ? "Fixture Flux reply" : "hello from fake acp"));
async function stopped(instanceId: string) {
  writeFileSync(join(fixture.info.dataDir, instanceId), "");
  const { bot } = await api<{bot: Chat}>("/api/bots", { name: "Scout", modelSelection: { instanceId, model: instanceId === "absent" ? "agent-default" : "late-1" } });
  await api("/api/bots/" + bot.id, { computer: "off", browser: false, composio: false }, "PATCH");
  await api("/api/bots/" + bot.id + "/messages", { threadId: bot.threadId, text: "Send one fixture answer" });
  await expect.poll(async () => (await lines(bot)).some(m => m.tool?.authRequired || (["missing", "absent"].includes(instanceId) && m.tool?.setup) || (instanceId === "guard" && m.tool?.providerError)), { timeout: 20000 }).toBe(true);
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

it("a confirmed card login resumes its own message once", async () => {
  const bot = await stopped("login");
  unlinkSync(join(fixture.info.dataDir, "login"));
  const body = { instanceId: "login", signedIn: true, threadId: bot.threadId, botId: bot.id, messageId: bot.messageId };
  expect((await request("/api/engine-signin-probe", body)).status).toBe(200);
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
