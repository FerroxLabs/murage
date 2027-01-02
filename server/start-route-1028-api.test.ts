// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A waiting job at the server's door: it goes by itself only while the chat runs on the way that was pressed and on the account of that press.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { boot, call, posixOnly, SERVER_DIR, until, type World } from "./testing/bots-route.http-fixture.ts";

const CLAUDE = "claude-sonnet-5-5", OWN = "vendor/chat-one", words = "Review the workshop notes";
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts"), FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
let w: World;
const at = (...path: string[]) => join(w.home, ...path);
const signIn = (home: string, folder: string, who: string) => {
  mkdirSync(join(home, folder), { recursive: true });
  const claims = Buffer.from(JSON.stringify({ sub: who })).toString("base64url");
  writeFileSync(join(home, folder, "auth.json"), JSON.stringify({ tokens: { account_id: "workspace", id_token: `e30.${claims}.e30` } }));
};
/** Codex, whose sign-in check takes a moment while `codex.slow` is there. */
function slowCodex(home: string): string {
  const file = join(home, "codex.mjs");
  writeFileSync(file, `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv[2] === 'login' && existsSync(${JSON.stringify(join(home, "codex.slow"))})) await new Promise(resolve => setTimeout(resolve, 1500));
process.argv[1] = ${JSON.stringify(FAKE_CODEX)};
await import(pathToFileURL(process.argv[1]).href);
`);
  chmodSync(file, 0o755);
  return file;
}
beforeAll(async () => {
  w = await boot(true, null, { env: { FIXTURE_OPENROUTER_MODEL: OWN }, configure: (config, home) => {
    const claude = (method: string) => ({ driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_ACCOUNT_FILE: join(home, "claude.account"), FAKE_CLAUDE_AUTH_METHOD: method, FAKE_CLAUDE_REPLIES: JSON.stringify(["done"]) } });
    const codex = (folder: string, mode: string) => ({ driver: "codex", config: { cli: slowCodex(home) }, environment: { CODEX_HOME: join(home, folder), FAKE_CODEX_MODE: mode } });
    config.instances = { ...config.instances, claude: claude("claude.ai"), claudeKey: claude("api_key"), codex: codex("codex", "happy"), codexVendor: codex("codex-vendor", "happy"), codexElsewhere: codex("codex-elsewhere", "happy"), codexKey: codex("codex-key", "api-key-configured") };
    // Fuigo says when its tools are up, as the real one does; without it every turn waits for that first.
    config.instances.fuigo.environment = { ...config.instances.fuigo.environment, FAKE_ACP_MCP_READY: "1" };
    for (const folder of ["codex", "codex-vendor", "codex-elsewhere", "codex-key"]) signIn(home, folder, "first");
    writeFileSync(join(home, "codex-vendor", "config.toml"), 'model_provider = "vendor"\nmodel = "vendor-chat"\n\n[model_providers.vendor]\nname = "Vendor"\nbase_url = "http://127.0.0.1:9/v1"\n');
    writeFileSync(join(home, "codex-elsewhere", "config.toml"), 'openai_base_url = "http://127.0.0.1:9/v1"\n');
    writeFileSync(join(home, "claude.account"), "first@example.invalid");
    config.modelProviders = { bank: JSON.stringify([{ id: "own-key", preset: "openrouter", label: "My key", enabled: true, key: ["sk", "or", "v1", "fixture0000000000"].join("-"), revision: "r1" }]) };
    mkdirSync(join(home, ".murage", "provider-catalogs"), { recursive: true });
    writeFileSync(join(home, ".murage", "provider-catalogs", "own-key.json"), JSON.stringify({ revision: "r1", catalog: { connectionId: "own-key", fetchedAt: Date.now(), stale: false, assurance: "catalog-only",
      models: [{ connectionId: "own-key", preset: "openrouter", id: OWN, label: "Own key model", enabled: true, chatEligible: true, capabilities: { chat: true, tools: true }, outputModalities: ["text"] }] } }));
  } });
});
afterAll(async () => {
  if (!w) return;
  const gone = new Promise(resolve => w.child.once("exit", resolve));
  w.child.kill("SIGTERM");
  await gone;
});

