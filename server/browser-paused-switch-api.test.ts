// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner picks another browser, or presses Authorize connection, while older chats of the same bot still hold paused browser steps.
// Real server over HTTP, the real extension broker and the real native host; the saved browser tasks are the shape seen on a computer
// where the switch never ended: two paused tasks in two older chats with no sites, more stopped ones, no profile stored yet.
// Declared fakes, none of them the thing under test: the fake Claude CLI, the native-messaging registration, the extension's answers.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { runNativeHost, readHostConfig, FrameDecoder, encodeFrame } from "../electron/browser-extension-host.mjs";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { makePrivateTestSubdirectory, writePrivateTestFile } from "./testing/private-test-dir.ts";

// The broker socket must stay under the 100-byte Unix limit: a short runtime root outside the fixture's data dir.
const runtimeRoot = mkdtempSync(join(process.platform === "win32" ? tmpdir() : realpathSync("/tmp"), "bpsw-"));
const gate = join(runtimeRoot, "let-go");
const heldReply = join(runtimeRoot, "reply-held");
const HELD = "HOLD-THIS-TURN";
const instrumentation = `
const { registerHooks } = await import('node:module');
process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT = ${JSON.stringify(runtimeRoot)};
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-extension-registration.mjs')) return { format: 'module', shortCircuit: true, source: "export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}" };
  return nextLoad(url, context);
} });
`;
const PROFILE = "fixture_profile";
const CAPABILITIES = ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "unexpected_input_pause", "engine_cdp_v1", "ordered_requests_v1", "app_resume_v1"];
type Task = { generation: number; state: string; tabs: { tabId: number; navigationEpoch: number; origin: string; url: string }[] };
const chromeTasks = new Map<string, Task>();
const received: string[] = [];
/** A test holds Chrome's answer to one command here until it lets go. */
let hold: { on: (bindingId: string, operation: string) => boolean; until: Promise<void>; tabThere: boolean; crossing: boolean } | undefined;
const holdAnswer = (on: NonNullable<typeof hold>["on"], tabThere = false, crossing = false) => {
  let letGo!: () => void, reached = false;
  hold = { on: (bindingId, operation) => !reached && on(bindingId, operation) && (reached = true), until: new Promise<void>((resolve) => { letGo = resolve; }), tabThere, crossing };
  return { letGo: () => { letGo(); }, reached: () => vi.waitFor(() => expect(reached, "setup: Chrome was not asked").toBe(true), { timeout: 20_000 }) };
};

function connectChrome(profileId = PROFILE) {
  const config = readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("native-host.json"));
  if (!config) throw new Error("the broker never wrote its native host config");
  const input = new PassThrough(), output = new PassThrough();
  const take = (value: any, late = false): void => {
    if (value?.type !== "command") return;
    // `crossing`: Chrome's answer was already on its way when the owner's Pause was sent, so the Pause reaches Chrome only after it.
    const crossing = hold?.crossing;
    if (crossing && !late && value.operation === "pause") { void hold!.until.then(() => setTimeout(() => take(value, true), 50)); return; }
    received.push(`${value.bindingId} ${value.operation}`);
    const held = hold?.on(value.bindingId, value.operation) ? hold.until : undefined;
    const write = (rest: object) => input.write(encodeFrame({ version: 1, type: "response", id: value.id, bindingId: value.bindingId, generation: value.generation, ...rest }));
    // As the extension does (runtime.mjs active()): a bind whose task was stopped while its tab was being made is refused.
    // That task has no tab. Once the tab is in it (addTab), the same bind answers with the task as it is by then.
    const tabThere = hold?.tabThere;
    const answer = (rest: object) => { if (!held) write(rest); else void held.then(() => { const now = chromeTasks.get(value.bindingId);
      if (crossing || value.operation !== "bind" || !now || now.state === "active") return write(rest);
      if (tabThere) return write({ result: structuredClone(now) });
      now.tabs = []; write({ error: { code: "binding_inactive", message: "Binding inactive." } }); }); };
    let task = chromeTasks.get(value.bindingId);
    // As the extension does (runtime.mjs): only a bind creates a task; anything else on an id it does not hold is refused.
    if (!task && value.operation !== "bind") { answer({ error: { code: "unknown_binding", message: "Unknown binding." } }); return; }
    if (!task) { task = { generation: 1, state: "active", tabs: [{ tabId: 100 + chromeTasks.size, navigationEpoch: 1, origin: "null", url: "about:blank" }] }; chromeTasks.set(value.bindingId, task); }
    const event = (name: string, data: object = {}) => input.write(encodeFrame({ version: 1, type: "event", bindingId: value.bindingId, generation: task.generation, event: name, data }));
    // As the extension does: each of these moves the generation, and the event goes out before the answer. The owner took the tab back
    // before a Resume (a blank tab would be refused, and that refusal is a Stop, not what these rows are about).
    const act = { stop: "stopped", pause: "paused", resume: "resumed" }[value.operation as string];
    if (act) { task.generation++; task.state = act === "resumed" ? "active" : act; if (act === "resumed") task.tabs = []; event(act, act === "resumed" ? { resumedAt: task.generation } : {}); }
    answer({ result: structuredClone(task) });
  };
  const decoder = new FrameDecoder((value: any) => take(value));
  output.on("data", (chunk: Buffer) => decoder.push(chunk));
  const host = runNativeHost({ input, output, config: readHostConfig(join(runtimeRoot, config)) });
  input.write(encodeFrame({ version: 1, type: "hello", profileId, browser: "chrome", extensionVersion: "1", capabilities: CAPABILITIES }));
  return { stop: () => host.stop(),
    /** The owner's own button in the extension's side panel: nothing the app asked for. As the extension does (runtime.mjs fence()), the task
     * changes at once and the event follows only after the clean-up: `late` hands that moment to the test, so a bind can be answered first. */
    panel: (bindingId: string, event: "stopped" | "paused" | "resumed", late = false) => {
      const task = chromeTasks.get(bindingId)!; task.generation++; task.state = event === "resumed" ? "active" : event; if (event === "resumed") task.tabs = [];
      const generation = task.generation;
      const tell = () => { input.write(encodeFrame({ version: 1, type: "event", bindingId, generation, event, data: event === "resumed" ? { resumedAt: generation } : {} })); };
      if (!late) tell();
      return tell;
    } };
}

