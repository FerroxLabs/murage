// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The limit switch through the real server: Claude meets its usage limit and Murage moves the message to Fuigo by itself. Fuigo's own list
// (`fuigo models`) speaks for the owner's Fuigo home; a session answers for the home it starts in. The stand-in below keeps the two apart
// the way Fuigo 1.0.53 does: a `chatgpt/` model is in a session's list only where that home holds the plan sign-in, or its config has a table for it.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FUIGO_SIGN_IN_SENTENCES } from "../shared/fuigo-sign-in.ts";
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { boot, call, posixOnly, SERVER_DIR, until, type World } from "./testing/bots-route.http-fixture.ts";

const PLAN = "chatgpt/gpt-6.2-astra";
const CLAUDE = "claude-sonnet-5-5";
const CLAUDE_SAYS = "answer from the other engine";
const KEYED = "openai-key/gpt-6.2";
const OWN_KEY_MODEL = "vendor/chat-one";
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
type Home = "unlisted" | "signed-in" | "keyed";

/** Flux's own answer for a model the plan does not include. */
const NOT_ON_PLAN = { code: -32603, message: "API error (status 402 Payment Required)", data: { http_status: 402, body: { detail: { error: "premium_locked", requested_model: "flux-auto", reason: "Premium models require an active paid plan with a cleared payment." } } } };
type Refusal = boolean | "plan";
/** A stand-in Fuigo. `refuses`: every session turns set_model down, for good for this message when "plan". */
function standIn(home: string, name: string, model: string, refuses: Refusal = false): string {
  const file = join(home, `${name}.mjs`);
  writeFileSync(file, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const own = process.env.FUIGO_HOME || join(process.env.HOME, '.fuigo');
const config = existsSync(join(own, 'config.toml')) ? readFileSync(join(own, 'config.toml'), 'utf8') : '';
const plan = existsSync(join(own, 'subscriptions', 'chatgpt.json')) || config.includes('[model."${model}"]');
if (process.argv[2] === 'models') {
  const chosen = ${JSON.stringify(name)} === 'fuigo';
  console.log(['You are using FUIGO_API_KEY.', '', 'Default model: ' + (chosen ? '${model}' : 'flux-auto'), '', 'Available models:',
    chosen ? '  - flux-auto' : '  * flux-auto (default)', '  - flux-live-row', ...(chosen ? ['  * ${model} (default)'] : [])].join('\\n'));
  process.exit(0);
}
process.env.FAKE_ACP_MCP_LIST = "all:ready";
process.env.FAKE_ACP_SESSION_MODELS = ['flux-auto', 'flux-live-row', ...(plan ? ['${model}'] : []), ...(config.includes('[model.murage_selected]') ? ['murage_selected'] : [])].join(',');
if (process.argv.at(-1) === 'stdio') appendFileSync(${JSON.stringify(join(home, `${name}.homes.jsonl`))}, JSON.stringify({ pid: process.pid, own: own === join(process.env.HOME, '.fuigo') }) + '\\n');
process.env.FAKE_ACP_RPC_FULL_LOG = ${JSON.stringify(join(home, `${name}.rpc.jsonl`))};
process.env.FAKE_ACP_MODE = ${JSON.stringify(refuses === true ? "set-model-invalid-params" : "happy")};
${refuses === "plan" ? `process.env.FAKE_ACP_SET_MODEL_ERROR = ${JSON.stringify(JSON.stringify(NOT_ON_PLAN))};` : ""}
process.argv[1] = ${JSON.stringify(join(SERVER_DIR, "testing", "fake-acp-cli.ts"))};
await import(pathToFileURL(process.argv[1]).href);
`);
  chmodSync(file, 0o755);
  return file;
}
/** The owner's own Fuigo folder, name by name and byte by byte. */
function ownerFuigo(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path); else out[path.slice(home.length)] = readFileSync(path, "utf8");
  } };
  walk(join(home, ".fuigo"));
  return out;
}
let world: World | undefined, before: Record<string, string>;
/** What else the owner set up: no Flux key, a Codex signed in or not, or a key for another AI service with its model list. */
interface Setup { fluxKey?: boolean; codex?: "signed-in" | "signed-out" | "own-key" | "unread"; connection?: boolean;
  /** Codex's config names another provider, so its default model is billed there whatever its own sign-in says. */
  codexProvider?: boolean;
  catalog?: boolean;
  /** Codex meets its limit and Claude is the other engine, signed in this way (`authMethod`; "omit": it does not say). */
  claude?: "claude.ai" | "api_key" | "omit" | "oauth_token";
  /** A second Codex account, on a plan too. The first one's app-server cannot start once `codex.broken` is there. */
  codexSecond?: boolean;
  /** Claude meets its limit only once `claude.gate` is there, and a second Claude account keeps its turn open until `holder.gate`. */
  holder?: boolean }
const CODEX_MODE = { "signed-in": "happy", "signed-out": "logged-out", "own-key": "api-key-configured", unread: "status-fails" } as const;
/** Codex, except that its app-server ends at once while `codex.broken` is there, and a sign-in check waits while `codex.hold` is there. */
function breakableCodex(home: string): string {
  const file = join(home, "codex-one.mjs");
  writeFileSync(file, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv[2] === 'login') while (existsSync(${JSON.stringify(join(home, "codex.hold"))})) { writeFileSync(${JSON.stringify(join(home, "codex.held"))}, ''); await new Promise(resolve => setTimeout(resolve, 20)); }
if (process.argv.includes('app-server') && existsSync(${JSON.stringify(join(home, "codex.broken"))})) process.exit(3);
process.argv[1] = ${JSON.stringify(FAKE_CODEX)};
await import(pathToFileURL(process.argv[1]).href);
`);
  chmodSync(file, 0o755);
  return file;
}
/** The Codex sign-in, changed while Murage runs. */
const codexSignIn = (home: string, state: keyof typeof CODEX_MODE) => writeFileSync(join(home, "codex.mode"), CODEX_MODE[state]);
const modelList = `data:text/javascript,${encodeURIComponent(`
  import { readFileSync } from "node:fs";
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => String(input).startsWith("https://openrouter.ai/api/v1/models")
    ? Promise.resolve(new Response(readFileSync(process.env.HOME + "/list.json")))
    : original(input, init);
