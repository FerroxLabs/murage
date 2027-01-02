// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GROKPLANWAY-1029 on a booted server with the real grokAgent driver over a stand-in CLI: bots on the earlier Grok plan sign-in move to
// Grok's own program after the owner's one press. Nothing moves by itself, a running turn is not cut, no model is swapped, and the
// earlier sign-in is asked to go only when nothing uses it. Fixture accounts only.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fixtureOwnerShellSource } from "./testing/owner-shell-fixture.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (...parts: string[]) => join(fixture.info.dataDir, ...parts);
const api = async (method: string, path: string, body?: unknown, extra = headers) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const EARLIER = "signin-grok";
const old = (model = "grok-4.6", more = {}) => ({ instanceId: "old-r", model, connectionId: EARLIER, ...more });
const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
const bot = async (id: string) => (await bots()).find(each => each.id === id);
const chat = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}/tasks`)).body.tasks.find((task: any) => task.threadId === threadId);
const lines = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter(m => m.text).map(m => `${m.role}: ${m.text}`);
const reading = async () => (await api("GET", "/api/setup?peek=1")).body.grokMove;
const removals = () => existsSync(at("removals")) ? readFileSync(at("removals"), "utf8").split("\n").filter(Boolean).length : 0;
const newBot = async (name: string, modelSelection: unknown) => {
  const made = await api("POST", "/api/bots", { name, modelSelection });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  return made.body.bot as { id: string; threadId: string };
};
let sends = 0;
const send = async (botId: string, threadId: string, text: string) =>
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId: `grok-plan-${++sends}-${Date.now()}-padding` })).status).toBeLessThan(300);
/** Like the desktop's own record of this sign-in: it knows no e-mail address. `email`: a record that does. */
const earlier = async (revision: string | null, state = "connected", email?: string, accountId?: string) => {
  fixture.child.send({ type: "murage:model-signin", entries: revision ? [{ provider: "supergrok", connectionId: EARLIER, revision, state, ...(email ? { email } : {}), ...(accountId ? { accountId } : {}),
    ...(state === "connected" ? { accessToken: "fixture", expiresAt: Date.now() + 86_400_000 } : {}) }] : [] });
  await expect.poll(async () => (await api("GET", "/api/provider-connections")).body.connections.find((c: any) => c.id === EARLIER)?.revision ?? null).toBe(revision);
  if (revision && state === "connected") {
    await api("POST", `/api/provider-connections/${EARLIER}/refresh`);
    await expect.poll(async () => JSON.stringify((await api("GET", `/api/provider-connections/${EARLIER}/catalog`)).body)).toContain("grok-retired");
  }
};
const programSignedIn = (yes: boolean, who: object = {}) => yes
  ? writeFileSync(at("grok", "auth.json"), JSON.stringify({ "https://auth.x.ai::fixture": { key: `fixture-${Math.random()}`, expires_at: "2099-01-01T00:00:00Z", user_id: "owner", email: "owner@example.invalid", ...who } }))
  : rmSync(at("grok", "auth.json"), { force: true });
const WORK = { user_id: "work", email: "work@example.invalid" };
/** What the card shows now, read from Grok's own program. */
const card = async () => (await api("GET", "/api/grok-plan/move")).body.grokMove;
let named = "", programFile: (version: string) => string;
/** The press, for the account the card named last. */
const pressOnce = async (extra = headers) => {
  named = (await card())?.account?.id ?? named;
  return api("POST", "/api/grok-plan/move", { instanceId: "grok", account: named || "nobody" }, extra);
};
/** A busy computer can be too slow to read the sign-in: the server says so, and the person presses again. */
const press = async (extra = headers) => {
  let answer = await pressOnce(extra);
  for (let i = 0; answer.body.code === "unread" && i < 20; i++) { await new Promise(resolve => setTimeout(resolve, 1000)); answer = await pressOnce(extra); }
  return answer;
};

describe.skipIf(process.platform === "win32")("1.0.29 a Grok plan runs through Grok's own program", () => {
  beforeAll(async () => {
    const cli = join(process.cwd(), "server/testing/fake-acp-cli.ts");
    chmodSync(cli, 0o755);
    programFile = (version: string) => `#!/bin/sh\nFAKE_ACP_VERSION='${version}' exec '${process.execPath}' '${cli}' "$@"\n`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');const dataDir=process.env.MURAGE_DATA_DIR;
      ${fixtureOwnerShellSource}
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const { grokAcpSupport } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/acp/grok.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ask-driver.ts")).href)});
      const readCatalog = grokAcpSupport.resolveModels, catalogHold = path.join(dataDir, "catalog-hold");
      grokAcpSupport.resolveModels = async (...args) => {
        if (args[2] && fs.existsSync(catalogHold)) {
          fs.writeFileSync(path.join(dataDir, "catalog-waiting"), "");
          while (fs.existsSync(catalogHold)) await new Promise(resolve => setTimeout(resolve, 20));
        }
        return readCatalog(...args);
      };
      process.parentPort = {
        on: (_, listener) => process.on("message", data => listener({ data })),
        postMessage: message => {
          if (message?.type === "murage:desktop-secret") fs.writeFileSync(path.join(dataDir, "surface"), message.secret, { mode: 0o600 });
          if (message?.type === "murage:model-signin-remove") fs.appendFileSync(path.join(dataDir, "removals"), message.provider + "\\n");
        },
      };
      const realFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => String(input?.url ?? input).includes("api.x.ai/v1/models")
        ? Promise.resolve(Response.json({ data: ["grok-4.6", "grok-4.5", "grok-retired"].map(id => ({ id })) })) : realFetch(input, init);
      const plan = makeAskDriver("codex"), createPlan = plan.create;
      plan.create = async input => { const made = await createPlan(input); made.adapter.capabilities.effortLevels = ["low", "high", "xhigh"]; return made; };
      BUILT_IN_DRIVERS.push(plan);
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for (const dir of ["old","grok"]) fs.mkdirSync(path.join(dataDir,dir),{recursive:true});
      cfg.instances["old-r"]={driver:"codex",displayName:"Earlier engine",environment:{FAKE_ASK_DIR:path.join(dataDir,"old"),CODEX_HOME:path.join(dataDir,"old")}};
      cfg.instances.grok={driver:"grokAgent",displayName:"Grok",environment:{GROK_HOME:path.join(dataDir,"grok"),FAKE_ACP_GROK_MODELS_CACHE:"1",FAKE_ACP_MCP_READY:"1",FAKE_ACP_MCP_LIST:"all:ready"},config:{cli:path.join(dataDir,"grok-cli")}};
      fs.writeFileSync(path.join(dataDir,"grok-cli"),${JSON.stringify(programFile("grok 1.0.122"))},{mode:0o755});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": readFileSync(at("surface"), "utf8") };
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("nothing moves without the press, and the press needs Grok's own sign-in and the owner's computer", async () => {
    await earlier("first");
    const one = await newBot("Ada", old());
    programSignedIn(false);
    expect(await reading()).toMatchObject({ instanceId: "grok", pressed: false, users: [{ id: one.id, name: "Ada" }] });
    expect(await press()).toMatchObject({ status: 409, body: { code: "signed_out" } });
    expect((await press({ "x-murage-surface": "phone" } as any)).status).toBeGreaterThanOrEqual(400);
    mkdirSync(at("grok", "auth.json"));
    expect(await pressOnce(), "a sign-in that cannot be read is not called signed out").toMatchObject({ status: 409, body: { code: "unread" } });
    rmSync(at("grok", "auth.json"), { recursive: true });
    programSignedIn(true);
    await expect.poll(async () => (await reading()).account?.name, { timeout: 20_000, message: "Needs you names the account too" }).toBe("owner@example.invalid");
    expect((await card()).earlier, "the earlier sign-in's account is not known, and nothing claims it is the same").toBeUndefined();
    expect((await card()).account.same).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 6500)); // longer than one round of the move
    expect((await bot(one.id)).modelSelection).toMatchObject(old());
    expect(removals()).toBe(0);
    expect((await api("DELETE", `/api/bots/${one.id}`)).status).toBeLessThan(300);
  }, 60_000);

  it("after the press every bot keeps its chat and model on Grok's own program, a running turn ends first, and the earlier sign-in goes last", async () => {
    programSignedIn(true);
    const idle = await newBot("Idle", old("grok-4.6", { effort: "xhigh" }));
    const own = (await api("POST", `/api/bots/${idle.id}/tasks`, { title: "Second chat" })).body, ownThread = (own.task ?? own).threadId as string;
    expect((await api("PATCH", `/api/bots/${idle.id}/tasks/${ownThread}`, { modelSelection: old("grok-4.5") })).status).toBe(200);
    await send(idle.id, idle.threadId, "remember the heron");
    await expect.poll(() => lines(idle.threadId), { timeout: 20_000 }).toContain("bot: Ask reply");
    await expect.poll(async () => (await bot(idle.id)).busy, { timeout: 20_000 }).toBe(false);
    const other = await newBot("Other model", old("grok-retired"));
    const mixed = await newBot("Mixed", old());
    const mixedChat = (await api("POST", `/api/bots/${mixed.id}/tasks`, { title: "Own model" })).body, mixedThread = (mixedChat.task ?? mixedChat).threadId as string;
    expect((await api("PATCH", `/api/bots/${mixed.id}/tasks/${mixedThread}`, { modelSelection: old("grok-retired") })).status).toBe(200);
    const running = await newBot("Running", old());
    writeFileSync(at("old", "hold"), "");
    await send(running.id, running.threadId, "a long answer");
    await expect.poll(() => existsSync(at("old", "live")), { timeout: 20_000 }).toBe(true);

    const pressed = await press();
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
    expect(pressed.body.grokMove).toMatchObject({ pressed: true });
    expect(pressed.body.grokMove.users).toHaveLength(3);
    expect(pressed.body.grokMove.users).toEqual(expect.arrayContaining([{ id: other.id, name: "Other model", otherModel: true }, { id: running.id, name: "Running" },
      { id: mixed.id, name: "Mixed", otherModel: true, threadId: mixedThread }]));
    expect((await bot(idle.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6", effort: "high" }); // the nearest level Grok's own program has
    expect((await chat(idle.id, ownThread)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.5" });
    // a running turn is not cut, and a model Grok's own program does not have is never swapped
    await new Promise(resolve => setTimeout(resolve, 6500));
    expect((await bot(running.id)).busy).toBe(true);
    expect((await bot(running.id)).modelSelection).toMatchObject(old());
    expect((await bot(other.id)).modelSelection).toMatchObject(old("grok-retired"));
    expect((await bot(mixed.id)).modelSelection, "nothing of this bot changes until the owner chooses").toMatchObject(old());
    writeFileSync(at("old", "release"), "");
    await expect.poll(() => lines(running.threadId), { timeout: 20_000 }).toContain("bot: Ask reply");
    await expect.poll(async () => (await bot(running.id)).modelSelection, { timeout: 20_000 }).toEqual({ instanceId: "grok", model: "grok-4.6" });

    // the chat goes on where it was, on Grok's own program
    expect(await lines(idle.threadId)).toEqual(expect.arrayContaining(["user: remember the heron", "bot: Ask reply"]));
    const before = (await lines(idle.threadId)).length;
    await send(idle.id, idle.threadId, "go on");
    await expect.poll(async () => (await lines(idle.threadId)).slice(before + 1).some(line => line.startsWith("bot: ")), { timeout: 30_000 }).toBe(true);
    expect(readFileSync(at("old", "dump.jsonl"), "utf8")).not.toContain("go on");

    // one bot still uses the earlier sign-in, so it stays; the owner's own choice of a model ends that
    expect(removals()).toBe(0);
    expect((await api("PATCH", `/api/bots/${mixed.id}/tasks/${mixedThread}`, { modelSelection: { instanceId: "grok", model: "grok-4.5" } })).status).toBe(200);
    await expect.poll(async () => (await bot(mixed.id)).modelSelection, { timeout: 20_000 }).toEqual({ instanceId: "grok", model: "grok-4.6" });
    expect((await api("PATCH", `/api/bots/${other.id}`, { modelSelection: { instanceId: "grok", model: "grok-4.5" } })).status).toBe(200);
    await expect.poll(removals, { timeout: 20_000 }).toBeGreaterThan(0);
    await earlier(null);
    await expect.poll(() => existsSync(at("grok-plan-move.json")), { timeout: 20_000 }).toBe(false);
    expect(await reading()).toBeUndefined();
  }, 150_000);

  it("the press is for the account the card named: another account in Grok's own program moves nothing and is asked about", async () => {
    await earlier("accounts", "connected", "owner@example.invalid");
    rmSync(at("removals"), { force: true });
    programSignedIn(true);
    const busyBot = await newBot("Busy", old());
    for (const file of ["hold", "release", "live"]) rmSync(at("old", file), { force: true });
    writeFileSync(at("old", "hold"), "");
    await send(busyBot.id, busyBot.threadId, "a long answer");
    await expect.poll(() => existsSync(at("old", "live")), { timeout: 20_000 }).toBe(true);
    expect(await card()).toMatchObject({ pressed: false, earlier: "owner@example.invalid", account: { name: "owner@example.invalid", same: true } });
    expect((await press()).status).toBe(200);
    // a renewed token is the same account
    programSignedIn(true);
    expect(await card()).toMatchObject({ pressed: true });
    programSignedIn(true, WORK);
    expect(await card()).toMatchObject({ pressed: false, account: { name: "work@example.invalid", same: false } });
    writeFileSync(at("old", "release"), "");
    await expect.poll(async () => (await bot(busyBot.id)).busy, { timeout: 20_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 6500));
    expect((await bot(busyBot.id)).modelSelection).toMatchObject(old());
    expect(removals()).toBe(0);
    // a card that still names the first account is refused; a team of the same person is another payer too
    const first = named;
    expect(await api("POST", "/api/grok-plan/move", { instanceId: "grok", account: first })).toMatchObject({ status: 409, body: { code: "other_account" } });
    programSignedIn(true, { principal_type: "Team", principal_id: "t", team_id: "t", team_name: "Studio" });
    expect((await card()).account).toMatchObject({ name: "owner@example.invalid (Studio)", same: false });
    programSignedIn(true, WORK);
    expect((await press()).status).toBe(200);
    expect((await bot(busyBot.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6" });
    expect((await api("DELETE", `/api/bots/${busyBot.id}`)).status).toBeLessThan(300);
    await earlier(null);
    await expect.poll(() => existsSync(at("grok-plan-move.json")), { timeout: 20_000 }).toBe(false);
  }, 120_000);

  it("Not now ends a yes that still waited: after a restart and a new sign-in to the same account nothing moves, and Settings keeps the card", async () => {
    await earlier("ended");
    rmSync(at("removals"), { force: true });
    programSignedIn(true);
    const one = await newBot("Ada", old());
    for (const file of ["hold", "release", "live"]) rmSync(at("old", file), { force: true });
    writeFileSync(at("old", "hold"), "");
    await send(one.id, one.threadId, "a long answer");
    await expect.poll(() => existsSync(at("old", "live")), { timeout: 20_000 }).toBe(true);
    expect((await press()).status).toBe(200);
    expect(await card()).toMatchObject({ pressed: true });
    programSignedIn(false);
    expect(await card()).toMatchObject({ pressed: false, later: false });
    expect((await api("POST", "/api/grok-plan/move", { later: true })).status).toBe(200);
    writeFileSync(at("old", "release"), "");
    await expect.poll(async () => (await bot(one.id)).busy, { timeout: 20_000 }).toBe(false);
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": readFileSync(at("surface"), "utf8") };
    await earlier("ended");
    programSignedIn(true);
    await expect.poll(async () => (await card())?.account?.name, { timeout: 20_000 }).toBe("owner@example.invalid");
    await new Promise(resolve => setTimeout(resolve, 11_000)); // two rounds of the move
    expect((await bot(one.id)).modelSelection).toMatchObject(old());
    expect(removals()).toBe(0);
    expect(await card()).toMatchObject({ pressed: false, later: true, users: [{ id: one.id, name: "Ada" }] });
    expect((await api("DELETE", `/api/bots/${one.id}`)).status).toBeLessThan(300);
  }, 180_000);

  it.each(["Not now", "new bot", "new chat"])("a slow model list honors %s arriving during the move press", async change => {
    await earlier(`slow-${change}`);
    programSignedIn(true);
    const one = await newBot("Named", old());
    const account = (await card()).account.id;
    const before = removals();
    rmSync(at("catalog-waiting"), { force: true });
    writeFileSync(at("catalog-hold"), "");
    let completed: Awaited<ReturnType<typeof api>> | undefined;
    const answer = api("POST", "/api/grok-plan/move", { instanceId: "grok", account }).then(response => completed = response);
    let added: { id: string } | undefined, threadId: string | undefined;
    try {
      await expect.poll(() => completed ?? existsSync(at("catalog-waiting")), { timeout: 20_000 }).toBe(true);
      if (change === "Not now") {
        expect((await api("POST", "/api/grok-plan/move", { later: true })).status).toBe(200);
      } else if (change === "new bot") {
        added = await newBot("Added", old());
      } else {
        const made = (await api("POST", `/api/bots/${one.id}/tasks`, { title: "Added" })).body;
        threadId = (made.task ?? made).threadId as string;
        expect((await api("PATCH", `/api/bots/${one.id}/tasks/${threadId}`, { modelSelection: old("grok-4.5") })).status).toBe(200);
      }
    } finally { rmSync(at("catalog-hold"), { force: true }); await answer; }
    if (change === "Not now") {
      expect((await bot(one.id)).modelSelection).toMatchObject(old());
      expect(existsSync(at("grok-plan-move.json"))).toBe(false);
      expect(removals()).toBe(before);
      expect(await card()).toMatchObject({ pressed: false, later: true });
      await fixture.restart();
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": readFileSync(at("surface"), "utf8") };
      await earlier(`slow-${change}`);
      await new Promise(resolve => setTimeout(resolve, 5500)); // one scheduled move
      expect((await bot(one.id)).modelSelection).toMatchObject(old());
      expect(existsSync(at("grok-plan-move.json"))).toBe(false);
      expect(removals()).toBe(before);
      expect(await card()).toMatchObject({ pressed: false, later: true });
    } else if (added) {
      expect((await bot(added.id)).modelSelection).toMatchObject(old());
      expect((await bot(one.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6" });
      expect(await card()).toMatchObject({ pressed: false, users: [{ id: added.id }] });
      expect((await api("DELETE", `/api/bots/${added.id}`)).status).toBeLessThan(300);
    } else {
      expect((await chat(one.id, threadId!)).modelSelection).toMatchObject(old("grok-4.5"));
      expect(await card()).toMatchObject({ pressed: false, users: [{ id: one.id }] });
    }
    expect((await api("DELETE", `/api/bots/${one.id}`)).status).toBeLessThan(300);
  }, 60_000);

  it("Not now changes nothing and keeps the card in Settings; a bot that moved reads a web page with Murage's own reading, in full", async () => {
    await earlier("later");
    programSignedIn(true);
    const one = await newBot("Reader", old());
    expect((await api("POST", "/api/grok-plan/move", { later: true }, { "x-murage-surface": "phone" } as any)).status).toBeGreaterThanOrEqual(400);
    expect(await card()).toMatchObject({ later: false });
    expect((await api("POST", "/api/grok-plan/move", { later: true })).status).toBe(200);
    expect(await card()).toMatchObject({ later: true, pressed: false, users: [{ id: one.id, name: "Reader" }] });
    expect(await reading()).toMatchObject({ later: true });
    expect((await bot(one.id)).modelSelection).toMatchObject(old());
    await earlier("later", "needs-sign-in");
    expect((await card()).later, "asked again once the earlier sign-in stops working").toBeUndefined();
    await earlier("later");

    expect((await press()).status).toBe(200);
    expect((await bot(one.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6" });
    const rows = Array.from({ length: 600 }, (_, row) => `<p>Order ${row} of the heron shop</p>`).join("");
    let visits = 0;
    const site = createServer((_, res) => { visits++; res.setHeader("content-type", "text/html"); res.end(`<html><body>${rows}<p>The last line</p></body></html>`); });
    await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
    try {
      await send(one.id, one.threadId, `Read this page\n__fixture_web_read__:http://127.0.0.1:${(site.address() as AddressInfo).port}/sales`);
      const read = () => readdirSync(fixture.info.dataDir, { recursive: true, encoding: "utf8" }).find(file => file.endsWith("reconstructed.txt"));
      await expect.poll(read, { timeout: 60_000 }).toBeTruthy();
      const text = readFileSync(at(read()!), "utf8");
      expect(text).toContain("Order 0 of the heron shop");
      expect(text, "the end of a long page is there too").toContain("The last line");
      expect(visits).toBeGreaterThan(0);
      await expect.poll(async () => (await bot(one.id)).busy, { timeout: 30_000 }).toBe(false);
    } finally { site.closeAllConnections(); await new Promise(resolve => site.close(resolve)); }
    expect((await api("DELETE", `/api/bots/${one.id}`)).status).toBeLessThan(300);
    await earlier(null);
    await expect.poll(() => existsSync(at("grok-plan-move.json")), { timeout: 20_000 }).toBe(false);
  }, 150_000);

  it("moving the bots keeps the earlier sign-in while it is the default for new bots", async () => {
    await earlier("new-bot-default", "connected", undefined, "owner");
    programSignedIn(true);
    const selection = old();
    const choices = await api("POST", "/api/settings/payer/choices", { selections: [selection] });
    const saved = await api("PATCH", "/api/config", { newBotModel: selection, payerConfirmation: choices.body.choices[0].confirmation });
    expect(saved).toMatchObject({ status: 200, body: { newBotModel: selection } });
    const existing = await newBot("Existing", old());
    const before = removals();
    try {
      expect((await press()).status).toBe(200);
      expect((await bot(existing.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6" });
      await new Promise(resolve => setTimeout(resolve, 5500)); // one scheduled cleanup
      expect(removals()).toBe(before);
      const made = await api("POST", "/api/bots", { name: "Uses my default" });
      expect(made).toMatchObject({ status: 201, body: { bot: { modelSelection: selection } } });
      expect((await api("DELETE", `/api/bots/${made.body.bot.id}`)).status).toBeLessThan(300);
    } finally {
      expect((await api("PATCH", "/api/config", { newBotModel: null })).status).toBe(200);
      expect((await api("DELETE", `/api/bots/${existing.id}`)).status).toBeLessThan(300);
    }
    await expect.poll(removals, { timeout: 20_000 }).toBeGreaterThan(before);
    await earlier(null);
  }, 60_000);

  it.each(["grok 1.0.49", "grok 1.0.61", "no version"])("a Grok too old to run bots (%s) moves nothing and removes nothing", async version => {
    await earlier(`old-program-${version}`);
    rmSync(at("removals"), { force: true });
    programSignedIn(true);
    const one = await newBot("Ada", old());
    writeFileSync(at("grok-cli"), programFile(version));
    await expect.poll(async () => (await card())?.update, { timeout: 30_000 }).toBe(true);
    const answer = await api("POST", "/api/grok-plan/move", { instanceId: "grok", account: (await card()).account.id });
    expect(answer).toMatchObject({ status: 409, body: { code: "update" } });
    await new Promise(resolve => setTimeout(resolve, 5500));
    expect((await bot(one.id)).modelSelection).toMatchObject(old());
    expect(removals()).toBe(0);
    writeFileSync(at("grok-cli"), programFile("grok 1.0.122"));
    await expect.poll(async () => (await card())?.update, { timeout: 30_000 }).toBeUndefined();
    expect((await api("DELETE", `/api/bots/${one.id}`)).status).toBeLessThan(300);
  }, 90_000);

  it("the backup engine and learning move too, and a sign-in made later is asked about again", async () => {
    await earlier("second");
    programSignedIn(true);
    const learning = await api("POST", "/api/memory/action", { action: "configure", extractorInstanceId: `provider:${EARLIER}` });
    expect(learning.status, JSON.stringify(learning.body)).toBe(200);
    const ended = await newBot("Ended", old());
    const backed = await newBot("Backed", { instanceId: "old-r", model: "ask-1" });
    const backup = await api("PUT", `/api/bots/${backed.id}/limit-backup`, { selection: old(), routines: false });
    expect(backup.status, JSON.stringify(backup.body)).toBe(200);
    const before = removals();
    expect((await bot(ended.id)).modelSelection).toMatchObject(old());
    expect((await card()).users, "learning is named like the bots").toContainEqual({ id: "learning", name: "", learning: true });
    // the earlier sign-in ended: the way back in is Grok's own program
    await earlier("second", "needs-sign-in");
    expect((await press()).status).toBe(200);
    expect((await bot(ended.id)).modelSelection).toEqual({ instanceId: "grok", model: "grok-4.6" });
    expect((await bot(backed.id)).limitBackup.selection).toEqual({ instanceId: "grok", model: "grok-4.6" });
    await expect.poll(async () => (await api("GET", "/api/memory/status")).body.configuration.extractorInstanceId, { timeout: 20_000 }).toBe("grok");
    await expect.poll(removals, { timeout: 20_000 }).toBeGreaterThan(before);
  }, 90_000);
});