let fixture: VerificationServer, model: string, headers: Record<string, string> = {};
let chrome: ReturnType<typeof connectChrome> | undefined;
const api = async (method: string, path: string, body?: unknown, as = headers) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const liveBot = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id);
const states = async (id: string) => Object.fromEntries(((await api("GET", `/api/bots/${id}/browser-extension`)).body.bindings as any[]).map((b) => [b.bindingId, b.state]));
const inChat = async (id: string, threadId: string) => ((await api("GET", `/api/bots/${id}/browser-extension`)).body.bindings as any[]).filter((b) => b.threadId === threadId);
const texts = async (id: string, threadId: string): Promise<string> => JSON.stringify((await api("GET", `/api/threads/${threadId}/messages?bot=${id}`)).body);
const choice = async (id: string, query: string, rest: object) => {
  const preview = await api("GET", `/api/bots/${id}/browser-choice/preview?${query}`);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  return { browserChoice: { ...rest, baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } };
};
const authorize = (id: string, profile = PROFILE) => choice(id, `mode=chrome-extension&profile=${profile}&browser=chrome`, { mode: "chrome-extension", profile, browser: "chrome" });

const bots: { id: string; threadId: string; plain: string; unsure: string }[] = [];
const records: object[] = [];

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { env: { FAKE_CLAUDE_HOLD_MARKER: HELD, FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: heldReply }, instrumentationSource: instrumentation, portRange: { from: 20_151, span: 150 } });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
  const workspaceId = createHash("sha256").update(dataDirLeasePaths(fixture.info.dataDir).canonicalDataDir).digest("hex").slice(0, 24);
  for (const n of [0, 1]) {
    const { bot } = (await api("POST", "/api/bots", { name: "Switch fixture", modelSelection: { instanceId: "verification", model } })).body;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status).toBe(200);
    const plain = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Older chat" })).body.task.threadId;
    const unsure = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Oldest chat" })).body.task.threadId;
    // The owner is back in the bot's main chat, as opening it in the app does.
    expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).status).toBe(200);
    // The owner picked the extension tile; nothing is authorized yet, so no profile is stored.
    expect((await api("PATCH", `/api/bots/${bot.id}`, await choice(bot.id, "mode=chrome-extension", { mode: "chrome-extension" }))).status).toBe(200);
    bots.push({ id: bot.id, threadId: bot.threadId, plain, unsure });
    const record = (name: string, threadId: string, state: string, rest = {}) => {
      records.push({ context: { bindingId: `${name}_${n}`, workspaceId, botId: bot.id, threadId, clientId: "owner", profileId: PROFILE, generation: 4 }, state, sites: {}, ...rest });
    };
    record("plain", plain, "paused"); record("unsure", unsure, "paused", { pausedReason: "uncertain", outcomeUnknown: true });
    for (const old of ["old1", "old2", "old3", "old4"]) record(old, unsure, "stopped");
    // The second bot's own chat had its task stopped by an earlier switch.
    if (n === 1) record("main", bot.threadId, "stopped");
    // Chrome stayed open while Murage restarted: it still has the plain task's tab, and no longer knows one of the stopped tasks.
    chromeTasks.set(`plain_${n}`, { generation: 5, state: "paused", tabs: [{ tabId: 10 + n, navigationEpoch: 3, origin: "https://shop.test", url: "https://shop.test/cart" }] });
    chromeTasks.set(`unsure_${n}`, { generation: 5, state: "paused", tabs: [] });
    for (const old of ["old1", "old2", "old3"]) chromeTasks.set(`${old}_${n}`, { generation: 5, state: "stopped", tabs: [] });
  }
  const folder = join(fixture.info.dataDir, "browser-extension"), file = join(folder, "state.json");
  makePrivateTestSubdirectory(folder); if (process.platform !== "win32") chmodSync(folder, 0o700);
  writePrivateTestFile(file, JSON.stringify({ version: 2, bindings: records }));
  expect((await api("POST", `/api/bots/${bots[0]!.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await vi.waitFor(() => expect(readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).some((n) => n.endsWith("native-host.json"))).toBe(true), { timeout: 15_000 });
  chrome = connectChrome();
  for (const [n, bot] of bots.entries()) await vi.waitFor(async () => expect(await states(bot.id), "setup: the saved paused tasks are not there")
    .toMatchObject({ [`plain_${n}`]: "paused", [`unsure_${n}`]: "paused", [`old4_${n}`]: "stopped" }), { timeout: 10_000 });
}, 90_000);
afterAll(async () => { writeFileSync(gate, ""); chrome?.stop(); await fixture?.close(); rmSync(runtimeRoot, { recursive: true, force: true }); });

it("a request without the owner's proof ends no paused step and switches nothing", async () => {
  const bot = bots[0]!, press = await authorize(bot.id);
  for (const refused of [await api("PATCH", `/api/bots/${bot.id}`, press, {}), await api("POST", `/api/bots/${bot.id}/browser-choice/switch-now`, { baseRevision: press.browserChoice.baseRevision }, {})])
    expect([401, 403, 404]).toContain(refused.status);
  expect(await states(bot.id)).toMatchObject({ plain_0: "paused", unsure_0: "paused" });
}, 30_000);

it("Authorize connection ends the paused steps of the bot's other chats and the switch happens at once", async () => {
  const bot = bots[0]!;
  const pressed = await api("PATCH", `/api/bots/${bot.id}`, await authorize(bot.id));
  expect(pressed.status, `the owner's press was refused: ${JSON.stringify(pressed.body).slice(0, 300)}`).toBe(200);
  const after = await liveBot(bot.id);
  expect({ profile: after.browserExtensionProfileId, pending: after.pendingBrowserChoice, closing: after.browserRelease }).toEqual({ profile: PROFILE, pending: undefined, closing: undefined });
  expect(await states(bot.id)).toMatchObject({ plain_0: "stopped", unsure_0: "stopped" });
  expect(received).toContain("plain_0 stop");
  // Only the chat whose step may not have finished hears about it, once.
  expect((await texts(bot.id, bot.unsure)).split("may not have finished").length - 1).toBe(1);
  expect(await texts(bot.id, bot.plain)).not.toContain("may not have finished");
  // The next owner turn really has the owner's browser.
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "look up the opening hours", threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => Object.entries(await states(bot.id)).filter(([id]) => !/_0$/.test(id)).map(([, state]) => state), { timeout: 20_000 }).toEqual(["active"]);
  await idle(bot.id, bot.threadId);
}, 60_000);