`)}`;
async function start(state: Home, refuses: { fuigo?: Refusal; second?: boolean } = {}, second = false, setup: Setup = {}): Promise<World> {
  const model = state === "keyed" ? KEYED : PLAN;
  world = await boot(setup.fluxKey !== false, null, { env: setup.catalog ? { NODE_OPTIONS: "--import=" + modelList } : {}, configure: (config, home) => {
    if (setup.catalog) writeFileSync(join(home, "list.json"), JSON.stringify({ data: [{ id: OWN_KEY_MODEL, active: true, output_modalities: ["text"], supported_parameters: ["tools"] }] }));
    const fuigo = join(home, ".fuigo");
    writeFileSync(join(fuigo, "agent_id"), "11111111-2222-4333-8444-555555555555");
    writeFileSync(join(fuigo, "config.toml"), `[models]\ndefault = "${model}"\n${state === "keyed" ? `\n[model."${KEYED}"]\nmodel = "${KEYED}"\n` : ""}`);
    if (state === "signed-in") { mkdirSync(join(fuigo, "subscriptions")); writeFileSync(join(fuigo, "subscriptions", "chatgpt.json"), "{}"); }
    config.instances = {
      claude: { driver: "claudeAgent", config: { cli: join(SERVER_DIR, "testing", "fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[...(setup.holder ? [["gate", join(home, "claude.gate")]] : []), ["limit429", String(Math.floor(Date.now() / 1000) + 7200)]]]) } },
      ...(setup.holder ? { holder: { driver: "claudeAgent", displayName: "Holder", config: { cli: join(SERVER_DIR, "testing", "fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["gate", join(home, "holder.gate")], ["text", "the holder is done"]]]) } } } : {}),
      fuigo: { driver: "fuigoAgent", displayName: "Fuigo", config: { cli: standIn(home, "fuigo", model, refuses.fuigo), fullAuto: false } },
      ...(second ? { second: { driver: "fuigoAgent", displayName: "Second engine", config: { cli: standIn(home, "second", model, refuses.second), fullAuto: false } } } : {}),
      ...(setup.codex ? { codex: { driver: "codex", displayName: "Codex", config: { cli: setup.codexSecond || setup.holder ? breakableCodex(home) : FAKE_CODEX }, environment: { FAKE_CODEX_MODE_FILE: join(home, "codex.mode") } } } : {}),
      ...(setup.codexSecond ? { codexTwo: { driver: "codex", displayName: "Codex two", config: { cli: FAKE_CODEX }, environment: { FAKE_CODEX_MODE_FILE: join(home, "codex.mode") } } } : {}),
      ...(setup.claude ? {
        codex: { driver: "codex", displayName: "Codex", config: { cli: FAKE_CODEX }, environment: { FAKE_CODEX_MODE: "limit-text", FAKE_CODEX_LIMIT_TEXT: "You've hit your usage limit. Try again in 2 hours." } },
        claude: { driver: "claudeAgent", config: { cli: join(SERVER_DIR, "testing", "fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_AUTH_METHOD: setup.claude, FAKE_CLAUDE_REPLIES: JSON.stringify([CLAUDE_SAYS]) } },
      } : {}),
    };
    if (setup.codex) codexSignIn(home, setup.codex);
    if (setup.codexProvider) {
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".codex", "config.toml"), 'model_provider = "vendor"\nmodel = "vendor-chat"\n\n[model_providers.vendor]\nname = "Vendor"\nbase_url = "http://127.0.0.1:9/v1"\n');
    }
    if (setup.connection) {
      config.modelProviders = { bank: JSON.stringify([{ id: "own-key", preset: "openrouter", label: "My key", enabled: true, key: ["sk", "or", "v1", "fixture0000000000"].join("-"), revision: "r1" }]) };
      mkdirSync(join(home, ".murage", "provider-catalogs"), { recursive: true });
      writeFileSync(join(home, ".murage", "provider-catalogs", "own-key.json"), JSON.stringify({ revision: "r1", catalog: { connectionId: "own-key", fetchedAt: Date.now(), stale: false, assurance: "catalog-only",
        models: [{ connectionId: "own-key", preset: "openrouter", id: OWN_KEY_MODEL, label: "Own key model", enabled: true, chatEligible: true, capabilities: { chat: true, tools: true }, outputModalities: ["text"] }] } }));
    }
    before = ownerFuigo(home);
  } });
  return world;
}
afterEach(async () => {
  const w = world; world = undefined;
  if (!w || w.child.exitCode !== null) return;
  const gone = new Promise(resolve => w.child.once("exit", resolve));
  w.child.kill("SIGTERM");
  const late = setTimeout(() => w.child.kill("SIGKILL"), 8000);
  await gone; clearTimeout(late);
});
const rowOf = async (w: World) => (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "fuigo");
async function bot(w: World, selection: { instanceId: string; model: string; connectionId?: string }, noLimits: boolean) {
  const made = await call(w, "POST", "/api/bots", { name: "Switches", modelSelection: selection });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const { id, threadId } = made.body.bot as { id: string; threadId: string };
  expect((await call(w, "PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  if (noLimits) {
    const raised = await call(w, "PATCH", `/api/bots/${id}/tasks/${threadId}`, { noLimits: true, acknowledgeNoLimits: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
  }
  return { id, threadId };
}
const messages = async (w: World, threadId: string) => (await call(w, "GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const lines = (all: any[]) => all.map(m => m.tool?.name ?? m.card?.title ?? m.text ?? "");
const offers = (all: any[]) => all.filter(m => m.card?.tool === "murage_limit_offer" || String(m.card?.requestId ?? "").startsWith("limit-"));
const answers = (all: any[]) => all.filter(m => m.role === "bot" && String(m.text ?? "").includes("hello from fake acp"));
const claudeAnswers = (all: any[]) => all.filter(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "").includes(CLAUDE_SAYS));
const codexAnswers = (all: any[]) => all.filter(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "").includes("done from fake codex"));
const onNow = async (w: World, id: string, threadId: string) => { const found = (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === id); return found.tasks?.find((t: any) => t.threadId === threadId)?.modelSelection ?? found.modelSelection; };
const failed = (all: any[]) => all.filter(m => /could not switch to the model/.test(JSON.stringify(m)));
/** The prompts a stand-in was handed that hold these words, and the models its sessions were set to. */
const rpc = (w: World, name = "fuigo") => { const file = join(w.home, `${name}.rpc.jsonl`); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { method: string; params: any }) : []; };
const prompts = (w: World, words: string, name?: string) => rpc(w, name).filter(row => row.method === "session/prompt" && JSON.stringify(row.params).includes(words));
const setTo = (w: World, name?: string) => rpc(w, name).filter(row => row.method === "session/set_model").map(row => row.params.modelId);
/** Whether each session of the stand-in started in the owner's own Fuigo home. */
const homes = (w: World) => readFileSync(join(w.home, "fuigo.homes.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).own as boolean);
/** The engines a card offers, by instance: its labels can name an account instead. */
const offered = (card: any): string[] => card.card.limitOffer.choices.map((choice: any) => choice.selection?.instanceId ?? choice.instanceId);
const choose = (w: World, threadId: string, card: any, instanceId: string) =>
  call(w, "POST", `/api/threads/${threadId}/respond`, { requestHandle: card.card.requestHandle, limitOptionIndex: displayedLimitOptionIndex(card.card, instanceId) });
const send = async (w: World, to: { id: string; threadId: string }, text: string) => expect((await call(w, "POST", `/api/bots/${to.id}/messages`, { threadId: to.threadId, text })).status).toBeLessThan(300);
const busy = async (w: World, id: string) => (await call(w, "GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id)?.busy;
/** Until the chat has what `check` reads, is idle, and stays the same for a second (a second send or card would land in it). */
async function settled(w: World, to: { id: string; threadId: string }, check: (all: any[]) => boolean, label: string): Promise<any[]> {
  let all: any[] = [];
  await until(async () => { all = await messages(w, to.threadId); return check(all) && !(await busy(w, to.id)); }, label, 45_000).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(lines(all))}`); });
  await new Promise(resolve => setTimeout(resolve, 1000));
  return messages(w, to.threadId);
}

/** The owner raises the bot to No limits in its settings and applies it to the open chats: an open limit card there is taken up again. */
async function raiseOpen(w: World, chat: { id: string; threadId: string }) {
  const route = `/api/bots/${chat.id}/permissions/refresh`;
  const seen = await call(w, "POST", route, { scope: "open", targetLevel: "no-limits" });
  expect(seen.body.eligible?.map((row: any) => row.threadId), JSON.stringify(seen.body)).toEqual([chat.threadId]);
  const saved = await call(w, "PATCH", `/api/bots/${chat.id}`, { settingsScope: "defaults", previewId: seen.body.previewId, ifRev: seen.body.botRev,
    fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const applied = await call(w, "POST", route, { scope: "open", rosterId: seen.body.rosterId, targetLevel: "no-limits", afterRev: saved.body.bot.permissionRev });
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
}
/** An engine that costs money per answer waits for the owner: the card is there and nothing was sent. The owner picks it. */
async function pickPaid(w: World, chat: { id: string; threadId: string }, words: string, instanceId = "fuigo") {
  const all = await settled(w, chat, rows => offers(rows).length === 1 || answers(rows).length > 0, "the limit card");
  expect(offers(all), JSON.stringify(lines(all))).toHaveLength(1);
  expect(answers(all)).toEqual([]);
  expect(prompts(w, words)).toEqual([]);
  const chosen = await choose(w, chat.threadId, offers(all)[0], instanceId);
  expect(chosen.status, JSON.stringify(chosen.body)).toBeLessThan(300);
}

posixOnly("the engine a limit switch picks can really run its model", () => {
  it("a default no session offers: the card offers Flux Auto, and the message is answered once after the owner picks it", async () => {
    const w = await start("unlisted");
    expect((await rowOf(w)).models.default).toBe("flux-auto");
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words one");
    await pickPaid(w, chat, "switch words one");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toHaveLength(1);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
    expect(prompts(w, "switch words one")).toHaveLength(1);
    expect(setTo(w)).not.toContain(PLAN);
    // a new bot on the engine default
    const born = await call(w, "POST", "/api/bots", { name: "Newborn" });
    if (born.body.bot.modelSelection.instanceId === "fuigo") expect(born.body.bot.modelSelection.model).toBe("flux-auto");
    expect(ownerFuigo(w.home)).toEqual(before);
  }, 120_000);

  it("a real plan sign-in keeps its model as the default; a No limits chat, whose private home has no sign-in, goes on with Flux Auto once the owner picks it", async () => {
    const w = await start("signed-in");
    expect((await rowOf(w)).models.default).toBe(PLAN);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words two");
    await pickPaid(w, chat, "switch words two");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toHaveLength(1);
    expect(prompts(w, "switch words two")).toHaveLength(1);
    expect(ownerFuigo(w.home)).toEqual(before);
  }, 120_000);

  it("a real plan sign-in below No limits: the engine chosen on the card runs that sign-in's own model, in the owner's own Fuigo home", async () => {
    const w = await start("signed-in");
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words three");
    const card = offers(await settled(w, chat, rows => offers(rows).length === 1, "the limit card"))[0];
    const chosen = await choose(w, chat.threadId, card, "fuigo");
    expect(chosen.status, JSON.stringify(chosen.body)).toBeLessThan(300);
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(answers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(setTo(w)).toEqual([PLAN]);
    expect(homes(w).at(-1)).toBe(true);
    expect(prompts(w, "switch words three")).toHaveLength(1);
  }, 120_000);

  it("a default on the owner's own key that a private home offers too is kept at No limits", async () => {
    const w = await start("keyed");
    expect((await rowOf(w)).models.default).toBe(KEYED);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words four");
    await pickPaid(w, chat, "switch words four");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(answers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(setTo(w)).toEqual([KEYED]);
    expect(prompts(w, "switch words four")).toHaveLength(1);
  }, 120_000);

  it("a model the owner picked by hand stays, with today's sentence and nothing sent", async () => {
    const w = await start("unlisted");
    const chat = await bot(w, { instanceId: "fuigo", model: PLAN }, true);
    // a sign-in model at No limits is refused before the message is accepted, so its words stay in the box (shared/fuigo-sign-in.ts)
    const refused = await call(w, "POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text: "own pick words" });
    expect(refused).toMatchObject({ status: 409, body: { error: FUIGO_SIGN_IN_SENTENCES.chatgpt } });
    expect(prompts(w, "own pick words")).toEqual([]);
    const now = (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === chat.id);
    expect(now.modelSelection).toMatchObject({ instanceId: "fuigo", model: PLAN });
  }, 120_000);

  it("the engine picked at No limits refuses before anything was sent: a new card offers the next one, which answers the same message once", async () => {
    const w = await start("unlisted", { fuigo: true }, true);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words five");
    await pickPaid(w, chat, "switch words five");
    const next = offers(await settled(w, chat, rows => offers(rows).length === 2 || failed(rows).length > 0, "the second card"))[1];
    expect(offered(next)).toEqual(["second"]);
    expect(prompts(w, "switch words five", "second")).toEqual([]);
    expect((await choose(w, chat.threadId, next, "second")).status).toBeLessThan(300);
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the next engine's answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toHaveLength(2);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
    expect(lines(all)).toContain("Fuigo could not start, so it did not take over. Your message was not sent to it.");
    expect(prompts(w, "switch words five")).toEqual([]);
    expect(prompts(w, "switch words five", "second")).toHaveLength(1);
  }, 120_000);

  it("the engine the owner chose on the card refuses before anything was sent: a new card offers the others, and one of them answers once", async () => {
    const w = await start("unlisted", { fuigo: true }, true);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words six");
    const first = offers(await settled(w, chat, rows => offers(rows).length === 1, "the limit card"))[0];
    expect(offered(first).sort()).toEqual(["fuigo", "second"]);
    const chosen = await choose(w, chat.threadId, first, "fuigo");
    expect(chosen.status, JSON.stringify(chosen.body)).toBeLessThan(300);
    const middle = await settled(w, chat, rows => offers(rows).length === 2 || failed(rows).length > 0, "the second card");
    expect(failed(middle), JSON.stringify(lines(middle))).toEqual([]);
    const next = offers(middle)[1];
    expect(offered(next)).toEqual(["second"]);
    const again = await choose(w, chat.threadId, next, "second");
    expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
    const all = await settled(w, chat, rows => answers(rows).length > 0, "the second engine's answer");
    expect(answers(all)).toHaveLength(1);
    expect(all.filter(m => m.role === "user" && m.text === "switch words six")).toHaveLength(1);
    expect(prompts(w, "switch words six")).toEqual([]);
    expect(prompts(w, "switch words six", "second")).toHaveLength(1);
  }, 120_000);

  it("no other engine is left after the refusal: the message is kept and the card offers no engine that already refused", async () => {
    const w = await start("unlisted", { fuigo: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words seven");
    await pickPaid(w, chat, "switch words seven");
    const all = await settled(w, chat, rows => offers(rows).length > 1 || failed(rows).length > 0, "the card with what is left");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(offers(all)).toHaveLength(2);
    expect(offered(offers(all)[1])).toEqual([]);
    expect(offers(all)[1].card.subtitle).toContain("Your message is kept");
    expect(all.filter(m => m.role === "user" && m.text === "switch words seven")).toHaveLength(1);
    expect(prompts(w, "switch words seven")).toEqual([]);
  }, 120_000);

  it("no Flux key and Codex signed in: the message goes to Codex, which answers it once, and Fuigo is never tried", async () => {
    const w = await start("unlisted", {}, false, { fluxKey: false, codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words eight");
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0 || rows.some(m => /needs an AI provider/.test(JSON.stringify(m))), "the switched answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "codex" });
    expect(offers(all)).toEqual([]);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
    expect(prompts(w, "switch words eight")).toEqual([]);
  }, 120_000);

  it("the same with a Flux key: the plan goes first, and no Flux credit is spent", async () => {
    const w = await start("unlisted", {}, false, { codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words nine");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || codexAnswers(rows).length > 0, "the switched answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(answers(all)).toEqual([]);
    expect(offers(all)).toEqual([]);
    expect(prompts(w, "switch words nine")).toEqual([]);
  }, 120_000);

  it("raising a chat with an open limit card to No limits spends no Flux credit: the card stays until the owner picks", async () => {
    const w = await start("unlisted");
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words fourteen");
    await settled(w, chat, rows => offers(rows).length === 1, "the limit card");
    await raiseOpen(w, chat);
    // long enough for a switch by itself to have been sent
    await new Promise(resolve => setTimeout(resolve, 5000));
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "claude" });
    await pickPaid(w, chat, "switch words fourteen");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(answers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(prompts(w, "switch words fourteen")).toHaveLength(1);
  }, 120_000);

  it("raising a chat with an open limit card to No limits goes on by itself on another plan", async () => {
    const w = await start("unlisted", {}, false, { codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words fifteen");
    const card = offers(await settled(w, chat, rows => offers(rows).length === 1, "the limit card"))[0];
    expect(offered(card).sort()).toEqual(["codex", "fuigo"]);
    await raiseOpen(w, chat);
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0 || answers(rows).length > 0, "the switched answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(prompts(w, "switch words fifteen")).toEqual([]);
  }, 120_000);

  it("no Flux key, but a key for another AI service: Fuigo runs that service's model once the owner picks it", async () => {
    const w = await start("unlisted", {}, false, { fluxKey: false, codex: "signed-out", connection: true, catalog: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words ten");
    await pickPaid(w, chat, "switch words ten");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || codexAnswers(rows).length > 0 || rows.some(m => /needs an AI provider/.test(JSON.stringify(m))), "the switched answer");
    expect(answers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "fuigo", connectionId: "own-key", model: OWN_KEY_MODEL });
    expect(prompts(w, "switch words ten")).toHaveLength(1);
  }, 120_000);

  it("nothing else is set up: no switch, and today's card offers no engine that cannot answer", async () => {
    const w = await start("unlisted", {}, false, { fluxKey: false, codex: "signed-out" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words eleven");
    const all = await settled(w, chat, rows => offers(rows).length > 0 || rows.some(m => /needs an AI provider/.test(JSON.stringify(m))), "the limit card");
    expect(offers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(offered(offers(all)[0])).toEqual([]);
    expect(offers(all)[0].card.subtitle).toContain("Your message is kept");
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "claude", model: CLAUDE });
    expect(prompts(w, "switch words eleven")).toEqual([]);
  }, 120_000);

  it.each(["disabled", "ended", "unlisted"])("shows the owner the card when a saved backup becomes %s", async state => {
    const w = await start("unlisted", {}, false, { connection: true, catalog: true });
    const primary = { instanceId: "claude", model: CLAUDE };
    const chat = await bot(w, primary, false);
    const selection = { instanceId: "fuigo", connectionId: "own-key", model: state === "ended" ? "openai/gpt-5" : OWN_KEY_MODEL };
    const refresh = async (active?: boolean) => {
      writeFileSync(join(w.home, "list.json"), JSON.stringify({ data: active === undefined ? [] : [{ id: selection.model, active, output_modalities: ["text"] }] }));
      const result = await call(w, "POST", "/api/provider-connections/own-key/refresh", {});
      expect(result.body.error).toBeUndefined();
      expect(result.body.models.map((row: any) => row.enabled)).toEqual(active === undefined ? [] : [active]);
    };
    await refresh(true);
    const saved = await call(w, "PUT", `/api/bots/${chat.id}/limit-backup`, { selection, routines: false });
    expect(saved.status).toBe(200);
    await refresh(state === "disabled" ? false : undefined);
    await send(w, chat, "keep this message");
    const all = await settled(w, chat, rows => offers(rows).length > 0 || rows.some(m => m.tool?.ok === true), "backup decision");
    expect([await onNow(w, chat.id, chat.threadId), offers(all).length, prompts(w, "keep this message").length])
      .toEqual([expect.objectContaining(primary), 1, 0]);
    expect(offers(all)[0].card.limitOffer.choices.map((row: any) => row.selection)).not.toContainEqual(selection);
  }, 120_000);

  it("a saved Fuigo backup whose Flux key is gone is not switched to: the next engine that is set up answers", async () => {
    const w = await start("unlisted", {}, false, { fluxKey: false, codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    const saved = await call(w, "PUT", `/api/bots/${chat.id}/limit-backup`, { selection: { instanceId: "fuigo", model: "flux-auto" }, routines: false });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await send(w, chat, "switch words twelve");
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0 || rows.some(m => /needs an AI provider/.test(JSON.stringify(m))), "the switched answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(lines(all)).toContain("Fuigo cannot run right now, so it did not take over. Check it in Settings.");
    expect(prompts(w, "switch words twelve")).toEqual([]);
  }, 120_000);

  it.each([true, false])("a saved Fuigo backup refused for the plan keeps the plan's own explanation, and nothing offers to try again (No limits: %s)", async noLimits => {
    const w = await start("unlisted", { fuigo: "plan" }, true);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, noLimits);
    const saved = await call(w, "PUT", `/api/bots/${chat.id}/limit-backup`, { selection: { instanceId: "fuigo", model: "flux-standard" }, routines: false });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await send(w, chat, "switch words thirteen");
    const all = await settled(w, chat, rows => rows.some(m => m.tool?.ok === false), "the refusal");
    expect(lines(all).filter(line => line.includes("That model isn't on your plan")), JSON.stringify(lines(all))).toHaveLength(1);
    expect(lines(all).filter(line => line.includes("could not start"))).toEqual([]);
    expect(offers(all)).toEqual([]);
    expect(prompts(w, "switch words thirteen")).toEqual([]);
    expect(prompts(w, "switch words thirteen", "second")).toEqual([]);
  }, 120_000);

  /** The card is there, the chat is still on `from`, and neither engine that costs money answered. */
  async function waits(w: World, chat: { id: string; threadId: string }, from: string) {
    const answered = (rows: any[]) => [...codexAnswers(rows), ...claudeAnswers(rows), ...answers(rows)];
    const all = await settled(w, chat, rows => offers(rows).length > 0 || answered(rows).length > 0, "the limit card");
    expect(answered(all), JSON.stringify(lines(all))).toEqual([]);
    expect(offers(all)).toHaveLength(1);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: from });
    return offers(all)[0];
  }
  const labelOf = (card: any, instanceId: string) => card.card.limitOffer.choices.find((choice: any) => choice.selection.instanceId === instanceId)?.label;

  it.each([["own-key", "(your key)"], ["unread", "(billing unknown)"]] as const)("a Codex whose own sign-in does not prove a plan (%s) waits for the owner, who can still pick it", async (codex, label) => {
    const w = await start("unlisted", {}, false, { codex });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words sixteen");
    const card = await waits(w, chat, "claude");
    expect(labelOf(card, "codex")).toContain(label);
    expect((await choose(w, chat.threadId, card, "codex")).status).toBeLessThan(300);
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0, "the picked answer");
    expect(codexAnswers(all)).toHaveLength(1);
  }, 120_000);

  it("a Codex signed in to a plan whose default model runs on another provider waits for the owner", async () => {
    const w = await start("unlisted", {}, false, { codex: "signed-in", codexProvider: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words seventeen");
    expect((await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex")).toMatchObject({ models: { default: expect.stringContaining("vendor-chat") }, snapshot: { billing: "subscription" } });
    expect(labelOf(await waits(w, chat, "claude"), "codex")).toContain("(billing unknown)");
  }, 120_000);

  it.each(["own-key", "unread", "signed-out"] as const)("an open card raised to No limits reads the sign-in again: a Codex that is %s by then waits", async later => {
    const w = await start("unlisted", {}, false, { codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words eighteen");
    const card = offers(await settled(w, chat, rows => offers(rows).length === 1, "the limit card"))[0];
    expect(labelOf(card, "codex")).toContain("(your plan)");
    codexSignIn(w.home, later);
    await raiseOpen(w, chat);
    // long enough for a switch by itself to have been sent
    await new Promise(resolve => setTimeout(resolve, 5000));
    await waits(w, chat, "claude");
  }, 120_000);

  it.each(["api_key", "omit"] as const)("a Claude whose own sign-in does not prove a plan (%s) waits for the owner, also once the chat is raised", async claude => {
    const w = await start("unlisted", {}, false, { claude });
    const chat = await bot(w, { instanceId: "codex", model: (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex").models.default }, true);
    await send(w, chat, "switch words nineteen");
    await waits(w, chat, "codex");
    const lower = await bot(w, { instanceId: "codex", model: (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex").models.default }, false);
    await send(w, lower, "switch words twenty");
    await settled(w, lower, rows => offers(rows).length === 1, "the limit card");
    await raiseOpen(w, lower);
    await new Promise(resolve => setTimeout(resolve, 5000));
    await waits(w, lower, "codex");
  }, 120_000);

  async function reported(w: World, chat: { id: string }) {
    const made = await call(w, "POST", "/api/routines", { botId: chat.id, name: "Report", prompt: "Prepare report", enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } });
    expect(made.status).toBe(201);
    const id = made.body.routine.id;
    expect((await call(w, "POST", `/api/routines/${id}/run`)).status).toBe(201);
    const receipt = async () => (await call(w, "GET", "/api/routines")).body.runs.find((r: any) => r.routineId === id);
    const done = async () => {
      await until(async () => ["completed", "failed"].includes((await receipt())?.status), "routine result", 35000);
      return receipt();
    };
    return { receipt, done };
  }
  const runReport = async (w: World, chat: { id: string }) => (await reported(w, chat)).done();

  it.each(["BEDROCK", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD", "GATEWAY", "MANTLE", "third_party"])(
    "routine payment leaves Claude provider %s unknown", async provider => {
      const w = world = await boot(false, "claude", { configure(config) {
        config.instances.claude.environment = provider === "third_party" ? { FAKE_CLAUDE_AUTH_METHOD: provider }
          : { FAKE_CLAUDE_AUTH_METHOD: "api_key", ["CLAUDE_CODE_USE_" + provider]: "1" };
      } });
      const run = await runReport(w, await bot(w, { instanceId: "claude", model: CLAUDE }, false));
      expect(run.status).toBe("completed");
      expect(run.payer).toEqual({ kind: "unknown" });
    }, 120_000);

  it("routine payment leaves a run unknown when the sign-in is not read again at its launch", async () => {
    const w = world = await boot(false, "claude", { configure(config, home) {
      const gate = join(home, "auth-ready");
      writeFileSync(gate, "");
      config.instances.claude.environment = { FAKE_CLAUDE_AUTH_GATE: gate };
    } });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await call(w, "GET", "/api/instances");
    rmSync(join(w.home, "auth-ready"));
    const run = await runReport(w, chat);
    expect(run.status).toBe("completed");
    expect(run.payer).toEqual({ kind: "unknown" });
  }, 120_000);

  it.each([["own-key"], ["signed-in"]] as const)("routine payment stays unknown when a Codex run waited for a folder (%s by its launch)", async later => {
    const w = await start("unlisted", {}, false, { codex: "signed-in", holder: true });
    const folder = join(w.home, "shared");
    mkdirSync(folder);
    const codex = (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex");
    const chat = await bot(w, { instanceId: "codex", model: codex.models.default }, false), other = await bot(w, { instanceId: "holder", model: CLAUDE }, false);
    for (const row of [chat, other]) expect((await call(w, "PATCH", `/api/bots/${row.id}`, { cwd: folder })).status).toBe(200);
    expect((await call(w, "PATCH", `/api/bots/${other.id}/tasks/${other.threadId}`, { cwd: folder })).status).toBe(200);
    await send(w, other, "hold the folder");
    await until(() => busy(w, other.id), "the holder works");
    await call(w, "GET", "/api/instances"); // the plan was read a moment before the run
    const { receipt, done } = await reported(w, chat);
    await until(async () => (await receipt())?.seatWait?.kind !== undefined, "the run waits for the folder", 45_000);
    codexSignIn(w.home, later);
    writeFileSync(join(w.home, "holder.gate"), "");
    const run = await done();
    expect(run.status).toBe("completed");
    expect(run.seatGrantedAt).toBeGreaterThan(0);
    expect(run.payer).toEqual({ kind: "unknown" });
  }, 120_000);

  it.each([["claude.ai", { kind: "subscription", name: "Claude" }], ["api_key", { kind: "unknown" }]] as const)(
    "routine payment compares the sign-in at the launch with the one before it (%s by then)", async (later, payer) => {
      const w = world = await boot(false, "claude", { configure(config, home) {
        const cli = join(home, "claude-one.mjs");
        writeFileSync(join(home, "claude.mode"), "claude.ai");
        writeFileSync(cli, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv.includes('auth')) while (existsSync(${JSON.stringify(join(home, "claude.hold"))})) { writeFileSync(${JSON.stringify(join(home, "claude.held"))}, ''); await new Promise(resolve => setTimeout(resolve, 20)); }
process.env.FAKE_CLAUDE_AUTH_METHOD = readFileSync(${JSON.stringify(join(home, "claude.mode"))}, 'utf8');
process.argv[1] = ${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))};
await import(pathToFileURL(process.argv[1]).href);
`);
        chmodSync(cli, 0o755);
        config.instances.claude.config.cli = cli;
        config.instances.claude.environment = { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["gate", join(home, "finish")], ["text", "Report ready"]]]) };
      } });
      const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
      await call(w, "GET", "/api/instances");
      writeFileSync(join(w.home, "claude.hold"), "");
      const { done } = await reported(w, chat);
      await until(() => existsSync(join(w.home, "claude.held")), "the sign-in is read at the launch", 30_000);
      writeFileSync(join(w.home, "claude.mode"), later);
      rmSync(join(w.home, "claude.hold"));
      await new Promise(resolve => setTimeout(resolve, 5_000));
      writeFileSync(join(w.home, "finish"), "");
      const run = await done();
      expect(run.status).toBe("completed");
      expect(run.payer).toEqual(payer);
    }, 120_000);

  it("routine payment reads the sign-in when a run starts and no window asked for it", async () => {
    let gate = "", finish = "";
    const w = world = await boot(false, "claude", { configure(config, home) {
      gate = join(home, "auth-ready"); finish = join(home, "finish");
      config.instances.claude.environment = { FAKE_CLAUDE_AUTH_GATE: gate, FAKE_CLAUDE_SCRIPT: JSON.stringify([[["gate", finish], ["text", "Report ready"]]]) };
    } });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    // every check made so far has given up unanswered (8 s in the driver), so nothing known can name the plan
    await new Promise(resolve => setTimeout(resolve, 20_000));
    setTimeout(() => writeFileSync(gate, ""), 1_500);
    setTimeout(() => writeFileSync(finish, ""), 8_000);
    const run = await runReport(w, chat);
    expect(run).toMatchObject({ status: "completed", output: expect.stringContaining("Report ready") });
    expect(run.payer).toEqual({ kind: "subscription", name: "Claude" });
  }, 120_000);

  it("routine payment leaves a run unknown, and on time, when its sign-in check never answers", async () => {
    const w = world = await boot(false, "claude", { configure(config, home) {
      config.instances.claude.environment = { FAKE_CLAUDE_AUTH_GATE: join(home, "never") };
    } });
    const run = await runReport(w, await bot(w, { instanceId: "claude", model: CLAUDE }, false));
    expect(run.status).toBe("completed");
    expect(run.payer).toEqual({ kind: "unknown" });
  }, 120_000);

  it.each([
    ["nothing over it", undefined, { kind: "own-key", name: "Anthropic" }],
    ["the owner's own address", { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/other" } }, { kind: "unknown" }],
    ["the owner's own key", { env: { ANTHROPIC_API_KEY: "fixture-other" } }, { kind: "unknown" }],
    ["another provider", { env: { CLAUDE_CODE_USE_VERTEX: "1" } }, { kind: "unknown" }],
    ["a key helper", { apiKeyHelper: "echo fixture" }, { kind: "unknown" }],
  ] as const)("routine payment names a picked Anthropic key only when Claude ran on it (%s)", async (_, settings, payer) => {
    const w = world = await boot(false, "claude", { configure(config, home) {
      config.modelProviders = { bank: JSON.stringify([{ id: "own-key", preset: "anthropic", label: "My key", enabled: true, key: ["sk", "ant", "api03", "fixture0000000000"].join("-"), revision: "r1" }]) };
      mkdirSync(join(home, ".murage", "provider-catalogs"), { recursive: true });
      writeFileSync(join(home, ".murage", "provider-catalogs", "own-key.json"), JSON.stringify({ revision: "r1", catalog: { connectionId: "own-key", fetchedAt: Date.now(), stale: false, assurance: "catalog-only",
        models: [{ connectionId: "own-key", preset: "anthropic", id: CLAUDE, label: "Saved key model", enabled: true, chatEligible: true, capabilities: { chat: true, tools: true }, outputModalities: ["text"] }] } }));
      if (settings) { mkdirSync(join(home, ".claude"), { recursive: true }); writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings)); }
    } });
    const run = await runReport(w, await bot(w, { instanceId: "claude", model: CLAUDE, connectionId: "own-key" }, false));
    expect(run.status).toBe("completed");
    expect(run.payer).toEqual(payer);
  }, 120_000);

  it.each([[false, { kind: "subscription", name: "ChatGPT" }], [true, { kind: "unknown" }]] as const)("routine payment names the ChatGPT plan only at its own address (moved %s)", async (moved, payer) => {
    const w = await start("unlisted", {}, false, { codex: "signed-in" });
    if (moved) { mkdirSync(join(w.home, ".codex"), { recursive: true }); writeFileSync(join(w.home, ".codex", "config.toml"), 'openai_base_url = "http://127.0.0.1:9/v1"\n'); }
    const codex = (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex");
    const run = await runReport(w, await bot(w, { instanceId: "codex", model: codex.models.default }, false));
    expect(run.status).toBe("completed");
    expect(run.payer).toEqual(payer);
  }, 120_000);

  it.each([false, true])("routine payer uses the provider charge only on a proven Flux route (override %s)", async override => {
    const w = world = await boot(true, null, { configure(config, home) {
      config.instances.fuigo = { driver: "fuigoAgent", displayName: "Work", config: { cli: standIn(home, "fuigo", PLAN), fullAuto: false },
        environment: { FAKE_ACP_USAGE_ROOT: "fuigo" } };
      if (override) writeFileSync(join(home, ".fuigo", "config.toml"), '[model."flux-auto"]\nmodel = "another"\n');
    } });
    const run = await runReport(w, await bot(w, { instanceId: "fuigo", model: "flux-auto" }, false));
    expect(run.status).toBe("completed");
    expect(run.payer).toEqual(override ? { kind: "unknown" } : { kind: "flux", name: "Flux", charge: 0.25 });
  }, 120_000);

  it.each([
    ["claude.ai", "unknown", true], ["api_key", "own-key", false], ["omit", "unknown", false],
  ] as const)("routine payer follows the working account (%s, %s, backup %s)", async (claude, kind, backup) => {
    const w = await start("unlisted", {}, false, { claude });
    const target = { instanceId: "claude", model: CLAUDE };
    const primary = (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex");
    const chat = await bot(w, backup ? { instanceId: "codex", model: primary.models.default } : target, false);
    if (backup) expect((await call(w, "PUT", `/api/bots/${chat.id}/limit-backup`, { selection: target, routines: true })).status).toBe(200);
    const run = await runReport(w, chat);
    expect(run).toMatchObject({ status: "completed", output: expect.stringContaining(CLAUDE_SAYS) });
    if (backup) expect(run.limitWait?.n).toBe(1);
    expect(run.payer).toEqual(kind === "unknown" ? { kind } : { kind, name: "Anthropic" });
    if (!backup) return;
    // The next run finds the main engine at its limit and starts on the backup at once.
    const next = await runReport(w, chat);
    expect(next).toMatchObject({ status: "completed", output: expect.stringContaining(CLAUDE_SAYS) });
    expect(next.limitWait).toBeUndefined();
    expect(next.payer).toEqual({ kind: "unknown" });
  }, 120_000);

  it("a Claude signed in to a plan takes over by itself", async () => {
    const w = await start("unlisted", {}, false, { claude: "claude.ai" });
    const chat = await bot(w, { instanceId: "codex", model: (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex").models.default }, true);
    await send(w, chat, "switch words twenty-one");
    const all = await settled(w, chat, rows => claudeAnswers(rows).length > 0 || offers(rows).length > 0, "the switched answer");
    expect(claudeAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(offers(all)).toEqual([]);
  }, 120_000);

  it.each(["the owner's own settings", "the settings of the chat's folder"])("a Claude that %s send to another provider waits for the owner", async where => {
    const w = await start("unlisted", {}, false, { claude: "oauth_token" });
    const own = where.startsWith("the owner's"), folder = own ? w.home : join(w.home, "work");
    mkdirSync(join(folder, ".claude"), { recursive: true });
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "fixture" } }));
    const chat = await bot(w, { instanceId: "codex", model: (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex").models.default }, true);
    if (!own) expect((await call(w, "PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, { cwd: folder })).status).toBe(200);
    await send(w, chat, "switch words twenty-two");
    expect(labelOf(await waits(w, chat, "codex"), "claude")).toContain("(billing unknown)");
  }, 120_000);

  it.each(["before choice", "before submission"])("a legacy home pin blocks paid Claude settings %s", async when => {
    const late = when === "before submission";
    const first = await start("unlisted", {}, false, { claude: "claude.ai", holder: late });
    const chat = await bot(first, { instanceId: "codex", model: (await call(first, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "codex").models.default }, !late);
    const holder = late && await bot(first, { instanceId: "holder", model: CLAUDE }, false);
    // Only older chats have the home pin. Restore one and let the server launch it normally.
    const stopped = new Promise(resolve => first.child.once("exit", resolve));
    first.child.kill("SIGTERM");
    await stopped;
    const home = first.home, file = join(home, ".murage", "bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
    for (const saved of bots) if (saved.id === chat.id || holder && saved.id === holder.id) saved.tasks[0].cwd = null;
    writeFileSync(file, JSON.stringify(bots));
    const w = world = await boot(true, null, { home });
    const paid = () => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "fixture" } }));
    };
    if (!late) paid();
    await send(w, chat, "switch from home");
    if (holder) {
      expect(labelOf(await waits(w, chat, "codex"), "claude")).toContain("(your plan)");
      await send(w, holder, "hold home");
      await until(() => busy(w, holder.id), "holder started");
      await raiseOpen(w, chat);
      await until(async () => (await call(w, "GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === chat.id).tasks[0].waitingFor?.resource === "working-folder", "the switch waits for home");
      paid();
      writeFileSync(join(home, "holder.gate"), "");
    }
    const all = await settled(w, chat, rows => claudeAnswers(rows).length > 0 || offers(rows).some(row => !row.card.answered), "the switch decision");
    expect(claudeAnswers(all)).toHaveLength(0);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "codex" });
    expect(labelOf(offers(all).find(row => !row.card.answered), "claude")).toContain("(billing unknown)");
    expect((await call(w, "GET", `/api/instances?billingFor=${chat.threadId}`)).body.subscriptions).not.toContain("claude");
  }, 120_000);

  /** A chat whose switch to Codex waits for the folder that another chat of the same bot holds, until `holder.gate`. */
  async function waitingSwitch(words: string) {
    const w = await start("unlisted", {}, false, { codex: "signed-in", holder: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    const other = (await call(w, "POST", `/api/bots/${chat.id}/tasks`, { title: "Same folder" })).body.task.threadId as string;
    const folder = join(w.home, "shared");
    mkdirSync(folder);
    expect((await call(w, "PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, { cwd: folder })).status).toBe(200);
    expect((await call(w, "PATCH", `/api/bots/${chat.id}/tasks/${other}`, { cwd: folder, modelSelection: { instanceId: "holder", model: CLAUDE } })).status).toBe(200);
    const waitsFor = async (threadId: string) => (await call(w, "GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === chat.id).tasks.find((t: any) => t.threadId === threadId).waitingFor?.resource;
    await send(w, chat, words);
    await until(async () => (await busy(w, chat.id)) === true, "the first turn");
    await send(w, { id: chat.id, threadId: other }, "hold the folder");
    await until(async () => (await waitsFor(other)) === "working-folder", "the holder waits its turn", 45_000);
    writeFileSync(join(w.home, "claude.gate"), "");
    await until(async () => (await waitsFor(chat.threadId)) === "working-folder", "the switched message waits for the folder", 45_000);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "codex" });
    return { w, chat };
  }

  it("a switch that waited for a shared folder reads the sign-in again before it is sent: on a key by then, the owner gets the card", async () => {
    const { w, chat } = await waitingSwitch("switch words twenty-three");
    codexSignIn(w.home, "own-key");
    writeFileSync(join(w.home, "holder.gate"), "");
    const card = await waits(w, chat, "claude");
    expect(lines(await messages(w, chat.threadId))).toContain("Murage could not confirm your plan, so it did not send your message to Codex.");
    expect(labelOf(card, "codex")).toContain("(your key)");
    expect((await choose(w, chat.threadId, card, "codex")).status).toBeLessThan(300);
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0, "the picked answer");
    expect(codexAnswers(all)).toHaveLength(1);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
  }, 120_000);

  it("Stop while the sign-in is read again: nothing is sent or offered, and the chat takes the next message", async () => {
    const { w, chat } = await waitingSwitch("switch words twenty-six");
    writeFileSync(join(w.home, "codex.hold"), "");
    writeFileSync(join(w.home, "holder.gate"), "");
    await until(() => existsSync(join(w.home, "codex.held")), "the sign-in is being read", 45_000);
    expect((await call(w, "POST", `/api/bots/${chat.id}/interrupt`, { threadId: chat.threadId })).status).toBeLessThan(300);
    rmSync(join(w.home, "codex.hold"));
    const stopped = await settled(w, chat, () => true, "the stopped chat is free again");
    expect(codexAnswers(stopped), JSON.stringify(lines(stopped))).toEqual([]);
    expect(offers(stopped)).toEqual([]);
    await send(w, chat, "the next message");
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0 || offers(rows).length > 0, "the next message is taken");
    expect(all.filter(m => m.role === "user")).toHaveLength(2);
  }, 120_000);

  it.each(["own-key", "unread"] as const)("an open card that showed a Codex as %s reads the sign-in again when it is shown, and goes on by itself on the plan once the chat is raised", async codex => {
    const w = await start("unlisted", {}, false, { codex });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, false);
    await send(w, chat, "switch words twenty-four");
    const card = offers(await settled(w, chat, rows => offers(rows).length === 1, "the limit card"))[0];
    expect(labelOf(card, "codex")).not.toContain("(your plan)");
    codexSignIn(w.home, "signed-in");
    if (codex === "own-key") {
      await until(async () => String(labelOf(offers(await messages(w, chat.threadId))[0], "codex")).includes("(your plan)"), "the card says who pays now", 20_000);
      expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "claude" });
    }
    await raiseOpen(w, chat);
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0, "the switched answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(offers(all)).toHaveLength(1);
    expect(offers(all)[0].card.answered).toContain("(your plan)");
  }, 120_000);

  it("the plan it switched to refuses before anything was sent: the next plan answers the same message once, with no card", async () => {
    const w = await start("unlisted", {}, false, { codex: "signed-in", codexSecond: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    writeFileSync(join(w.home, "codex.broken"), "");
    await send(w, chat, "switch words twenty-five");
    const all = await settled(w, chat, rows => codexAnswers(rows).length > 0 || offers(rows).length > 0, "the next plan's answer");
    expect(codexAnswers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(offers(all)).toEqual([]);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
    expect(lines(all).filter(line => line.endsWith("could not start, so it did not take over. Your message was not sent to it."))).toHaveLength(1);
    expect(await onNow(w, chat.id, chat.threadId)).toMatchObject({ instanceId: "codexTwo" });
  }, 120_000);
});
