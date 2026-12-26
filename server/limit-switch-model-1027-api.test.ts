// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The limit switch through the real server: Claude meets its usage limit and Murage moves the message to Fuigo by itself. Fuigo's own list
// (`fuigo models`) speaks for the owner's Fuigo home; a session answers for the home it starts in. The stand-in below keeps the two apart
// the way Fuigo 1.0.53 does: a `chatgpt/` model is in a session's list only where that home holds the plan sign-in, or its config has a table for it.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FUIGO_SIGN_IN_SENTENCES } from "../shared/fuigo-sign-in.ts";
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { boot, call, posixOnly, SERVER_DIR, until, type World } from "./testing/bots-route.http-fixture.ts";

const PLAN = "chatgpt/gpt-6.2-astra";
const CLAUDE = "claude-sonnet-5-5";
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
interface Setup { fluxKey?: boolean; codex?: "signed-in" | "signed-out"; connection?: boolean }
async function start(state: Home, refuses: { fuigo?: Refusal; second?: boolean } = {}, second = false, setup: Setup = {}): Promise<World> {
  const model = state === "keyed" ? KEYED : PLAN;
  world = await boot(setup.fluxKey !== false, null, { configure: (config, home) => {
    const fuigo = join(home, ".fuigo");
    writeFileSync(join(fuigo, "config.toml"), `[models]\ndefault = "${model}"\n${state === "keyed" ? `\n[model."${KEYED}"]\nmodel = "${KEYED}"\n` : ""}`);
    if (state === "signed-in") { mkdirSync(join(fuigo, "subscriptions")); writeFileSync(join(fuigo, "subscriptions", "chatgpt.json"), "{}"); }
    config.instances = {
      claude: { driver: "claudeAgent", config: { cli: join(SERVER_DIR, "testing", "fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["limit429", String(Math.floor(Date.now() / 1000) + 7200)]]]) } },
      fuigo: { driver: "fuigoAgent", displayName: "Fuigo", config: { cli: standIn(home, "fuigo", model, refuses.fuigo), fullAuto: false } },
      ...(second ? { second: { driver: "fuigoAgent", displayName: "Second engine", config: { cli: standIn(home, "second", model, refuses.second), fullAuto: false } } } : {}),
      ...(setup.codex ? { codex: { driver: "codex", displayName: "Codex", config: { cli: FAKE_CODEX }, environment: { FAKE_CODEX_MODE: setup.codex === "signed-in" ? "happy" : "logged-out" } } } : {}),
    };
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
async function bot(w: World, selection: { instanceId: string; model: string }, noLimits: boolean) {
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

posixOnly("the engine a limit switch picks can really run its model", () => {
  it("a default no session offers: Murage picks Flux Auto, the message is answered once, and no card is posted at No limits", async () => {
    const w = await start("unlisted");
    expect((await rowOf(w)).models.default).toBe("flux-auto");
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words one");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toEqual([]);
    expect(all.filter(m => m.role === "user")).toHaveLength(1);
    expect(prompts(w, "switch words one")).toHaveLength(1);
    expect(setTo(w)).not.toContain(PLAN);
    // a new bot on the engine default
    const born = await call(w, "POST", "/api/bots", { name: "Newborn" });
    if (born.body.bot.modelSelection.instanceId === "fuigo") expect(born.body.bot.modelSelection.model).toBe("flux-auto");
    expect(ownerFuigo(w.home)).toEqual(before);
  }, 120_000);

  it("a real plan sign-in keeps its model as the default; a No limits chat, whose private home has no sign-in, goes on with Flux Auto", async () => {
    const w = await start("signed-in");
    expect((await rowOf(w)).models.default).toBe(PLAN);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words two");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the switched answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toEqual([]);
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

  it("the engine it switched to refuses before anything was sent: the next allowed engine answers the same message once", async () => {
    const w = await start("unlisted", { fuigo: true }, true);
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words five");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || failed(rows).length > 0, "the next engine's answer");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(answers(all)).toHaveLength(1);
    expect(offers(all)).toEqual([]);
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
    const all = await settled(w, chat, rows => offers(rows).length > 0 || failed(rows).length > 0, "the card with what is left");
    expect(failed(all), JSON.stringify(lines(all))).toEqual([]);
    expect(offers(all)).toHaveLength(1);
    expect(offered(offers(all)[0])).toEqual([]);
    expect(offers(all)[0].card.subtitle).toContain("Your message is kept");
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

  it("the same with a Flux key: the message goes to Fuigo first", async () => {
    const w = await start("unlisted", {}, false, { codex: "signed-in" });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words nine");
    const all = await settled(w, chat, rows => answers(rows).length > 0 || codexAnswers(rows).length > 0, "the switched answer");
    expect(answers(all), JSON.stringify(lines(all))).toHaveLength(1);
    expect(codexAnswers(all)).toEqual([]);
    expect(prompts(w, "switch words nine")).toHaveLength(1);
  }, 120_000);

  it("no Flux key, but a key for another AI service: Fuigo goes first and runs that service's model", async () => {
    const w = await start("unlisted", {}, false, { fluxKey: false, codex: "signed-in", connection: true });
    const chat = await bot(w, { instanceId: "claude", model: CLAUDE }, true);
    await send(w, chat, "switch words ten");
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
});