it("a running turn is not cut: the press waits for it, then the switch happens by itself", async () => {
  const bot = bots[1]!;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `${HELD} please`, threadId: bot.threadId })).status).toBe(202);
  const busy = async () => (await liveBot(bot.id)).tasks.find((task: any) => task.threadId === bot.threadId)?.busy === true;
  await expect.poll(busy, { timeout: 20_000 }).toBe(true);
  const pressed = await api("PATCH", `/api/bots/${bot.id}`, await authorize(bot.id));
  expect(pressed.status, JSON.stringify(pressed.body).slice(0, 300)).toBe(202);
  expect((await liveBot(bot.id)).pendingBrowserChoice).toMatchObject({ mode: "chrome-extension", profile: PROFILE });
  expect(await busy(), "the press cut the running turn").toBe(true);
  expect(existsSync(gate)).toBe(false);
  writeFileSync(gate, "");
  await expect.poll(async () => { const now = await liveBot(bot.id); return { profile: now.browserExtensionProfileId, pending: now.pendingBrowserChoice, closing: now.browserRelease }; },
    { timeout: 20_000, message: "the turn ended and the switch still did not happen" }).toEqual({ profile: PROFILE, pending: undefined, closing: undefined });
  expect(await states(bot.id)).toMatchObject({ plain_1: "stopped", unsure_1: "stopped" });
  // Authorize only sets the browser up: no chat's stopped task is started again, the press's own neither.
  expect((await inChat(bot.id, bot.threadId)).map((b) => [b.bindingId, b.state])).toEqual([["main_1", "stopped"]]);
  expect((await inChat(bot.id, bot.plain)).map((b) => b.state)).toEqual(["stopped"]);
}, 60_000);