const replaceFlux = async (who: string) => {
  const { revision } = (await call(w, "GET", "/api/flux-connection")).body;
  const saved = await call(w, "POST", "/api/flux-connection/mutate", { action: "replace", revision, key: "sk-flux-" + who.padEnd(32, "0") });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
};
const claudeIs = async (who?: string) => { if (who) writeFileSync(at("claude.account"), `${who}@example.invalid`); else rmSync(at("claude.account"), { force: true }); };
const codexIs = (folder: string) => async (who?: string) => { if (who) signIn(w.home, folder, who); else rmSync(at(folder, "auth.json"), { force: true }); };
/** What each chat really runs on, the way that is proven by it, and how its account changes. */
const routes: Record<string, { selection: { instanceId: string; model: string; connectionId?: string }; way?: string; is?: (who?: string) => Promise<void> }> = {
  "Flux Router": { selection: { instanceId: "fuigo", model: "flux-auto" }, way: "flux", is: async who => { if (who) await replaceFlux(who); } },
  "ChatGPT plan": { selection: { instanceId: "codex", model: "" }, way: "codex", is: codexIs("codex") },
  "Codex on its own provider": { selection: { instanceId: "codexVendor", model: "vendor::vendor-chat" }, is: codexIs("codex-vendor") },
  "Codex sent to another address": { selection: { instanceId: "codexElsewhere", model: "" }, is: codexIs("codex-elsewhere") },
  "Codex on an API key": { selection: { instanceId: "codexKey", model: "" }, is: codexIs("codex-key") },
  "Claude plan": { selection: { instanceId: "claude", model: CLAUDE }, way: "claudeAgent", is: claudeIs },
  "Claude on an API key": { selection: { instanceId: "claudeKey", model: CLAUDE }, is: claudeIs },
  "own key": { selection: { instanceId: "fuigo", model: OWN, connectionId: "own-key" }, way: "other" },
};
async function chat(picked: { instanceId: string; model: string }) {
  // Codex names its own models; the chat gets the one a new Codex chat gets.
  const rows = picked.model ? [] : (await call(w, "GET", "/api/instances")).body.instances;
  const selection = picked.model ? picked : { ...picked, model: rows.find((row: any) => row.instanceId === picked.instanceId).models.default };
  const made = await call(w, "POST", "/api/bots", { name: "Starter", modelSelection: selection });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.bot as { id: string; threadId: string };
}
const send = (bot: { id: string; threadId: string }, pressed?: object, sendId: string = randomUUID()) =>
  call(w, "POST", `/api/bots/${bot.id}/messages`, { text: words, threadId: bot.threadId, sendId, ...(pressed ? { pressed } : {}) });