const ownerSays = async (bot: { id: string; threadId: string }, text: string) => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => (await texts(bot.id, bot.threadId)).includes(text), { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((task: any) => task.threadId === bot.threadId)?.busy === true, { timeout: 20_000 }).toBe(false);
};
const startAgain = async (id: string, threadId: string) => {
  const newest = (await inChat(id, threadId)).at(-1);
  expect((await api("POST", `/api/bots/${id}/browser-extension/start-task`, { bindingId: newest.bindingId, threadId })).status).toBe(200);
};
it("a switch away and back, then Authorize: a stopped task stays stopped in every chat until the owner presses Start again", async () => {
  const bot = bots[0]!;
  expect((await inChat(bot.id, bot.threadId)).map((b) => b.state), "setup: the chat works in the owner's browser").toEqual(["active"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, await choice(bot.id, "mode=builtin", { mode: "builtin" }))).status).toBe(200);
  expect((await inChat(bot.id, bot.threadId)).map((b) => b.state)).toEqual(["stopped"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, await choice(bot.id, "mode=chrome-extension&browser=chrome", { mode: "chrome-extension", browser: "chrome" }))).status).toBe(200);
  expect((await inChat(bot.id, bot.threadId)).map((b) => b.state), "the tile alone authorizes nothing").toEqual(["stopped"]);
  expect((await api("PATCH", `/api/bots/${bot.id}`, await authorize(bot.id))).status).toBe(200);
  expect((await inChat(bot.id, bot.threadId)).map((b) => b.state), "Authorize started a stopped task").toEqual(["stopped"]);
  for (const other of [bot.plain, bot.unsure]) expect((await inChat(bot.id, other)).some((b) => b.state !== "stopped")).toBe(false);
  await startAgain(bot.id, bot.threadId);
  expect((await inChat(bot.id, bot.threadId)).map((b) => b.state)).toEqual(["stopped", "active"]);
}, 60_000);
it("a Stop the owner pressed stays final against the bot: its next turns start no new task", async () => {
  const bot = bots[0]!, running = (await inChat(bot.id, bot.threadId)).at(-1);
  expect(running?.state).toBe("active");
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: running.bindingId })).status).toBe(200);
  await ownerSays(bot, "please go on in my browser");
  const after = await inChat(bot.id, bot.threadId);
  expect(after.at(-1)).toMatchObject({ bindingId: running.bindingId, state: "stopped" });
}, 60_000);
it("Authorize that names a chat (an older window does) starts no stopped task, in that chat or another", async () => {
  const bot = bots[0]!, newest = async (threadId: string) => (await inChat(bot.id, threadId)).at(-1)?.state;
  expect((await liveBot(bot.id)).threadId, "setup: the server holds the main chat as open").toBe(bot.threadId);
  expect([await newest(bot.threadId), await newest(bot.plain), await newest(bot.unsure)]).toEqual(["stopped", "stopped", "stopped"]);
  const press = await authorize(bot.id);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { ...press.browserChoice, fromChat: bot.plain } })).status).toBe(200);
  expect([await newest(bot.threadId), await newest(bot.plain), await newest(bot.unsure)]).toEqual(["stopped", "stopped", "stopped"]);
}, 60_000);
it("Start again starts the chat it is pressed in, from its newest stopped task only, once; a late press returns the live task", async () => {
  const bot = bots[1]!, all = async () => (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings as any[];
  const start = (bindingId: string, threadId?: string) => api("POST", `/api/bots/${bot.id}/browser-extension/start-task`, { bindingId, ...(threadId ? { threadId } : {}) });
  const stop = async (bindingId: string) => expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId })).status).toBe(200);
  // The main chat's running task is stopped too, so all three chats hold stopped tasks only.
  for (const task of (await all()).filter((b) => b.state !== "stopped")) await stop(task.bindingId);
  const before = await all(), known = new Set(before.map((b) => b.bindingId));
  const chats = [bot.plain, bot.unsure, bot.threadId];
  expect(new Set(before.map((b) => b.threadId))).toEqual(new Set(chats));
  const started = async () => (await all()).filter((b) => !known.has(b.bindingId)).map((b) => [b.threadId, b.state, b.sites]);
  const newestIn = (rows: any[], threadId: string) => rows.filter((b) => b.threadId === threadId).at(-1);
  // A chat id that is not the task's: refused, nothing starts.
  expect((await start(newestIn(before, bot.plain).bindingId, bot.unsure)).status).toBe(409);
  expect(await started()).toEqual([]);
  const expected: unknown[] = [];
  for (const threadId of chats) {
    const rows = before.filter((b) => b.threadId === threadId), newest = rows.at(-1);
    // An older stopped task of a chat with nothing live starts nothing.
    for (const old of rows.slice(0, -1)) expect(await start(old.bindingId, threadId)).toMatchObject({ status: 409, body: { code: "not_newest" } });
    expect(await started(), "an older stopped task").toEqual(expected);
    // Two presses at once, as a double click sends them.
    const presses = await Promise.all([1, 2].map(() => start(newest.bindingId, threadId)));
    expect(presses.map((press) => press.status)).toEqual([200, 200]);
    expected.push([threadId, "active", {}]);
    expect(await started(), `the chat ${threadId}`).toEqual(expected);
  }
  // Late repeats: from the stopped task A while its replacement B lives, and after B was stopped as well.
  const a = newestIn(before, bot.plain), b = newestIn(await all(), bot.plain);
  expect((await start(a.bindingId, bot.plain)).status).toBe(200);
  expect(await started()).toEqual(expected);
  await stop(b.bindingId);
  expect(await start(a.bindingId, bot.plain)).toMatchObject({ status: 409, body: { code: "not_newest" } });
  expect((await all()).filter((row) => row.threadId === bot.plain && row.state !== "stopped")).toEqual([]);
}, 60_000);

/** The second bot answers in its main chat and works in the owner's browser there. The owner presses Authorize in that chat: it waits for the reply. */
const authorizeDuringReply = async () => {
  const bot = bots[1]!, busy = async () => (await liveBot(bot.id)).tasks.find((task: any) => task.threadId === bot.threadId)?.busy === true;
  let task = (await inChat(bot.id, bot.threadId)).at(-1);
  if (task.state === "stopped") {
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension/start-task`, { bindingId: task.bindingId })).status).toBe(200);
    task = (await inChat(bot.id, bot.threadId)).at(-1);
  }
  expect(task.state, "setup: the chat has a working task").toBe("active");
  rmSync(gate, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `${HELD} again`, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(busy, { timeout: 20_000 }).toBe(true);
  const press = async () => { const { browserChoice } = await authorize(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { ...browserChoice, fromChat: bot.threadId } })).status).toBe(202); };
  const act = (action: string, rest = {}) => api("POST", `/api/bots/${bot.id}/browser-extension`, { action, bindingId: task.bindingId, ...rest });
  const replyEnds = async () => { writeFileSync(gate, ""); await expect.poll(busy, { timeout: 20_000 }).toBe(false); };
  const switched = () => expect.poll(async () => { const now = await liveBot(bot.id); return [now.pendingBrowserChoice, now.browserRelease]; }, { timeout: 10_000, message: "the choice still waits" }).toEqual([undefined, undefined]);
  return { bot, task, press, act, replyEnds, switched };
};
/** The reply ended on a paused step, so the choice waits for the owner. */
const waitsForPause = async () => {
  const f = await authorizeDuringReply();
  await f.press();
  expect((await f.act("pause")).status).toBe(200);
  await f.replyEnds();
  expect((await liveBot(f.bot.id)).pendingBrowserChoice, "setup: the choice waits for the paused step").toMatchObject({ mode: "chrome-extension" });
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "paused" });
  return f;
};
it.each(["the app", "the extension's panel"])("a Stop pressed in %s after an Authorize that waited is the last word: the choice applies, no new task starts there", async (where) => {
  const f = await waitsForPause();
  if (where === "the app") expect((await f.act("stop")).status).toBe(200); else chrome!.panel(f.task.bindingId, "stopped");
  await f.switched();
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "stopped" });
}, 60_000);
it("a Stop of the reply itself after an Authorize that waited starts no new browser task in that chat", async () => {
  const f = await authorizeDuringReply();
  await f.press();
  expect((await api("POST", `/api/bots/${f.bot.id}/interrupt`, { threadId: f.bot.threadId, queueIds: [] })).status).toBe(200);
  await f.switched(); writeFileSync(gate, "");
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "stopped" });
}, 60_000);
it("an Authorize pressed after the Stop applies and leaves the task stopped", async () => {
  const f = await authorizeDuringReply();
  expect((await f.act("stop")).status).toBe(200);
  await f.press(); await f.replyEnds(); await f.switched();
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "stopped" });
}, 60_000);
it.each(["the app", "the extension's panel"])("Resume pressed in %s on the step a choice waits for: the switch happens, as the panel says", async (where) => {
  const f = await waitsForPause(), paused = (await inChat(f.bot.id, f.bot.threadId)).at(-1);
  if (where === "the app") expect((await f.act("resume", { generation: paused.generation })).status).toBe(200); else chrome!.panel(f.task.bindingId, "resumed");
  await f.switched();
  // The switch closed the old connection with its task; only Start again makes a new one.
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "stopped" });
}, 60_000);

/** The owner's three ways to stop a chat: its browser task in the app, the same in the extension's panel, and the reply itself. */
const stopIn = (bot: { id: string }, threadId: string, where: string, bindingId: string): Promise<unknown> => {
  if (where === "the extension's panel") { chrome!.panel(bindingId, "stopped"); return Promise.resolve(); }
  return where === "the app" ? api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId }).then((r) => expect(r.status).toBe(200))
    : api("POST", `/api/bots/${bot.id}/interrupt`, { threadId, queueIds: [] }).then((r) => expect(r.status).toBe(200));
};
/** The Stop has reached the server while Chrome's answer is still held: long enough for a press on the same machine. */
const accepted = () => new Promise((resolve) => setTimeout(resolve, 700));
const idle = async (id: string, threadId: string) => expect.poll(async () => (await liveBot(id)).tasks.find((task: any) => task.threadId === threadId)?.busy === true, { timeout: 20_000 }).toBe(false);
const freshChat = async (id: string) => (await api("POST", `/api/bots/${id}/tasks`, { title: "New chat" })).body.task.threadId as string;

it.each(["the app", "the extension's panel"])("a Stop pressed in %s while Chrome creates the chat's first task stays: the bot's next turn starts none", async (where) => {
  const bot = bots[0]!, threadId = await freshChat(bot.id), chat = { id: bot.id, threadId };
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the shop", threadId })).status).toBe(202);
  await chromeAnswer.reached();
  const [first] = await inChat(bot.id, threadId);
  const stop = stopIn(bot, threadId, where, first.bindingId); await accepted(); chromeAnswer.letGo(); await stop;
  await idle(bot.id, threadId);
  await ownerSays(chat, "please go on");
  expect((await inChat(bot.id, threadId)).map((b) => [b.bindingId, b.state]), "the owner's Stop was forgotten").toEqual([[first.bindingId, "stopped"]]);
}, 60_000);
it.each([["Stop", "stopped", "", false], ["Pause", "paused", "", false], ["Stop", "stopped", ", its tab already there,", true], ["Pause", "paused", ", its tab already there,", true]] as const)("a %s in the extension's panel that Murage hears of only after the chat's first task (%s%s) failed to start still counts", async (_press, event, _tab, tabThere) => {
  const bot = bots[0]!, threadId = await freshChat(bot.id), chat = { id: bot.id, threadId };
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind", tabThere);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the shop", threadId })).status).toBe(202);
  await chromeAnswer.reached();
  const [first] = await inChat(bot.id, threadId);
  const tell = chrome!.panel(first.bindingId, event, true); chromeAnswer.letGo();
  // The start has failed and the turn is over; only now does Chrome's own word arrive.
  await idle(bot.id, threadId); await accepted(); tell(); await accepted();
  await ownerSays(chat, "please go on");
  expect((await inChat(bot.id, threadId)).map((b) => [b.bindingId, b.state]), "the bot started again without the owner")
    // A pause whose tab Murage was never told of cannot be read back, and that is a Stop (failClosed): only the owner starts again there.
    .toEqual([[first.bindingId, tabThere ? "stopped" : event]]);
  if (event === "stopped" || tabThere) {
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension/start-task`, { bindingId: first.bindingId })).status).toBe(200);
    expect((await inChat(bot.id, threadId)).map((b) => b.state)).toEqual(["stopped", "active"]);
    return;
  }
  // The pause is one the owner can end: Resume in the app, and the same task works again.
  const [paused] = await inChat(bot.id, threadId);
  const resumed = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "resume", bindingId: first.bindingId, generation: paused.generation });
  expect(resumed.status, JSON.stringify(resumed.body).slice(0, 300)).toBe(200);
  await expect.poll(async () => (await inChat(bot.id, threadId)).map((b) => [b.bindingId, b.state]), { timeout: 10_000 }).toEqual([[first.bindingId, "active"]]);
}, 60_000);
it("a Pause pressed in the app while Chrome creates the chat's first task stays: the bot starts none until the owner resumes", async () => {
  const bot = bots[0]!, threadId = await freshChat(bot.id), chat = { id: bot.id, threadId };
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind", false, true);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the shop", threadId })).status).toBe(202);
  await chromeAnswer.reached();
  const [first] = await inChat(bot.id, threadId);
  // Chrome's answer to the first bind and its answer to the Pause cross; the press itself may be told of the clean-up.
  const pause = api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "pause", bindingId: first.bindingId, generation: first.generation });
  await accepted(); chromeAnswer.letGo(); await pause;
  await idle(bot.id, threadId); await accepted();
  await ownerSays(chat, "please go on");
  const after = await inChat(bot.id, threadId);
  expect(after.map((b) => b.bindingId), "the bot started again without the owner").toEqual([first.bindingId]);
  expect(["paused", "stopped"]).toContain(after[0].state);
}, 60_000);
it("a Stop of the reply while Chrome creates the chat's first task leaves no task, and the owner's next message starts one", async () => {
  const bot = bots[0]!, threadId = await freshChat(bot.id);
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the shop", threadId })).status).toBe(202);
  await chromeAnswer.reached();
  const [first] = await inChat(bot.id, threadId);
  const stop = stopIn(bot, threadId, "the reply", first.bindingId); await accepted(); chromeAnswer.letGo(); await stop;
  await idle(bot.id, threadId);
  await expect.poll(async () => (await inChat(bot.id, threadId)).length, { timeout: 10_000, message: "the stopped reply left a browser task" }).toBe(0);
  await ownerSays({ id: bot.id, threadId }, "please go on");
  expect((await inChat(bot.id, threadId)).map((b) => b.state)).toEqual(["active"]);
}, 60_000);