const said = async (bot: { threadId: string }) => (await call(w, "GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages.filter((m: any) => m.role === "user").length;
const idle = (bot: { id: string }) => until(async () => !(await call(w, "GET", "/api/bots")).body.bots.some((b: any) => b.busy), `${bot.id} done`, 20_000);
const routeOf = async (bot: { id: string; threadId: string }) => (await call(w, "GET", `/api/bots/${bot.id}/start-route?threadId=${bot.threadId}`)).body;

posixOnly("a waiting job and the way that was pressed", () => {
  it.each(Object.keys(routes).flatMap(route => ["flux", "codex", "claudeAgent", "other", "geminiAgent"].flatMap(pressed => ["same", "replaced", "unknown"].map(account => ({ route, pressed, account })))))(
    "$pressed pressed, runs on $route, account $account", async ({ route, pressed, account }) => {
      const { selection, way, is } = routes[route]!;
      await is?.("first");
      const bot = await chat(selection), before = (await routeOf(bot)).account ?? "first";
      if (account === "replaced") await is?.("second");
      if (account === "unknown") await is?.();
      // An own key is replaced by its revision: the press held the one before.
      const held = account === "unknown" ? null : account === "replaced" && !is ? "earlier" : before;
      const answer = await send(bot, { way: pressed, account: held });
      const proven = pressed === way && account === "same";
      expect({ status: answer.status, code: answer.body.code, lines: await said(bot) }, w.stderr.slice(-800))
        .toEqual(proven ? { status: 202, code: undefined, lines: 1 } : { status: 409, code: "start_changed", lines: 0 });
      await idle(bot);
      await call(w, "DELETE", `/api/bots/${bot.id}`);
    });

  it("a job held to a calendar's Flux Router account stays when that account was replaced", async () => {
    await claudeIs("first");
    const bot = await chat(routes["Claude plan"]!.selection), { account } = await routeOf(bot);
    const flux = (await call(w, "GET", "/api/flux-connection")).body.revision;
    await replaceFlux("third");
    expect(await send(bot, { way: "claudeAgent", account, flux })).toMatchObject({ status: 409, body: { code: "start_changed" } });
    // The person's own Send of the same words goes, once.
    const again = randomUUID();
    expect((await send(bot, undefined, again)).status).toBe(202);
    expect((await send(bot, undefined, again)).status).toBe(202);
    expect(await said(bot)).toBe(1);
    await idle(bot);
  });

  it.each(["nothing", "only the account", "only the calendar's Flux Router account", "an empty way"])("a waiting job that names %s stays", async named => {
    const bot = await chat(routes["Flux Router"]!.selection), { account } = await routeOf(bot);
    expect(account).toBeTruthy();
    const claim = { nothing: {}, "only the account": { account }, "only the calendar's Flux Router account": { flux: account }, "an empty way": { way: "", account } }[named]!;
    const answer = await send(bot, claim);
    expect({ status: answer.status, code: answer.body.code, lines: await said(bot) }).toEqual({ status: 409, code: "start_changed", lines: 0 });
    expect((await send(bot, undefined)).status).toBe(202);
    await idle(bot);
  });

  it("the person's own Send of a calendar job is held to the calendar's Flux Router account alone", async () => {
    // Codex on its own provider proves no plan, so only the person can send here.
    const bot = await chat(routes["Codex on its own provider"]!.selection);
    const flux = (await call(w, "GET", "/api/flux-connection")).body.revision;
    expect((await send(bot, { flux, own: true })).status).toBe(202);
    await idle(bot);
    await replaceFlux("fourth");
    const now = (await call(w, "GET", "/api/flux-connection")).body.revision;
    for (const claim of [{ flux, own: true }, { own: true }, { flux: now, own: true, way: "codex" }, { flux: now, own: "yes" }]) {
      expect(await send(bot, claim), JSON.stringify(claim)).toMatchObject({ status: 409, body: { code: "start_changed" } });
    }
    expect(await said(bot)).toBe(1);
  });

  it("nothing reaches the engine when the account changes after the message was accepted", async () => {
    await codexIs("codex")("first");
    const bot = await chat(routes["ChatGPT plan"]!.selection), { account } = await routeOf(bot);
    writeFileSync(at("codex.slow"), "");
    try {
      const sent = send(bot, { way: "codex", account });
      await until(async () => await said(bot) === 1, "accepted", 15_000);
      await codexIs("codex")("second");
      await sent;
    } finally { rmSync(at("codex.slow"), { force: true }); }
    await idle(bot);
    const all = (await call(w, "GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages;
    expect(all.some((m: any) => String(m.text ?? "").includes("done from fake codex"))).toBe(false);
    expect(JSON.stringify(all)).toContain("Murage could not confirm your plan");
    expect(existsSync(at("codex.slow"))).toBe(false);
  });

  it("a waiting job never joins or waits behind a running turn", async () => {
    await codexIs("codex")("first");
    const bot = await chat(routes["ChatGPT plan"]!.selection), { account } = await routeOf(bot);
    writeFileSync(at("codex.slow"), "");
    const first = send(bot, { way: "codex", account });
    await until(async () => await said(bot) === 1, "accepted", 15_000);
    const second = await send(bot, { way: "codex", account });
    rmSync(at("codex.slow"), { force: true });
    await first;
    await idle(bot);
    expect({ status: second.status, code: second.body.code, lines: await said(bot) }).toEqual({ status: 409, code: "start_changed", lines: 1 });
  });
});