/** The chat has a working task, an older chat has one too, and the owner presses Authorize again while no reply runs. */
const authorizeAgain = async () => {
  const bot = bots[0]!, chats = [await freshChat(bot.id), await freshChat(bot.id)], [older, threadId] = chats as [string, string];
  for (const chat of chats) { await ownerSays({ id: bot.id, threadId: chat }, "open the shop"); expect((await inChat(bot.id, chat)).map((b) => b.state), "setup: a working task").toEqual(["active"]); }
  const [olderTask] = await inChat(bot.id, older), [task] = await inChat(bot.id, threadId);
  const press = async () => { const { browserChoice } = await authorize(bot.id); return api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { ...browserChoice, fromChat: threadId } }); };
  const settled = async (pressed: Promise<{ status: number }>) => { expect((await pressed).status).toBe(200); const now = await liveBot(bot.id); expect([now.pendingBrowserChoice, now.browserRelease, now.browserExtensionProfileId]).toEqual([undefined, undefined, PROFILE]); };
  return { bot, threadId, olderTask, task, press, settled };
};
it.each(["the app", "the extension's panel", "the reply"])("a Stop pressed in %s while the switch still waits for an older task is the last word, also after a new Authorize press", async (where) => {
  const f = await authorizeAgain();
  const chromeAnswer = holdAnswer((id, operation) => id === f.olderTask.bindingId && operation === "stop");
  const pressed = f.press(); await chromeAnswer.reached();
  const stop = stopIn(f.bot, f.threadId, where, f.task.bindingId); await accepted(); chromeAnswer.letGo(); await stop;
  await f.settled(pressed);
  expect((await inChat(f.bot.id, f.threadId)).map((b) => [b.bindingId, b.state]), "a task the owner had just stopped was replaced").toEqual([[f.task.bindingId, "stopped"]]);
  await f.settled(f.press());
  expect((await inChat(f.bot.id, f.threadId)).map((b) => b.state), "Stop, then a new Authorize press").toEqual(["stopped"]);
}, 60_000);
it.each(["the app", "the extension's panel"])("a Stop pressed in %s while Chrome creates the task of a Start again leaves no working task, now or at the bot's next turn", async (where) => {
  const f = await authorizeAgain(); await f.settled(f.press());
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind");
  const pressed = api("POST", `/api/bots/${f.bot.id}/browser-extension/start-task`, { bindingId: f.task.bindingId, threadId: f.threadId }); await chromeAnswer.reached();
  const next = (await inChat(f.bot.id, f.threadId)).at(-1); expect(next.bindingId).not.toBe(f.task.bindingId);
  const stop = stopIn(f.bot, f.threadId, where, next.bindingId); await accepted(); chromeAnswer.letGo(); await stop; await pressed;
  await ownerSays({ id: f.bot.id, threadId: f.threadId }, "please go on");
  expect((await inChat(f.bot.id, f.threadId)).filter((b) => b.state !== "stopped"), "a task runs that the owner had stopped").toEqual([]);
}, 60_000);

it("a refused Stop leaves Authorize pending and Start again creates a new task", async () => {
  const f = await authorizeDuringReply();
  await f.press();
  expect((await api("POST", `/api/bots/${f.bot.id}/interrupt`, { contract: 1, threadId: f.bot.threadId })).status).toBe(400);
  expect((await liveBot(f.bot.id)).pendingBrowserChoice).toBeDefined();
  await f.replyEnds(); await f.switched();
  expect((await inChat(f.bot.id, f.bot.threadId)).at(-1)).toMatchObject({ bindingId: f.task.bindingId, state: "stopped" });
  expect((await api("POST", `/api/bots/${f.bot.id}/browser-extension/start-task`, { bindingId: f.task.bindingId, threadId: f.bot.threadId })).status).toBe(200);
  const newest = (await inChat(f.bot.id, f.bot.threadId)).at(-1);
  expect(newest.bindingId).not.toBe(f.task.bindingId); expect(newest.state).toBe("active");
}, 60_000);

/** The connection to Chrome is lost while the chat's first task is being made, then comes back. Chrome holds what it made, paused (runtime.mjs connection()). */
it.each(["holds the task it made", "never got as far as making it", "holds the task, and the owner pressed Stop meanwhile"])("a connection lost while Chrome creates the chat's first task, and Chrome %s: nothing paused is left behind", async (chromeHas) => {
  const bot = bots[0]!, threadId = await freshChat(bot.id), chat = { id: bot.id, threadId };
  const chromeAnswer = holdAnswer((_id, operation) => operation === "bind");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the shop", threadId })).status).toBe(202);
  await chromeAnswer.reached();
  const [first] = await inChat(bot.id, threadId);
  chrome!.stop();
  if (chromeHas === "never got as far as making it") chromeTasks.delete(first.bindingId);
  else { const task = chromeTasks.get(first.bindingId)!; task.generation++; task.state = "paused"; }
  await idle(bot.id, threadId);
  const owner = chromeHas.endsWith("pressed Stop meanwhile");
  if (owner) expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: first.bindingId })).status).toBe(200);
  received.length = 0;
  chrome = connectChrome();
  await expect.poll(() => received.includes(`${first.bindingId} stop`), { timeout: 10_000, message: "Chrome was never told to stop the task it holds" }).toBe(true);
  await accepted();
  expect(chromeTasks.get(first.bindingId)?.state ?? "stopped").toBe("stopped");
  expect((await inChat(bot.id, threadId)).map((b) => [b.bindingId, b.state])).toEqual(owner ? [[first.bindingId, "stopped"]] : []);
  if (owner) return;
  await ownerSays(chat, "please go on");
  expect((await inChat(bot.id, threadId)).map((b) => b.state)).toEqual(["active"]);
}, 90_000);

/** A chat or a room where the bot met its stopped browser task (the card), and the owner pressed Start again. `press`: Continue as the window
 * that shows this moment sends it, whenever it arrives. */
const cardIn = async (where: string, shared = false) => {
  const bot = bots[0]!, room = where === "a room" ? (await api("POST", "/api/groups", { name: "Browser room", memberIds: shared ? bots.map(b => b.id) : [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group : undefined;
  if (!(await liveBot(bot.id)).browserExtensionProfileId) expect((await api("PATCH", `/api/bots/${bot.id}`, await authorize(bot.id))).status).toBe(200);
  const threadId: string = room?.threadId ?? await freshChat(bot.id), path = room ? `/api/groups/${room.id}` : `/api/bots/${bot.id}`;
  const rows = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=200${room ? "" : `&bot=${bot.id}`}`)).body.messages as any[];
  const free = () => room ? expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.id === room.id)?.busyBotId ?? null, { timeout: 40_000 }).toBeNull() : idle(bot.id, threadId);
  const say = async (text: string, rest = {}) => await api("POST", `${path}/messages`, { text, threadId, sendId: crypto.randomUUID(), ...(room ? { mode: "chat", responderId: bot.id } : {}), ...rest });
  const says = async (text: string) => { const before = (await rows()).length; const took = await say(text); expect(took.status, JSON.stringify(took.body)).toBe(202); await expect.poll(async () => (await rows()).slice(before).some((row) => row.role === "bot" && row.kind === "text"), { timeout: 40_000 }).toBe(true); await free(); };
  const task = async () => (await inChat(bot.id, threadId)).at(-1), stop = async () => expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "stop", bindingId: (await task()).bindingId })).status).toBe(200);
  await says("open the shop"); expect((await task())?.state, "setup: a working task").toBe("active");
  await stop(); await says("and the hotel");
  const card = async () => (await rows()).findLast((row) => String(row.tool?.name).startsWith("browser unavailable:"))?.id as string | undefined;

  const restart = async () => { expect(await card(), "setup: the card").toBeTruthy(); await startAgain(bot.id, threadId); };
  await restart();
  const press = async () => say("Continue", { sendId: `browser-continue-${await card()}` });
  const went = async () => (await rows()).filter(row => row.role === "user" && row.text === "Continue").length;
  return { bot, threadId, path, press, went, stop, says, say, free, card, restart, rows };
};
describe.each(["a chat", "a room"])("Continue on the card, in %s", (where) => {
  it("drops a racing Continue without queuing it and accepts the card once when idle", async () => {
    const f = await cardIn(where);
    const pending = async () => (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[f.threadId] ?? [];
    const old = await f.card();
    await f.stop();
    rmSync(gate, { force: true });
    try {
      expect((await f.say(HELD)).status).toBe(202);
      await expect.poll(async () => (await f.card()) !== old, { timeout: 40_000 }).toBe(true);
      await f.restart();
      const crossed = await f.press();
      expect([crossed.status, crossed.body.cancelled, crossed.body.queued, await f.went(), await pending()]).toEqual([202, true, undefined, 0, []]);
    } finally { writeFileSync(gate, ""); await f.free(); }
    expect((await f.press()).status).toBe(202); await f.free();
    expect((await f.press()).status).toBe(202); await f.free();
    expect([await f.went(), await pending()]).toEqual([1, []]);
  }, 120_000);
  it("goes on at once, and a repeat of the same press is the same message", async () => {
    const f = await cardIn(where);
    expect((await f.press()).status).toBe(202); await expect.poll(f.went, { timeout: 10_000 }).toBe(1); await f.free();
    expect((await f.press()).status).toBe(202); await accepted(); expect(await f.went()).toBe(1);
  }, 120_000);
});

it("Continue after stopping the reply is a new message from the owner", async () => {
  const f = await cardIn("a chat");
  const old = await f.card();
  await f.stop();
  rmSync(heldReply, { force: true });
  rmSync(gate, { force: true });
  try {
    expect((await f.say(HELD)).status).toBe(202);
    await expect.poll(async () => (await f.card()) !== old && existsSync(heldReply), { timeout: 40_000 }).toBe(true);
    const stop = await api("POST", `/api/bots/${f.bot.id}/interrupt`, { threadId: f.threadId, queueIds: [] });
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    expect(stop.body).not.toMatchObject({ unconfirmed: true });
  } finally { writeFileSync(gate, ""); }
  await f.free();
  expect((await f.rows()).some(row => row.tool?.name === "Stopped by you")).toBe(true);
  await f.restart();
  expect((await f.press()).status).toBe(202);
  await f.free(); expect(await f.went()).toBe(1);
}, 120_000);

it("lets both same-named bots continue with one Chrome in one room, including the earlier binding", async () => {
  const other = bots[1]!;
  if (!(await liveBot(other.id)).browserExtensionProfileId) expect((await api("PATCH", `/api/bots/${other.id}`, await authorize(other.id))).status).toBe(200);
  const f = await cardIn("a room", true);
  const otherSay = async (text: string) => {
    const before = (await f.rows()).length;
    expect((await f.say(text, { responderId: other.id })).status).toBe(202);
    await expect.poll(async () => (await f.rows()).slice(before).some(row => row.from?.botId === other.id && row.kind === "text"), { timeout: 40_000 }).toBe(true);
    await f.free();
  };
  await otherSay("open the other shop");
  const otherTask = (await inChat(other.id, f.threadId)).at(-1);
  expect((await api("POST", `/api/bots/${other.id}/browser-extension`, { action: "stop", bindingId: otherTask.bindingId })).status).toBe(200);
  await f.stop(); await f.says("and the hotel");
  await f.restart();
  await startAgain(other.id, f.threadId);
  const first = await f.press();
  expect.soft(first.status, "earlier binding").toBe(202); await f.free();
  const next = (await inChat(other.id, f.threadId)).at(-1);
  expect((await api("POST", `/api/bots/${other.id}/browser-extension`, { action: "stop", bindingId: next.bindingId })).status).toBe(200);
  await otherSay("and the other hotel");
  expect(await f.card()).toBeTruthy(); await startAgain(other.id, f.threadId);
  const second = await f.say("Continue", { responderId: other.id });
  expect(second.status).toBe(202); await f.free();
  expect((await f.rows()).filter(m => m.text === "Continue").map(m => m.responderBotId)).toEqual([f.bot.id, other.id]);
}, 120_000);

it("Continue uses the Chrome chosen since the card", async () => {
  const f = await cardIn("a chat");
  const profile = "second_profile", second = connectChrome(profile);
  try {
    const path = `/api/bots/${f.bot.id}`;
    await expect.poll(async () => (await api("GET", path + "/browser-extension")).body.profiles.map((item: any) => item.profileId), { timeout: 10_000 }).toContain(profile);
    expect((await api("PATCH", path, await authorize(f.bot.id, profile))).status).toBe(200);
    expect((await liveBot(f.bot.id)).browserExtensionProfileId).toBe(profile);
    expect((await f.press()).status).toBe(202);
    await f.free();
    expect(await f.went()).toBe(1);
    expect((await inChat(f.bot.id, f.threadId)).filter(b => b.state === "active").map(b => b.profileId)).toEqual([profile]);
  } finally { second.stop(); }
}, 120_000);
