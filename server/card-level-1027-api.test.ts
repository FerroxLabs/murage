// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The level of the turn that follows an answered browser card. Real server and routes: POST /api/routines/:id/run, the asking bot's
// /api/internal/ask-bot, the asked bot's /api/internal/unified-browser click that parks on a card, POST /api/bots/:id/respond (Allow).
// The turn after the Allow then asks about one ordinary shell command through the permission prompt tool; GET /api/decisions says
// whether the owner got a card. Only the browser, its engine and the model are fakes, and nothing asked about runs.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/browser-display-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { turnSecret } from "./turn-credential.ts";

const HOLD = "__fixture_hold_authority__";
let fixture: VerificationServer, desktop: Record<string, string>, model: string;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), body);
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const ok = async (method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const signIn = async () => { desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret }; };

const launch = async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1'; process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: 'cp ./app/a /usr/local/lib/x' });
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.features = { ...cfg.features, browser: true };
    fs.writeFileSync(file, JSON.stringify(cfg));
    process.env.FAKE_TELEGRAM_DIR = path.join(process.env.MURAGE_DATA_DIR, 'telegram-fixture'); fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
    await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    // the fixture reads its own hold line only from a plain message, and Telegram's words arrive framed
    process.env.FAKE_CLAUDE_HOLD_MARKER = 'TELEGRAM_'; process.env.FAKE_CLAUDE_HOLD_GATE = path.join(process.env.MURAGE_DATA_DIR, 'telegram-gate');
    const browser = JSON.stringify(${JSON.stringify(new URL("./testing/browser-wait-extension.ts", import.meta.url).href)});
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      const edit = (from, to, head = '') => {
        const source = fs.readFileSync(new URL(url), 'utf8');
        if (!source.includes(from)) throw new Error('fixture anchor changed: ' + from);
        return { format: 'module-typescript', shortCircuit: true, source: head + source.replace(from, to) };
      };
      // the model's second step: each follow-up turn asks about one shell command
      if (url.endsWith('/server/index.ts')) {
        let source = fs.readFileSync(new URL(url), 'utf8');
        const swap = (from, to) => { if (!source.includes(from)) throw new Error('fixture anchor changed: ' + from); source = source.replace(from, () => to); };
        const step = '\\\\n__fixture_permission_tool__';
        swap('Do not repeat earlier steps.\`', 'Do not repeat earlier steps.' + step + '\`');
        swap('Do not ask for passwords or repeat the setup offer.\`', 'Do not ask for passwords or repeat the setup offer.' + step + '\`');
        swap('startCardContinuation(info.bot.id, info.context.threadId, info.text', 'startCardContinuation(info.bot.id, info.context.threadId, info.text + (process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/hold-continue") ? "\\\\n${HOLD} CONTINUED" : "' + step + '")');
        swap('or briefly explain the limitation. Do not ask them to paste it into chat.\`', 'or briefly explain the limitation. Do not ask them to paste it into chat.' + step + '\`');
        // a full disk: the Your turn line cannot be written, the hand-over itself stands
        swap('yourTurn: info => {\\n      try {', 'yourTurn: info => {\\n      try { if (process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/no-line")) throw new Error("fixture: no space left");');
        // bots no longer open setup cards; one written by an older version is still on disk and still answered
        const retired = 'return localJson(res, 410, { error: BOT_BROWSER_SETUP_GONE });';
        swap(retired, 'const { seedBrowserSetupCard } = await import("./testing/browser-setup-card-seed.ts"); return localJson(res, 201, seedBrowserSetupCard(serviceAuthority, { requestKey: randomUUID(), botId: internalClaim.botId, threadId: internalClaim.threadId, ownerMessageId: String(body.ownerMessageId) }));');
        return { format: 'module-typescript', shortCircuit: true, source };
      }
      // the pay step leaves the tab on a page Murage cannot judge, so the next click is the owner's; the tab then comes back, and the owner's
      // Continue finds the task already given back in Chrome's own panel (browser-extension-service.ts continueHandoff)
      if (url.endsWith('/browser-wait-extension.ts')) return edit("if (command.operation === 'cdp') {", "const go = (to) => { b.tabs[0].url = to; b.tabs[0].origin = new URL(to).origin; b.tabs[0].navigationEpoch++; }; if (command.operation === 'cdp' && command.params.method === 'Page.navigate' && command.params.params.url.endsWith('/pay')) { go('about:blank'); return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, result: structuredClone({ result: {}, ...b.tabs[0] }) }; } if (command.operation === 'resume') { go('https://fixture.test/'); b.generation = Math.max(b.generation, command.generation) + 1; b.state = 'active'; throw Object.assign(new Error('already resumed'), { code: 'owner_action_required' }); } if (command.operation === 'cdp') {");
      // the turn a teammate's answer wakes stays open, so the test can work in it
      if (url.endsWith('/asker-wake.ts')) {
        const wake = edit('for what they just answered.]",', 'for what they just answered.] ${HOLD}",');
        // a wake as an earlier version saved it
        wake.source = wake.source.replace('...(intent.ownWork === undefined ?', '...(intent.ownWork === undefined || process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/old-wake") ?');
        wake.source = wake.source.replace('...(intent.sourceLevel ?', '...(intent.sourceLevel && !process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/old-wake") ?');
        return wake;
      }
      if (url.endsWith('/handoff-dispatch.ts')) {
        const start = { format: 'module-typescript', shortCircuit: true, source: fs.readFileSync(new URL(url), 'utf8') };
        start.source = start.source.replace('...(item.ownWork === undefined ?', '...(item.ownWork === undefined || process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/old-wake") ?');
        start.source = start.source.replace('...(item.sourceLevel ?', '...(item.sourceLevel && !process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/old-wake") ?');
        return start;
      }
      if (url.endsWith('/webhooks.ts')) return edit('kind: "webhook-event" }),', 'kind: "webhook-event" }), "${HOLD}",');
      // the last line of a returned result, for a project's lead and for everyone else: the fixture holds only on a marker in the last line
      if (url.endsWith('/project-prompt.ts')) return edit('    ].filter(Boolean).join("\\\\n");\\n  });\\n}\\n\\n/** A member the room', '    ].filter(Boolean).join("\\\\n") + " ${HOLD}";\\n  });\\n}\\n\\n/** A member the room');
      if (url.endsWith('/browser-extension-approvals.ts')) return edit('const waitMs=input.waitMs??45000;', 'const waitMs=2000;');
      if (url.endsWith('/browser-extension-broker.ts')) return { format: 'module', shortCircuit: true, source: 'export { startBrowserExtensionBroker } from ' + browser + ';' };
      if (url.endsWith('/browser-extension-integration.ts')) return edit('this.options = options;',
        'this.options = { ...options, createEngine: extensionFixture.createEngine, collectFacts: extensionFixture.collectFacts };', 'import { extensionFixture } from ' + browser + ';\\n');
      return next(url, context);
    } });
  ` });
  await signIn();
  model = (await ok("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  await ok("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } });
};
beforeAll(launch, 120_000);
afterAll(async () => { await fixture?.close(); });
// A workspace holds at most 100 bots and every row makes its own: a fresh Murage before that is full.
beforeEach(async () => {
  if ((await ok("GET", "/api/bots")).bots.length < 70) return;
  await fixture.close();
  await launch();
}, 120_000);

type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string>; args?: string[] }> } };
/** The newest turn whose prompt has both; `after`: not that turn again (a room names its members in every turn, and one engine process can run two). */
const promptOf = new WeakMap<Turn, string>();
const turnFor = async (tag: string, also = "", after?: Turn): Promise<Turn> => {
  for (const started = Date.now(); Date.now() - started < 40_000; await sleep(100)) {
    let lines: string[] = [];
    try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1); /* the last may be half written */ } catch { /* not yet */ }
    const line = lines.findLast(row => row.includes(tag) && row.includes(also));
    if (line && (!after || promptOf.get(after) !== line)) { const turn = withTurnSecrets(JSON.parse(line) as Turn); promptOf.set(turn, line); return turn; }
  }
  throw new Error(`setup: no turn for ${tag}`);
};
const servers = (turn: Turn) => Object.values(turn.mcpConfig?.mcpServers ?? {});
const busy = async (botId: string) => (await ok("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId)?.busy === true;
const finish = async (turn: Turn, botId: string) => {
  writeFileSync(join(fixture.info.dataDir, "telegram-gate"), "");
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  await expect.poll(() => busy(botId), { timeout: 20_000 }).toBe(false);
};
const messages = async (thread: string) => fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), (await ok("GET", `/api/threads/${thread}/messages?limit=100`)).messages) as any[];
const newBot = async (name: string) => (await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };

const FULL = { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: true };
const raise = async (bot: { id: string }, to: Record<string, unknown> = FULL) => {
  const raised = await raiseLevel(api, bot.id, to);
  if (raised.status !== 200) throw new Error(`setup: raising answered ${raised.status} ${JSON.stringify(raised.body)}`);
};
const NO_LIMITS = { noLimits: true, acknowledgeNoLimits: true, approvePeerComms: true };
/** The owner raises the bot and this chat of it: a chat with an open card keeps its level when only the bot is raised. */
const raiseChat = async (chat: { id: string; threadId: string }, to: Record<string, unknown> = FULL, ofRoutine = false) => {
  await raise(chat, to);
  const { approvePeerComms: _peer, ...level } = to;
  await ok("PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, level);
  const task = (await ok("GET", "/api/bots")).bots.find((row: any) => row.id === chat.id).tasks.find((row: any) => row.threadId === chat.threadId);
  // the chat a routine runs in shows the routine's own level, which the owner did not raise
  if (task?.fullAccess !== true && !ofRoutine) throw new Error(`setup: the chat was not raised ${JSON.stringify(task)}`);
};
/** A bot on Full access (unless told to start at Ask) that uses the owner's Chrome and asks before every browser step. */
async function browserBot(name: string, start: "full" | "ask" = "full") {
  const bot = await newBot(name);
  await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false, autoReview: "off" });
  const preview = await ok("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension&profile=profile`);
  await ok("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-extension", profile: "profile", baseRevision: preview.baseRevision, disclosureKey: preview.disclosure.disclosureKey } });
  await ok("PATCH", `/api/bots/${bot.id}`, { browserApproval: "step" });
  await ok("POST", `/api/bots/${bot.id}/browser-extension/sites`, { profileId: "profile", origin: "https://fixture.test", rule: "allow" });
  if (start === "full") await raise(bot);
  return bot;
}
const ownerTurn = async (bot: { id: string; threadId: string }, tag: string) => {
  await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${HOLD} ${tag} Open https://fixture.test/` });
  return turnFor(tag);
};
/** A routine (at Ask, unless said) on another bot asks this bot, in this bot's own direct chat. */
async function routineTurn(bot: { id: string; threadId: string }, tag: string, permissionMode: "ask" | "full" = "ask") {
  const asker = await newBot(`Asker ${tag}`);
  if (permissionMode === "full") expect((await raiseLevel(api, asker.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true })).status).toBe(200);
  const { routine } = await ok("POST", "/api/routines", { name: tag, prompt: `ASKER_${tag} ${HOLD}`, botId: asker.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, permissionMode });
  await ok("POST", `/api/routines/${routine.id}/run`, {});
  const asking = await turnFor(`ASKER_${tag}`);
  const env = servers(asking).map(server => server.env).find(row => row?.MURAGE_COMMS_TOKEN)!;
  void api("POST", "/api/internal/ask-bot", { fromBotId: asker.id, fromThreadId: env.MURAGE_THREAD_ID, toBotId: bot.id, message: `${HOLD} PEER_${tag} Open https://fixture.test/`, depth: 0 }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` }).catch(() => {});
  return turnFor(`PEER_${tag}`);
}
/** A routine at Ask of this same bot, in the chat the routine runs in. */
async function ownRoutineTurn(bot: { id: string; threadId: string }, tag: string, permissionMode: "ask" | "full" = "ask") {
  const { routine } = await ok("POST", "/api/routines", { name: tag, prompt: `OWNRUN_${tag} ${HOLD}`, botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, permissionMode });
  await ok("POST", `/api/routines/${routine.id}/run`, {});
  const turn = await turnFor(`OWNRUN_${tag}`);
  return { turn, chat: { id: bot.id, threadId: commsEnv(turn).MURAGE_THREAD_ID! } };
}
const commsEnv = (turn: Turn) => servers(turn).map(server => server.env).find(row => row?.MURAGE_COMMS_TOKEN)!;
/** This turn hands a task to a teammate and ends; the teammate answers; the turn that answer wakes. */
async function wokenBy(bot: { id: string; threadId: string }, turn: Turn, tag: string, room?: { id: string; mate: { id: string } }, meanwhile?: () => Promise<unknown>) {
  const mate = room?.mate ?? await newBot(`Mate ${tag}`);
  const sent = await api("POST", "/api/internal/delegate-bot", { fromBotId: bot.id, fromThreadId: bot.threadId, toBotId: mate.id, message: `${HOLD} MATE_${tag}` }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
  if (sent.status !== 200) throw new Error(`setup: the hand-off answered ${sent.status} ${JSON.stringify(sent.body)}`);
  await finish(turn, bot.id);
  const working = await turnFor(`MATE_${tag}`);
  await meanwhile?.();
  await finish(working, mate.id);
  const woken = await (room ? turnFor("Results came back for work you handed over", `Mate ${tag}`, turn) : turnFor("the task you handed off", `Mate ${tag} `));
  if (commsEnv(woken).MURAGE_THREAD_ID !== bot.threadId) throw new Error("setup: not the asking bot's chat");
  return woken;
}
const browser = (turn: Turn) => {
  const mount = servers(turn).find(server => server.env?.MURAGE_CONTROL_URL && server.args?.some(arg => arg.includes("unified-browser")))!;
  return async (name: string, args: Record<string, unknown> = {}) => (await fetch(`${fixture.info.url}/api/internal/unified-browser`, { method: "POST",
    headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", mount.env!)}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) })).text();
};
const bindingOf = async (bot: { id: string; threadId: string }) => (await ok("GET", `/api/bots/${bot.id}/browser-extension`)).bindings?.find((row: any) => row.threadId === bot.threadId);
/** The turn's step needs the owner (a click on a page Murage cannot judge), so the bot is told it is the owner's turn; the turn then ends. */
async function yourTurn(bot: { id: string; threadId: string }, turn: Turn) {
  const rpc = browser(turn);
  const binding = await bindingOf(bot);
  await ok("POST", `/api/bots/${bot.id}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: "https://fixture.test", access: "allow" });
  const opened = await rpc("agent_browser_open", { url: "https://fixture.test/pay" }) + await rpc("agent_browser_click", { selector: "button" });
  const state = await bindingOf(bot);
  if (state?.pausedReason !== "handoff") throw new Error(`setup: no hand-over: ${opened} ${JSON.stringify(state)}`);
  await finish(turn, bot.id);
  return state.bindingId as string;
}
/** The turn's click parks on a step card in the bot's direct chat; the turn then ends as told. */
async function park(bot: { id: string; threadId: string }, turn: Turn) {
  const binding = await bindingOf(bot), rpc = browser(turn);
  if (binding) await ok("POST", `/api/bots/${bot.id}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: "https://fixture.test", access: "allow" });
  const opened = await rpc("agent_browser_open", { url: "https://fixture.test/" });
  const seen = await rpc("agent_browser_snapshot");
  const parked = await rpc("agent_browser_click", { selector: "button" });
  if (!parked.includes("WAITING FOR THE OWNER")) throw new Error(`setup: the click did not park: ${opened} ${seen} ${parked}`);
  const card = (await messages(bot.threadId)).find(row => row.card?.tool === "browser_extension_action" && !row.card.answered)?.card;
  if (!card?.requestId) throw new Error("setup: no card");
  await finish(turn, bot.id);
  return card as { requestId: string };
}
const allow = (bot: { id: string; threadId: string }, card: { requestId: string }) => api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "allow" });
/** What the owner got for the two steps of the turn that follows: a shell command, and asking another bot. */
async function nextSteps(bot: { id: string; threadId: string }, words: string, member?: { id: string }) {
  let row: any;
  await expect.poll(async () => {
    row = (await ok("GET", "/api/decisions?limit=500")).decisions.find((item: any) => item.botId === bot.id && item.tool === "Bash" && ["card-shown", "auto-approved"].includes(item.decision));
    return Boolean(row);
  }, { timeout: 30_000 }).toBe(true);
  console.log(`CARD-ROW ${expect.getState().currentTestName?.split(" > ").at(-1)}: shell=${row.decision}`);
  if (row.decision === "auto-approved") return { shell: "ran", contact: "not tried" }; // the command's answer ends this turn
  const follow = await turnFor(words, bot.threadId), env = servers(follow).map(server => server.env).find(item => item?.MURAGE_COMMS_TOKEN)!;
  if (env.MURAGE_THREAD_ID !== bot.threadId) throw new Error("setup: not this bot's follow-up turn");
  const third = member ?? await newBot("Third"), tag = `THIRD_${bot.id}`;
  const known = new Set((await messages(bot.threadId)).filter(item => item.card).map(item => item.id));
  let said: any, contact = "";
  void api("POST", "/api/internal/ask-bot", { fromBotId: bot.id, fromThreadId: bot.threadId, toBotId: third.id, message: `${HOLD} ${tag}`, depth: 0 }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` }).then(result => { said = result; }, () => {});
  await expect.poll(async () => {
    if (readFileSync(fixture.fixtureDumpLogPath, "utf8").includes(tag)) contact = "went";
    else if ((await messages(bot.threadId)).some(item => item.card?.tool === "ask_bot" && !known.has(item.id))) contact = "asked the owner";
    else if (said) contact = said.status >= 400 ? "refused" : `answered ${JSON.stringify(said.body)}`;
    return contact;
  }, { timeout: 20_000 }).not.toBe("");
  console.log(`CARD-ROW ${expect.getState().currentTestName?.split(" > ").at(-1)}: contact=${contact}`);
  console.log(`CARD-LEVEL ${words}: ${JSON.stringify({ row, contact, said })}`);
  // both turns end here: only a few may run at once, and the rows after this one need the room
  if (contact === "went") await finish(await turnFor(tag), third.id);
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  return { shell: "asked the owner", contact };
}
const ALLOWED = "The owner allowed the step you were waiting on";
const pressAllow = async (bot: { id: string; threadId: string }, card: { requestId: string }) => expect(await allow(bot, card)).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
const restart = async (bot: { id: string }, stopped?: () => void) => {
  process.kill(fixture.info.pid, "SIGKILL");
  await expect.poll(() => { try { process.kill(fixture.info.pid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
  stopped?.();
  await fixture.restart();
  await signIn();
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
};
/** A setup card of an older version, raised by this turn; the turn then ends. */
async function setupCard(bot: { id: string; threadId: string }, turn: Turn) {
  const env = servers(turn).map(server => server.env).find(item => item?.MURAGE_COMMS_TOKEN)!;
  const ownerMessageId = (await messages(bot.threadId)).findLast(row => row.role === "user")!.id;
  const seeded = await api("POST", "/api/internal/request-browser-connection", { ownerMessageId }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
  if (seeded.status !== 201) throw new Error(`setup: no setup card: ${seeded.status} ${JSON.stringify(seeded.body)}`);
  await finish(turn, bot.id);
  return seeded.body.messageId as string;
}

describe.skipIf(process.platform !== "linux")("the level of the turn after an answered browser card", () => {
  it("a routine's card, answered at once, goes on at the routine's level", async () => {
    const bot = await browserBot("Direct routine");
    const card = await park(bot, await routineTurn(bot, "at-once"));
    await pressAllow(bot, card);
    expect(await nextSteps(bot, ALLOWED)).toEqual({ shell: "asked the owner", contact: "asked the owner" });
  }, 120_000);

  it("a routine's card, answered after an owner turn in between, goes on at the level it was asked at", async () => {
    const bot = await browserBot("Between");
    const card = await park(bot, await routineTurn(bot, "between"));
    await finish(await ownerTurn(bot, `OWNER_BETWEEN_${bot.id}`), bot.id);
    await pressAllow(bot, card);
    const next = await nextSteps(bot, ALLOWED);
    expect(next.shell).toBe("asked the owner");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 120_000);

  it("a routine's card is closed by a restart: an Allow is refused and no turn follows", async () => {
    const bot = await browserBot("Restart");
    const card = await park(bot, await routineTurn(bot, "restart"));
    await restart(bot);
    expect((await messages(bot.threadId)).find(row => row.card?.requestId === card.requestId)?.card.dismissed).toBe(true);
    expect((await allow(bot, card)).status).toBe(409);
    await sleep(3_000);
    expect((await ok("GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.botId === bot.id && row.tool === "Bash")).toEqual([]);
  }, 180_000);

  it.each(["an owner turn in between", "a restart"])("an older routine setup card, answered after %s, goes on at the level it was asked at", async between => {
    const bot = await browserBot("Setup");
    const messageId = await setupCard(bot, await routineTurn(bot, `setup-${between.length}`));
    if (between === "a restart") await restart(bot);
    else await finish(await ownerTurn(bot, `OWNER_SETUP_${bot.id}`), bot.id);
    const answer = await api("POST", `/api/threads/${bot.threadId}/browser-setup/${messageId}`, { action: "decline" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const next = await nextSteps(bot, "The owner declined optional browser connection");
    expect(next.shell).toBe("asked the owner");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 180_000);

  const pressContinue = async (bot: { id: string }, bindingId: string, restarted = false) => {
    // after a restart the owner's Connect starts Chrome's side, which reads the waiting task back
    if (restarted) expect([200, 409]).toContain((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect", browser: "chrome" })).status);
    const pressed = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "continue", bindingId });
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
  };
  it.each(["at once", "after an owner turn in between", "after a restart", "after a restart, on a hand-over an earlier version saved"])("Continue after a routine's Your turn, pressed %s, goes on at the routine's level", async when => {
    const bot = await browserBot("Your turn");
    const bindingId = await yourTurn(bot, await routineTurn(bot, `your-turn-${when.length}`));
    if (when.includes("in between")) await finish(await ownerTurn(bot, `OWNER_BETWEEN_${bot.id}`), bot.id);
    // the hand-over as an earlier version saved it
    if (when.includes("restart")) await restart(bot, when.includes("an earlier version") ? () => {
      const file = join(fixture.info.dataDir, "browser-extension", "state.json"), saved = JSON.parse(readFileSync(file, "utf8"));
      const mine = saved.bindings.find((row: any) => row.context.bindingId === bindingId);
      expect(mine.handoffBy).toEqual({ permissionMode: "ask", triggerSource: "manual" });
      delete mine.handoffBy;
      writeFileSync(file, JSON.stringify(saved));
    } : undefined);
    await pressContinue(bot, bindingId, when.includes("restart"));
    expect(await nextSteps(bot, "__fixture_permission_tool__")).toEqual({ shell: "asked the owner", contact: "asked the owner" });
  }, 180_000);

  it("Continue after the Your turn of a routine at Full access, pressed after an owner turn in between, keeps that level and gets no extra card", async () => {
    const bot = await browserBot("Full routine");
    const bindingId = await yourTurn(bot, await routineTurn(bot, `full-${bot.id}`, "full"));
    await finish(await ownerTurn(bot, `OWNER_BETWEEN_${bot.id}`), bot.id);
    await pressContinue(bot, bindingId);
    expect((await nextSteps(bot, "__fixture_permission_tool__")).contact).toBe("went");
  }, 120_000);

  it.each(["after an owner turn in between", "after a routine's turn in between", "after a restart"])("Continue after the owner's own Your turn, pressed %s, contacts a bot with no extra card", async when => {
    const bot = await browserBot("Owner your turn");
    const bindingId = await yourTurn(bot, await ownerTurn(bot, `OWNER_FIRST_${bot.id}`));
    if (when.includes("restart")) await restart(bot);
    else await finish(when.includes("routine") ? await routineTurn(bot, `later-${bot.id}`) : await ownerTurn(bot, `OWNER_SECOND_${bot.id}`), bot.id);
    await pressContinue(bot, bindingId, when.includes("restart"));
    expect((await nextSteps(bot, "__fixture_permission_tool__")).contact).toBe("went");
  }, 180_000);

  /** Continue, with the turn it starts held open so it can work on; the flag is gone again when that turn runs. */
  const continueHeld = async (bot: { id: string }, bindingId: string) => {
    const flag = join(fixture.info.dataDir, "hold-continue"), seen = continuedTurns();
    writeFileSync(flag, "");
    try { await pressContinue(bot, bindingId); await expect.poll(continuedTurns, { timeout: 40_000 }).toBeGreaterThan(seen); } finally { rmSync(flag, { force: true }); }
    return turnFor(`${HOLD} CONTINUED`);
  };
  const continuedTurns = () => readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(row => row.includes(`${HOLD} CONTINUED`)).length;
  const yourTurnLines = async (bot: { threadId: string }) => (await messages(bot.threadId)).filter(row => row.text?.startsWith("Your turn: ")).length;
  const telegram: unknown[] = [];
  const fromTelegram = (text: string) => {
    const id = telegram.length + 1, dir = join(fixture.info.dataDir, "telegram-fixture");
    telegram.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
    writeFileSync(join(dir, "updates.tmp"), JSON.stringify(telegram)); renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
  };
  /** The owner's own message from their linked Telegram; the turn runs in the conversation Telegram uses. Telegram has one paired bot. */
  let chief: Awaited<ReturnType<typeof browserBot>> | undefined, chiefThread = "";
  const telegramTurn = async (tag: string) => {
    const bot = chief ?? await browserBot("Telegram");
    if (!chief) { await pairTelegram(bot); chief = bot; }
    // the row before may have left the chief a turn that waits (woken by the teammate's end)
    if (chiefThread) { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: chiefThread }); await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false); }
    rmSync(join(fixture.info.dataDir, "telegram-gate"), { force: true });
    fromTelegram(`${tag} Open https://fixture.test/`);
    const turn = await turnFor(tag);
    chiefThread = commsEnv(turn).MURAGE_THREAD_ID!;
    return { bot, turn, chat: { id: bot.id, threadId: chiefThread } };
  };
  const pairTelegram = async (bot: { id: string }) => {
    await ok("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" }); // Telegram pairs only with the workspace Chief
    await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
    fromTelegram(`/pair ${(await ok("POST", "/api/telegram/pair", { targetBotId: bot.id })).code}`);
    await expect.poll(async () => (await ok("GET", "/api/telegram/status")).paired, { timeout: 20_000 }).toBe(true);
    const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
  };
  it("Your turn, Continue, Your turn in a task the owner started from their own Telegram: after a restart, Continue contacts a bot with no extra card", async () => {
    const { bot, turn, chat } = await telegramTurn("TELEGRAM_FIRST");
    const again = await yourTurn(chat, await continueHeld(chat, await yourTurn(chat, turn)));
    await restart(bot);
    await pressContinue(bot, again, true);
    expect((await nextSteps(chat, "__fixture_permission_tool__")).contact).toBe("went");
  }, 180_000);

  it.each(["Your turn", "key card"])("a task the owner started from their own Telegram hands over to a teammate, whose %s the owner answers after a restart: no card more", async card => {
    const bot = await browserBot("Telegram teammate", card === "Your turn" ? "full" : "ask"), { bot: first, turn, chat } = await telegramTurn(`TELEGRAM_${bot.id}`);
    const sent = await api("POST", "/api/internal/delegate-bot", { fromBotId: chat.id, fromThreadId: chat.threadId, toBotId: bot.id, message: `${HOLD} PASSED_${bot.id} Open https://fixture.test/` }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
    if (sent.status !== 200) throw new Error(`setup: ${JSON.stringify(sent)}`);
    await finish(turn, first.id);
    const passed = await turnFor(`PASSED_${bot.id}`), mate = { id: bot.id, threadId: commsEnv(passed).MURAGE_THREAD_ID! };
    const bindingId = card === "Your turn" ? await yourTurn(mate, passed) : undefined, messageId = bindingId ? "" : await keyCard(mate, passed);
    if (messageId) await raiseChat(mate);
    await restart(bot);
    if (bindingId) await pressContinue(bot, bindingId, true); else await declineKey(mate, messageId);
    const next = await nextSteps(mate, bindingId ? "__fixture_permission_tool__" : "the user declined to provide");
    expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");
  }, 180_000);
  it("a task the owner started from their own Telegram, woken by a teammate's answer, Your turn, answered after a restart: no card more", async () => {
    await fixture.close(); // the paired bot's browser task did not outlive the row before: a fresh Murage
    chief = undefined; chiefThread = ""; telegram.length = 0;
    await launch();
    const { bot, turn, chat } = await telegramTurn("TELEGRAM_WOKEN");
    const bindingId = await yourTurn(chat, await wokenBy(chat, turn, `T${bot.id.slice(0, 8)}`));
    await restart(bot);
    await pressContinue(bot, bindingId, true);
    const next = await nextSteps(chat, "__fixture_permission_tool__");
    expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");
  }, 180_000);

  it.each(["full", "No limits"])("a task the owner started from their own Telegram, woken by a teammate's answer, asks a second teammate (%s), whose Your turn the owner answers after a restart: no card more", async level => {
    await fixture.close(); // a fresh Murage, as in the row before
    chief = undefined; chiefThread = ""; telegram.length = 0;
    await launch();
    const { turn, chat } = await telegramTurn(`TELEGRAM_ASKS_${level.length}`), tag = `S${chat.id.slice(0, 8)}`, second = await browserBot("Second teammate");
    if (level === "No limits") await raise(second, NO_LIMITS);
    await ok("PATCH", `/api/bots/${chat.id}`, { approvePeerComms: false }); // the first bot contacts teammates freely; the second one's contact is what is judged
    await ok("PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, { approvePeerComms: false }).catch(() => {});
    const woken = await wokenBy(chat, turn, `T${chat.id.slice(0, 8)}`);
    void api("POST", "/api/internal/ask-bot", { fromBotId: chat.id, fromThreadId: chat.threadId, toBotId: second.id, message: `${HOLD} SECOND_${tag} Open https://fixture.test/`, depth: 0 }, { authorization: `Bearer ${commsEnv(woken).MURAGE_COMMS_TOKEN}` }).catch(() => {});
    const asked = await turnFor(`SECOND_${tag}`), mate = { id: second.id, threadId: commsEnv(asked).MURAGE_THREAD_ID! };
    const bindingId = await yourTurn(mate, asked);
    await restart(second);
    await pressContinue(second, bindingId, true);
    const next = await nextSteps(mate, "__fixture_permission_tool__");
    expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");
  }, 180_000);

  it.each(["asks a third teammate", "is continued and hands the page over again"])("a task the owner started from their own Telegram, woken by a teammate's answer, asks a second teammate, who %s: the Your turn answered after a restart asks no card more", async how => {
    await fixture.close(); // a fresh Murage, as in the rows before
    chief = undefined; chiefThread = ""; telegram.length = 0;
    await launch();
    const { turn, chat } = await telegramTurn(`TELEGRAM_FAR_${how.length}`), second = await browserBot("Second teammate"), third = await browserBot("Third teammate");
    for (const bot of [chat.id, second.id]) await ok("PATCH", `/api/bots/${bot}`, { approvePeerComms: false });
    for (const { id, threadId } of [chat, second]) await ok("PATCH", `/api/bots/${id}/tasks/${threadId}`, { approvePeerComms: false }).catch(() => {});
    const ask = async (from: { id: string; threadId: string }, by: Turn, to: string, tag: string, depth = 0) => {
      void api("POST", "/api/internal/ask-bot", { fromBotId: from.id, fromThreadId: from.threadId, toBotId: to, message: `${HOLD} ${tag} Open https://fixture.test/`, depth }, { authorization: `Bearer ${commsEnv(by).MURAGE_COMMS_TOKEN}` }).catch(() => {});
      const turn = await turnFor(tag);
      return { turn, chat: { id: to, threadId: commsEnv(turn).MURAGE_THREAD_ID! } };
    };
    const tag = chat.id.slice(0, 8), b = await ask(chat, await wokenBy(chat, turn, `T${tag}`), second.id, `SECOND_${tag}`);
    const last = how.startsWith("asks") ? await ask(b.chat, b.turn, third.id, `THIRD_${tag}`, 1) : { chat: b.chat, turn: await continueHeld(b.chat, await yourTurn(b.chat, b.turn)) };
    const bindingId = await yourTurn(last.chat, last.turn);
    if (last.chat.id === second.id) await ok("PATCH", `/api/bots/${second.id}`, { approvePeerComms: true });
    await ok("PATCH", `/api/bots/${last.chat.id}/tasks/${last.chat.threadId}`, { approvePeerComms: true }).catch(() => {});
    await restart(last.chat);
    await pressContinue(last.chat, bindingId, true);
    const next = await nextSteps(last.chat, "__fixture_permission_tool__");
    expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");
  }, 180_000);

  /** The hand-over whose Your turn line could not be written. */
  const yourTurnWithNoLine = async (bot: { id: string; threadId: string }, turn: Turn) => {
    const flag = join(fixture.info.dataDir, "no-line"), before = await yourTurnLines(bot);
    writeFileSync(flag, "");
    try { const bindingId = await yourTurn(bot, turn); expect(await yourTurnLines(bot)).toBe(before); return bindingId; } finally { rmSync(flag, { force: true }); }
  };

  it.each([["the owner's own task", "went"], ["a routine at Ask", "asked the owner"], ["a routine at Full access", "went"]])("Your turn, Continue, Your turn, Continue in %s: the second Continue goes on at the same level", async (whose, contact) => {
    const bot = await browserBot("Twice");
    const first = whose.startsWith("the owner") ? await ownerTurn(bot, `OWNER_TWICE_${bot.id}`) : await routineTurn(bot, `twice-${bot.id}`, whose.endsWith("Ask") ? "ask" : "full");
    const again = await yourTurn(bot, await continueHeld(bot, await yourTurn(bot, first)));
    await pressContinue(bot, again);
    expect((await nextSteps(bot, "__fixture_permission_tool__")).contact).toBe(contact);
  }, 180_000);

  it.each(["at once", "after an owner turn in between", "after a restart"])("Continue after a routine's hand-over that has no Your turn line, with an older one of the owner's in the chat, pressed %s, goes on at the routine's level", async when => {
    const bot = await browserBot("No line");
    await finish(await continueHeld(bot, await yourTurn(bot, await ownerTurn(bot, `OWNER_OLDER_${bot.id}`))), bot.id);
    const bindingId = await yourTurnWithNoLine(bot, await routineTurn(bot, `no-line-${bot.id}`));
    if (when.includes("in between")) await finish(await ownerTurn(bot, `OWNER_BETWEEN_${bot.id}`), bot.id);
    if (when.includes("restart")) await restart(bot);
    await pressContinue(bot, bindingId, when.includes("restart"));
    expect(await nextSteps(bot, "__fixture_permission_tool__")).toEqual({ shell: "asked the owner", contact: "asked the owner" });
  }, 180_000);

  /** The turn asks for a key; the turn then ends. */
  const keyCard = async (bot: { id: string; threadId: string }, turn: Turn) => {
    const env = servers(turn).map(server => server.env).find(item => item?.MURAGE_COMMS_TOKEN)!;
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    if (asked.status !== 201) throw new Error(`setup: no key card: ${asked.status} ${JSON.stringify(asked.body)}`);
    await finish(turn, bot.id);
    return asked.body.messageId as string;
  };
  const declineKey = async (bot: { id: string; threadId: string }, messageId: string) => ok("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, { threadId: bot.threadId });
  it("a routine's key card, declined after the owner's own Continue in between, goes on at the routine's level", async () => {
    const bot = await browserBot("Key card");
    const bindingId = await yourTurn(bot, await ownerTurn(bot, `OWNER_KEY_${bot.id}`));
    const messageId = await keyCard(bot, await routineTurn(bot, `key-${bot.id}`));
    await finish(await continueHeld(bot, bindingId), bot.id);
    await declineKey(bot, messageId);
    expect((await nextSteps(bot, "the user declined to provide")).contact).toBe("asked the owner");
  }, 180_000);

  it("the owner's own key card, raised in the turn after a Continue, gets no extra card", async () => {
    const bot = await browserBot("Own key card");
    const messageId = await keyCard(bot, await continueHeld(bot, await yourTurn(bot, await ownerTurn(bot, `OWNER_KEY_${bot.id}`))));
    await declineKey(bot, messageId);
    expect((await nextSteps(bot, "the user declined to provide")).contact).toBe("went");
  }, 180_000);

  it.each(["an owner turn", "a routine's turn"])("the owner's own card, answered after %s in between, gets no extra card", async between => {
    const bot = await browserBot("Owner");
    const card = await park(bot, await ownerTurn(bot, `OWNER_FIRST_${bot.id}`));
    await finish(between === "an owner turn" ? await ownerTurn(bot, `OWNER_SECOND_${bot.id}`) : await routineTurn(bot, `later-${bot.id}`), bot.id);
    await pressAllow(bot, card);
    expect((await nextSteps(bot, ALLOWED)).shell).toBe("ran");
  }, 120_000);
});

/** A card that asks the owner for a key, raised by this turn; the turn then ends. It outlives a restart. */
async function keyCard(chat: { id: string; threadId: string }, turn: Turn) {
  const asked = await api("POST", "/api/internal/request-credential", { fromBotId: chat.id, fromThreadId: chat.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
  if (asked.status !== 201) throw new Error(`setup: no key card: ${asked.status} ${JSON.stringify(asked.body)}`);
  await finish(turn, chat.id);
  return asked.body.messageId as string;
}

describe.skipIf(process.platform !== "linux")("the level of the turn after a card a woken bot raised", () => {
  type Chat = { id: string; threadId: string };
  const tagOf = () => `W${Math.random().toString(36).slice(2, 8)}`;
  const webhookTurn = async (bot: Chat, tag: string) => {
    const hook = await ok("POST", "/api/webhooks", { name: tag, prompt: `HOOK_${tag} ${HOLD}`, botId: bot.id });
    const delivered = await fetch(hook.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "failed" }) });
    if (delivered.status !== 202) throw new Error(`setup: the webhook answered ${delivered.status}`);
    const turn = await turnFor(`HOOK_${tag}`);
    return { turn, chat: { id: bot.id, threadId: commsEnv(turn).MURAGE_THREAD_ID! } };
  };
  /** The bot, at Ask, works for `kind`, asks a teammate and is woken by the answer. */
  const woken = async (kind: string) => {
    const bot: Chat = await browserBot(`Woken by ${kind}`, "ask"), tag = tagOf();
    const passOn = async () => { // the owner's turn on another bot asks this one
      const first = await newBot(`First ${tag}`), env = commsEnv(await ownerTurn(first, `FIRST_${tag}`));
      void api("POST", "/api/internal/ask-bot", { fromBotId: first.id, fromThreadId: first.threadId, toBotId: bot.id, message: `${HOLD} PASSED_${tag}`, depth: 0 }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` }).catch(() => {});
      return turnFor(`PASSED_${tag}`);
    };
    const { chat, turn } = kind === "its own routine" ? await ownRoutineTurn(bot, tag) : kind === "a webhook" ? await webhookTurn(bot, tag)
      : { chat: bot, turn: kind === "the owner" || kind.startsWith("the owner, woken") ? await ownerTurn(bot, `OWNER_${tag}`) : kind.startsWith("the owner through another bot") ? await passOn() : await routineTurn(bot, tag) };
    const old = join(fixture.info.dataDir, "old-wake");
    if (kind.includes("an earlier version")) writeFileSync(old, "");
    const first = await wokenBy(chat, turn, tag).finally(() => rmSync(old, { force: true }));
    return { chat, turn: kind.endsWith("woken twice") ? await wokenBy(chat, first, `${tag}B`) : first };
  };
  const between = async (chat: Chat) => finish(await ownerTurn(chat, `OWNER_BETWEEN_${tagOf()}`), chat.id);
  const pressContinue = async (chat: Chat, bindingId: string, when: string) => {
    if (when.includes("restart")) expect([200, 409]).toContain((await api("POST", `/api/bots/${chat.id}/browser-extension`, { action: "connect", browser: "chrome" })).status);
    const pressed = await api("POST", `/api/bots/${chat.id}/browser-extension`, { action: "continue", bindingId });
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
  };
  /** The same work as an earlier version saved it. */
  const asOlderVersion = (messageId = "") => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { db.prepare("UPDATE messages SET json=json_remove(json,'$.continueAt') WHERE id=?").run(messageId); } finally { db.close(); }
    const rewrite = (file: string, key: string) => writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8"), (name, value) => name === key ? undefined : value)));
    rewrite(join(fixture.info.dataDir, "automation-ancestry.json"), "level");
    const state = join(fixture.info.dataDir, "browser-extension", "state.json");
    if (existsSync(state)) rewrite(state, "handoffBy");
  };
  /** The owner's Continue on this hand-over, its turn held open. */
  const continued = async (chat: Chat, bindingId: string, after: Turn) => {
    const hold = join(fixture.info.dataDir, "hold-continue");
    let turn = after;
    writeFileSync(hold, "");
    try {
      await pressContinue(chat, bindingId, "at once");
      await expect.poll(async () => { turn = await turnFor("CONTINUED", chat.threadId); return turn.pid; }, { timeout: 30_000 }).not.toBe(after.pid);
    } finally { rmSync(hold, { force: true }); }
    return turn;
  };
  /** The owner's work on bot A, continued by the owner after a Your turn; A then passes work to B: B's turn. */
  const passedOnAfterContinue = async (how: string, start: "ask" | "full") => {
    const first: Chat = await browserBot("Continued first", start), bot: Chat = await browserBot("Passed on", start), tag = tagOf();
    const opening = await ownerTurn(first, `OWNER_${tag}`);
    const again = await continued(first, await yourTurn(first, opening), opening);
    const send = (path: string) => api("POST", path, { fromBotId: first.id, fromThreadId: first.threadId, toBotId: bot.id, message: `${HOLD} PASSED_${tag} Open https://fixture.test/`, depth: 0 }, { authorization: `Bearer ${commsEnv(again).MURAGE_COMMS_TOKEN}` });
    if (how === "asks") void send("/api/internal/ask-bot").catch(() => {});
    else { const sent = await send("/api/internal/delegate-bot"); if (sent.status !== 200) throw new Error(`setup: ${JSON.stringify(sent)}`); await finish(again, first.id); }
    const turn = await turnFor(`PASSED_${tag}`);
    return { chat: bot, turn, end: async () => { if (how === "asks") await finish(again, first.id); } };
  };
  const nothingMore = (next: { shell: string; contact: string }) => expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");

  /** At No limits the owner is asked nothing: the command runs with no card either. */
  const nothingAtAll = (next: { shell: string; contact: string }) => expect(next.shell, JSON.stringify(next)).toBe("ran");

  /** The turn raises `card`; the owner raises the chat; `when`; the owner answers the card: what the turn that follows got. */
  const answeredLate = async (kind: string, chat: Chat, turn: Turn, card: string, when: string, level?: Record<string, unknown>) => {
    const parked = card === "browser card" ? await park(chat, turn) : undefined;
    const bindingId = card === "Your turn" ? await yourTurn(chat, turn) : undefined;
    const messageId = card === "key card" ? await keyCard(chat, turn) : undefined;
    await raiseChat(chat, level, kind === "its own routine");
    if (when.includes("between")) await between(chat);
    if (when.includes("restart")) await restart(chat, when.includes("an earlier version") ? () => asOlderVersion(messageId) : undefined);
    if (parked) await pressAllow(chat, parked);
    if (messageId) await ok("POST", `/api/bots/${chat.id}/secret-cards/${messageId}/dismiss`, { threadId: chat.threadId });
    if (bindingId) await pressContinue(chat, bindingId, when);
    return nextSteps(chat, parked ? ALLOWED : bindingId ? "__fixture_permission_tool__" : "Murage credential update: the user declined");
  };
  const WHEN = ["at once", "after an owner turn in between", "after a restart"];
  const rows = (kinds: string[], cards: string[], whens = WHEN) => kinds.flatMap(kind => cards.flatMap(card => whens.map(when => [kind, card, when] as const)));

  it.each([...rows(["its own routine", "a webhook"], ["key card", "Your turn"]), ...rows(["its own routine", "a webhook"], ["key card"], ["after a restart, on a card an earlier version wrote"])])("%s, %s, answered %s: goes on at the level it was asked at", async (kind, card, when) => {
    const { chat, turn } = await woken(kind);
    const next = await answeredLate(kind, chat, turn, card, when);
    expect(next.shell).toBe("asked the owner");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 180_000);

  // (a browser card ends with a restart: the row above)
  it.each([...rows(["the owner"], ["browser card"], WHEN.slice(0, 2)), ...rows(["the owner"], ["key card", "Your turn"]), ...rows(["the owner through another bot"], ["key card"]), ...rows(["the owner, woken twice", "the owner through another bot, woken twice"], ["key card"], WHEN.slice(1)), ...rows(["the owner, woken as an earlier version wrote it"], ["key card"], WHEN.slice(2))])("%s's own work, %s, answered %s: goes on at the chat's own level, no card more", async (kind, card, when) => {
    const { chat, turn } = await woken(kind);
    const next = await answeredLate(kind, chat, turn, card, when);
    // (after a key card or a Continue the shell step mostly asks, as it always did; where it runs, nothing was asked at all)
    if (card === "browser card") expect(next.shell).toBe("ran"); else expect(next.shell === "ran" ? "went" : next.contact, JSON.stringify(next)).toBe("went");
  }, 180_000);

  it.each(["asks", "hands over to"].flatMap(how => ["Your turn", "key card"].flatMap(card => ["ask", "full", "No limits"].map(level => [how, card, level] as const))))("the owner's Continue on a bot that %s a teammate, whose %s the owner answers (level: %s): no card more", async (how, card, level) => {
    const { chat, turn, end } = await passedOnAfterContinue(how, level === "full" ? "full" : "ask");
    const next = await answeredLate("the owner", chat, turn, card, "at once", level === "No limits" ? NO_LIMITS : FULL);
    await end();
    nothingMore(next);
  }, 180_000);
  it.each(["Your turn", "key card"])("the owner's Continue on a bot that hands over to a teammate, %s, answered after a restart: no card more", async card => {
    const { chat, turn } = await passedOnAfterContinue("hands over to", "ask");
    nothingMore(await answeredLate("the owner", chat, turn, card, "after a restart"));
  }, 180_000);
  it.each(["Your turn", "key card"].flatMap(card => ["a Continue", "a teammate's answer", "a hand-over after a Continue"].map(from => [card, from] as const)))("the owner's own work, %s in a turn from %s, left by an earlier version, answered after a restart: no card more", async (card, from) => {
    let work: { chat: Chat; turn: Turn };
    if (from === "a Continue") {
      const chat: Chat = await browserBot("Older", "ask"), opening = await ownerTurn(chat, `OWNER_${tagOf()}`);
      work = { chat, turn: await continued(chat, await yourTurn(chat, opening), opening) };
    } else work = from === "a teammate's answer" ? await woken("the owner") : await passedOnAfterContinue("hands over to", "ask");
    nothingMore(await answeredLate("the owner", work.chat, work.turn, card, "after a restart, left by an earlier version"));
  }, 180_000);

  it("the owner's own work, a key card after a Continue, answered after a restart: goes on at the chat's own level, no card more", async () => {
    const bot = await browserBot("Continued", "ask"), hold = join(fixture.info.dataDir, "hold-continue");
    const first = await ownerTurn(bot, `OWNER_${tagOf()}`), bindingId = await yourTurn(bot, first);
    let turn = first;
    writeFileSync(hold, "");
    try {
      await pressContinue(bot, bindingId, "at once");
      await expect.poll(async () => { turn = await turnFor(bot.threadId); return turn.pid; }, { timeout: 20_000 }).not.toBe(first.pid);
    } finally { rmSync(hold); }
    expect((await answeredLate("the owner", bot, turn, "key card", "after a restart")).contact).toBe("went");
  }, 120_000);
  it.each(["the owner", "a routine"])("one key card, asked for by both: goes on as the turn that asked last (%s)", async last => {
    const bot = await browserBot("Asked twice", "ask"), tag = tagOf();
    const routine = () => routineTurn(bot, tag), owner = () => ownerTurn(bot, `OWNER_${tag}`);
    const first = await keyCard(bot, await (last === "the owner" ? routine : owner)());
    const again = await (last === "the owner" ? owner : routine)();
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${commsEnv(again).MURAGE_COMMS_TOKEN}` });
    expect(asked).toMatchObject({ status: 200, body: { messageId: first } });
    await finish(again, bot.id);
    await raiseChat(bot);
    await restart(bot);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${first}/dismiss`, { threadId: bot.threadId });
    const next = await nextSteps(bot, "Murage credential update: the user declined");
    if (last === "the owner") expect(next.contact).toBe("went"); else expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 150_000);

  it("the owner's key card, asked for again by a routine: a second key card, raised in the turn after the answer, goes on at the routine's level too", async () => {
    const bot = await browserBot("Asked again", "ask"), tag = tagOf();
    const ask = (turn: Turn, credentialId: string) => api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
    const first = await keyCard(bot, await ownerTurn(bot, `OWNER_${tag}`)), again = await routineTurn(bot, tag);
    expect(await ask(again, "xaiApiKey")).toMatchObject({ status: 200, body: { messageId: first } });
    await finish(again, bot.id);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${first}/dismiss`, { threadId: bot.threadId });
    const second = await ask(await turnFor("Murage credential update: the user declined", bot.threadId), "ttsKey");
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await raiseChat(bot);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${second.body.messageId}/dismiss`, { threadId: bot.threadId });
    const next = await nextSteps(bot, "the user declined to provide ElevenLabs key");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 150_000);

  it.each(WHEN)("No limits, the owner's own work, key card, answered %s: no new card", async when => {
    const { chat, turn } = await woken("the owner");
    const next = await answeredLate("the owner", chat, turn, "key card", when, NO_LIMITS);
    // (after a restart the shell step still asks: who raised the card is kept in memory only, 1.0.22 ownerRaisedSecretCards)
    if (when === "after a restart") nothingMore(next); else nothingAtAll(next);
  }, 180_000);

  it("a routine at Full access, key card, answered after an owner turn in between: keeps that level and gets no extra card", async () => {
    const bot = await browserBot("Full routine key");
    const messageId = await keyCard(bot, await routineTurn(bot, tagOf(), "full"));
    await between(bot);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, { threadId: bot.threadId });
    expect((await nextSteps(bot, "Murage credential update: the user declined")).contact).toBe("went");
  }, 120_000);

  it("a routine's key card, answered nine owner turns later, goes on at the level it was asked at", async () => {
    const bot = await browserBot("Long after", "ask"), messageId = await keyCard(bot, await routineTurn(bot, tagOf()));
    await raiseChat(bot);
    for (let turn = 0; turn < 9; turn++) await between(bot); // the ancestry record keeps a chat's eight newest turns
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, { threadId: bot.threadId });
    const next = await nextSteps(bot, "Murage credential update: the user declined");
    expect(next.shell).toBe("asked the owner");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 180_000);

  const declined = async (bot: Chat, messageId: string) => {
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, { threadId: bot.threadId });
    return nextSteps(bot, "Murage credential update: the user declined");
  };
  const askedForAgain = async (bot: Chat, turn: Turn, messageId: string) => {
    const again = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
    expect(again).toMatchObject({ status: 200, body: { messageId } });
    await finish(turn, bot.id);
  };
  it("the owner's key card at Full access, asked for again by a routine at Ask, answered at once: goes on at the routine's level", async () => {
    const bot = await browserBot("Shared card"), messageId = await keyCard(bot, await ownerTurn(bot, `OWNER_${tagOf()}`));
    await askedForAgain(bot, await routineTurn(bot, tagOf()), messageId);
    expect((await declined(bot, messageId)).contact).toBe("asked the owner");
  }, 120_000);
  it("a routine's key card at Full access, asked for again by the owner, answered at once: no card more", async () => {
    const bot = await browserBot("Shared card"), messageId = await keyCard(bot, await routineTurn(bot, tagOf()));
    await askedForAgain(bot, await ownerTurn(bot, `OWNER_${tagOf()}`), messageId);
    nothingMore(await declined(bot, messageId));
  }, 120_000);
  it("one key card of a routine at Ask and then one at Full access: stays at the lowest", async () => {
    const bot = await browserBot("Two routines"), messageId = await keyCard(bot, await routineTurn(bot, tagOf()));
    await askedForAgain(bot, await routineTurn(bot, tagOf(), "full"), messageId);
    expect((await declined(bot, messageId)).contact).toBe("asked the owner");
  }, 120_000);
  it("a routine's key card, eight turns and the owner's Continue of an older hand-over later: goes on at the routine's level", async () => {
    const bot = await browserBot("Pushed out"), opening = await ownerTurn(bot, `OWNER_${tagOf()}`), bindingId = await yourTurn(bot, opening);
    const messageId = await keyCard(bot, await routineTurn(bot, tagOf()));
    for (let turn = 0; turn < 7; turn++) await finish(await routineTurn(bot, tagOf()), bot.id);
    await finish(await continued(bot, bindingId, opening), bot.id);
    expect((await declined(bot, messageId)).contact).toBe("asked the owner");
  }, 240_000);
  it.each(["a routine", "the owner"])("%s's key card left by an earlier version, answered nine owner turns and a restart later: still goes on as that one's", async whose => {
    const { chat, turn } = whose === "the owner" ? await woken("the owner") : await (async () => { const bot: Chat = await browserBot("Older card", "ask"); return { chat: bot, turn: await routineTurn(bot, tagOf()) }; })();
    const messageId = await keyCard(chat, turn);
    await raiseChat(chat);
    for (let more = 0; more < 9; more++) await between(chat);
    await restart(chat, () => asOlderVersion(messageId));
    const next = await declined(chat, messageId);
    if (whose === "the owner") nothingMore(next); else expect(next.contact).toBe("asked the owner");
  }, 240_000);

  // The event's own turn asks the owner before it contacts a bot, at Full access too: so does the turn its answered card starts.
  it.each([...rows(["Full access"], ["key card", "Your turn"]), ...rows(["No limits"], ["key card"], WHEN.slice(1))])("an outside event on a bot at %s, %s, answered %s: goes on as the outside event's", async (level, card, when) => {
    const bot = await browserBot("Outside event");
    if (level === "No limits") await raise(bot, NO_LIMITS);
    const { chat, turn } = await webhookTurn(bot, tagOf());
    // (an outside event gets no browser card: the page is left to the owner, a Your turn)
    const bindingId = card === "Your turn" ? await yourTurn(chat, turn) : undefined, messageId = bindingId ? "" : await keyCard(chat, turn);
    if (when.includes("between")) await between(chat);
    if (when.includes("restart")) await restart(chat);
    if (messageId) await ok("POST", `/api/bots/${chat.id}/secret-cards/${messageId}/dismiss`, { threadId: chat.threadId });
    if (bindingId) await pressContinue(chat, bindingId, when);
    const next = await nextSteps(chat, bindingId ? "__fixture_permission_tool__" : "Murage credential update: the user declined");
    if (level === "No limits") expect(next.contact, JSON.stringify(next)).toBe("went"); else expect(next).toEqual(ASKED);
  }, 180_000);

  it.each(["webhook", "channel"])("a 1.0.27 %s card with a saved Full access level asks before contact after restart", async kind => {
    const bot = await browserBot("Pending event"), { chat, turn } = await webhookTurn(bot, tagOf());
    const messageId = await keyCard(chat, turn);
    await restart(chat, () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        expect(db.prepare("UPDATE messages SET json=json_remove(json,'$.continueAt.outside') WHERE id=? RETURNING json_extract(json,'$.continueAt.permissionMode') AS level").get(messageId)).toEqual({ level: "full" });
        expect(db.prepare("UPDATE messages SET json=json_set(json,'$.automation.kind',?) WHERE thread_id=? AND json_extract(json,'$.automation.kind')='webhook'").run(kind, chat.threadId).changes).toBe(1);
        // More rows after the webhook card than the store scans from the end of a conversation.
        if (kind === "webhook") db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5001)
          INSERT INTO messages(thread_id,id,at,role,kind,text,json)
          SELECT ?, 'later-'||i, ?, 'bot','text','later',json_object('id','later-'||i,'role','bot','kind','text','text','later','at',?) FROM n`).run(chat.threadId, Date.now(), Date.now());
      } finally { db.close(); }
      const file = join(fixture.info.dataDir, "automation-ancestry.json");
      writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8"), (name, value) => name === "outside" ? undefined : value)));
    });
    expect(await declined(chat, messageId)).toEqual(ASKED);
  }, 180_000);

  it("an outside event's key card at No limits, the bot lowered to Full access and Murage restarted before the answer: goes on as the outside event's", async () => {
    const bot = await browserBot("Outside, lowered");
    await raise(bot, NO_LIMITS);
    const { chat, turn } = await webhookTurn(bot, tagOf()), messageId = await keyCard(chat, turn);
    await ok("PATCH", `/api/bots/${chat.id}`, { settingsScope: "defaults", noLimits: false });
    await ok("PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, { noLimits: false });
    await restart(chat);
    expect(await declined(chat, messageId)).toEqual(ASKED);
  }, 180_000);
  it("an outside event's key card at No limits, only the bot's own setting lowered to Full access and Murage restarted before the answer: goes on as the outside event's", async () => {
    const bot = await browserBot("Outside, setting lowered");
    await raise(bot, NO_LIMITS);
    const { chat, turn } = await webhookTurn(bot, tagOf()), messageId = await keyCard(chat, turn);
    await raiseChat(chat, NO_LIMITS);
    await ok("PATCH", `/api/bots/${chat.id}`, { settingsScope: "defaults", noLimits: false });
    await restart(chat);
    expect(await declined(chat, messageId)).toEqual(ASKED);
  }, 180_000);
  it("an outside event's work, woken by a teammate's answer after the owner wrote there, key card, answered after the owner wrote again: goes on as the outside event's", async () => {
    const bot = await browserBot("Outside, woken"), peers = async (approvePeerComms: boolean, chat?: Chat) => {
      await ok("PATCH", `/api/bots/${bot.id}`, { approvePeerComms });
      if (chat) await ok("PATCH", `/api/bots/${chat.id}/tasks/${chat.threadId}`, { approvePeerComms }).catch(() => {});
    };
    await peers(false);
    const tag = tagOf(), { chat, turn } = await webhookTurn(bot, tag);
    await peers(false, chat);
    const messageId = await keyCard(chat, await wokenBy(chat, turn, tag, undefined, () => between(chat)));
    await peers(true, chat);
    await between(chat);
    expect(await declined(chat, messageId)).toEqual(ASKED);
  }, 180_000);
  it("an outside event's key card at No limits, answered after a restart, whose next turn asks a teammate at Full access: the teammate works for the outside event", async () => {
    const bot = await browserBot("Outside, passes on"), mate: Chat = await browserBot("Asked for the event");
    await raise(bot, NO_LIMITS);
    const { chat, turn } = await webhookTurn(bot, tagOf()), messageId = await keyCard(chat, turn);
    await restart(chat);
    await ok("POST", `/api/bots/${chat.id}/secret-cards/${messageId}/dismiss`, { threadId: chat.threadId });
    const next = await turnFor("Murage credential update: the user declined", chat.threadId);
    expect(await answered(mate, await passTo(chat, next, mate, "asks", tagOf()), "key card", "at once")).toEqual(ASKED);
  }, 180_000);
  it("the owner's own key card, answered after an outside event's in the same chat: no card more", async () => {
    const bot = await browserBot("Both cards"), { chat, turn } = await webhookTurn(bot, tagOf()), outside = await keyCard(chat, turn);
    const mine = await ownerTurn(chat, `OWNER_${tagOf()}`);
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: chat.id, fromThreadId: chat.threadId, credentialId: "ttsKey" }, { authorization: `Bearer ${commsEnv(mine).MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    await finish(mine, chat.id);
    expect(await declined(chat, outside)).toEqual(ASKED);
    await api("POST", `/api/bots/${chat.id}/interrupt`, { threadId: chat.threadId });
    await expect.poll(() => busy(chat.id), { timeout: 20_000 }).toBe(false);
    const steps = async () => (await ok("GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.botId === chat.id && row.tool === "Bash" && ["card-shown", "auto-approved"].includes(row.decision));
    const before = (await steps()).length;
    await ok("POST", `/api/bots/${chat.id}/secret-cards/${asked.body.messageId}/dismiss`, { threadId: chat.threadId });
    await expect.poll(async () => (await steps()).length, { timeout: 30_000 }).toBe(before + 1);
    expect((await steps()).sort((a: any, b: any) => a.at.localeCompare(b.at)).at(-1).decision).toBe("auto-approved");
  }, 180_000);
  it.each(["after an owner turn in between", "after a restart"])("the owner's own routine at Full access, woken by a teammate's answer, key card, answered %s: no card more", async when => {
    const bot: Chat = await browserBot("Own routine"), tag = tagOf();
    const { chat, turn } = await ownRoutineTurn(bot, tag, "full"), messageId = await keyCard(chat, await wokenBy(chat, turn, tag));
    if (when.includes("restart")) await restart(chat); else await between(chat);
    nothingMore(await declined(chat, messageId));
  }, 180_000);
  it.each(["key card", "Your turn"])("the owner in an idle routine's chat at Ask, whose bot asks a teammate at Full access, who asks another at Full access, %s: that one stays at Ask", async card => {
    const { bot, chat, turn } = await askedFromRoutineChat("ask", "asks", "full"), last: Chat = await browserBot("Under it too"), tag = tagOf();
    await ok("PATCH", `/api/bots/${bot.id}`, { approvePeerComms: false });
    await ok("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { approvePeerComms: false }).catch(() => {});
    expect(await answered(last, await passTo(bot, turn, last, "asks", tag, 1), card, "at once")).toEqual(ASKED);
    // the two that asked still wait for an answer; the rows after this one need their room
    for (const asking of [bot, chat]) {
      await api("POST", `/api/bots/${asking.id}/interrupt`, { threadId: asking.threadId });
      await expect.poll(() => busy(asking.id), { timeout: 20_000 }).toBe(false);
    }
  }, 180_000);

  it.each(["at once", "after a restart at No limits"])("a webhook's key card, answered %s: the turn that follows stays out of the owner's own folder, as the webhook's turn did", async when => {
    const bot = await browserBot("Webhook folder"), folder = join(fixture.info.dataDir, "workspaces"); // opens every conversation's files
    if (when.includes("No limits")) await raise(bot, NO_LIMITS);
    mkdirSync(folder, { recursive: true });
    await ok("PATCH", `/api/bots/${bot.id}`, { cwd: folder });
    const cwd = (turn: Turn) => (turn as Turn & { cwd: string }).cwd;
    expect(cwd(await (async () => { const turn = await ownerTurn(bot, `OWNER_${tagOf()}`); await finish(turn, bot.id); return turn; })())).toBe(folder);
    const { chat, turn } = await webhookTurn(bot, tagOf());
    expect(cwd(turn)).not.toBe(folder);
    const messageId = await keyCard(chat, turn);
    if (when.includes("restart")) await restart(chat);
    const next = await declined(chat, messageId);
    expect(next.shell).toBe("asked the owner");
    expect(cwd(await turnFor("Murage credential update: the user declined", chat.threadId))).not.toBe(folder);
  }, 120_000);
  it("a routine's hand-over queued by an earlier version, the owner writing in the first bot's chat before it starts: its key card goes on at the routine's level", async () => {
    const first = await newBot("Queued first"), bot = await browserBot("Queued second"), tag = tagOf();
    const routine = await routineTurn(first, tag), holding = await ownerTurn(bot, `OWNER_${tag}`), old = join(fixture.info.dataDir, "old-wake");
    writeFileSync(old, "");
    try {
      const sent = await api("POST", "/api/internal/delegate-bot", { fromBotId: first.id, fromThreadId: first.threadId, toBotId: bot.id, message: `${HOLD} PASSED_${tag}` }, { authorization: `Bearer ${commsEnv(routine).MURAGE_COMMS_TOKEN}` });
      if (sent.status !== 200) throw new Error(`setup: ${JSON.stringify(sent)}`);
      await finish(routine, first.id);
      await between(first);
      writeFileSync(join(fixture.fixtureFinishGateDir, String(holding.pid)), "finish");
      const messageId = await keyCard(bot, await turnFor(`PASSED_${tag}`));
      expect((await declined(bot, messageId)).contact).toBe("asked the owner");
    } finally { rmSync(old, { force: true }); }
  }, 150_000);

  // The chat's newest line is the other one's, so only the card itself can say whose Continue raised it.
  it.each(["a routine", "the owner"])("a key card raised in the Continue of %s's hand-over, answered nine turns later: still goes on as that one's", async whose => {
    const bot = await browserBot("Continue pushed out"), owners = whose === "the owner";
    const opening = await (owners ? ownerTurn(bot, `OWNER_${tagOf()}`) : routineTurn(bot, tagOf())), bindingId = await yourTurn(bot, opening);
    if (owners) await finish(await routineTurn(bot, tagOf()), bot.id); else await between(bot);
    const messageId = await keyCard(bot, await continued(bot, bindingId, opening));
    for (let more = 0; more < 9; more++) await between(bot);
    const next = await declined(bot, messageId);
    if (owners) nothingMore(next); else expect(next.contact).toBe("asked the owner");
  }, 240_000);

  /** The owner writes in the chat of bot A's idle routine, at `level`, and A asks or hands over to teammate B: B's turn. A's own turn stays open
   * while B is asked, and ends when it hands over. */
  const askedFromRoutineChat = async (level: "ask" | "full" | "No limits", how: "asks" | "hands over", start: "ask" | "full") => {
    const first = await newBot("Idle routine"), bot: Chat = await browserBot("Under a ceiling", start), tag = tagOf();
    if (level !== "ask") await raise(first, level === "full" ? FULL : NO_LIMITS);
    const { routine } = await ok("POST", "/api/routines", { name: tag, prompt: `IDLERUN_${tag} ${HOLD}`, botId: first.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, ...(level === "No limits" ? {} : { permissionMode: level }) });
    await ok("POST", `/api/routines/${routine.id}/run`, {});
    const run = await turnFor(`IDLERUN_${tag}`), chat: Chat = { id: first.id, threadId: commsEnv(run).MURAGE_THREAD_ID! };
    await finish(run, first.id);
    await expect.poll(async () => (await ok("GET", "/api/routines")).runs.find((row: any) => row.routineId === routine.id)?.status, { timeout: 30_000 }).toBe("completed");
    return { bot, chat, turn: await passTo(chat, await ownerTurn(chat, `OWNER_${tag}`), bot, how, tag) };
  };
  const passTo = async (from: Chat, turn: Turn, to: Chat, how: "asks" | "hands over", tag: string, depth = 0) => {
    const send = (path: string) => api("POST", path, { fromBotId: from.id, fromThreadId: from.threadId, toBotId: to.id, message: `${HOLD} UNDER_${tag} Open https://fixture.test/`, depth }, { authorization: `Bearer ${commsEnv(turn).MURAGE_COMMS_TOKEN}` });
    if (how === "asks") void send("/api/internal/ask-bot").catch(() => {});
    else { const sent = await send("/api/internal/delegate-bot"); if (sent.status !== 200) throw new Error(`setup: ${JSON.stringify(sent)}`); await finish(turn, from.id); }
    return turnFor(`UNDER_${tag}`);
  };
  /** B's turn raises `card`, the owner answers it (`when`); `raised`: B was raised to that level in between. */
  const answered = async (bot: Chat, turn: Turn, card: string, when: string, raised?: Record<string, unknown>) => {
    const parked = card === "browser card" ? await park(bot, turn) : undefined, bindingId = card === "Your turn" ? await yourTurn(bot, turn) : undefined;
    const messageId = card === "key card" ? await keyCard(bot, turn) : "";
    if (raised) await raiseChat(bot, raised);
    if (when.includes("between")) await between(bot);
    if (when.includes("restart")) await restart(bot);
    if (messageId) return declined(bot, messageId);
    if (parked) await pressAllow(bot, parked); else await pressContinue(bot, bindingId!, when);
    return nextSteps(bot, parked ? ALLOWED : "__fixture_permission_tool__");
  };
  const ASKED = { shell: "asked the owner", contact: "asked the owner" };
  it.each([["asks", "key card", "at once"], ["asks", "browser card", "at once"], ["asks", "Your turn", "at once"], ["hands over", "key card", "at once"],
    ["asks", "key card", "after an owner turn in between"], ["asks", "key card", "after a restart"], ["asks", "Your turn", "after a restart"], ["hands over", "key card", "after a restart"]] as const)("the owner in an idle routine's chat at Ask, whose bot %s a teammate at Full access, %s, answered %s: the teammate stays at Ask", async (how, card, when) => {
    const { bot, turn } = await askedFromRoutineChat("ask", how, "full");
    expect(await answered(bot, turn, card, when)).toEqual(ASKED);
  }, 180_000);
  it.each([["key card", "at once"], ["key card", "after a restart"], ["Your turn", "at once"]])("the owner's own work, a woken bot at Ask asks a teammate at Full access, %s, answered %s: the teammate stays at Ask", async (card, when) => {
    const { chat, turn } = await woken("the owner"), bot: Chat = await browserBot("Asked by a woken bot");
    expect(await answered(bot, await passTo(chat, turn, bot, "asks", tagOf()), card, when)).toEqual(ASKED);
  }, 180_000);
  it("the owner in an idle routine's chat at Ask, a teammate at Ask, raised before its key card is answered: stays at Ask", async () => {
    const { bot, turn } = await askedFromRoutineChat("ask", "asks", "ask");
    expect(await answered(bot, turn, "key card", "at once", FULL)).toEqual(ASKED);
  }, 180_000);
  it("the owner in an idle routine's chat at Ask, a teammate at Ask woken by another's answer, raised before its key card is answered: stays at Ask", async () => {
    const { bot, turn } = await askedFromRoutineChat("ask", "asks", "ask");
    expect(await answered(bot, await wokenBy(bot, turn, tagOf()), "key card", "at once", FULL)).toEqual(ASKED);
  }, 180_000);
  it("the owner in an idle routine's chat at Ask, a teammate's second key card, raised in the turn after the answer: stays at Ask", async () => {
    const { bot, turn } = await askedFromRoutineChat("ask", "asks", "full"), first = await keyCard(bot, turn);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${first}/dismiss`, { threadId: bot.threadId });
    const next = await turnFor("Murage credential update: the user declined", bot.threadId);
    const second = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "ttsKey" }, { authorization: `Bearer ${commsEnv(next).MURAGE_COMMS_TOKEN}` });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await ok("POST", `/api/bots/${bot.id}/secret-cards/${second.body.messageId}/dismiss`, { threadId: bot.threadId });
    expect((await nextSteps(bot, "the user declined to provide ElevenLabs key")).contact).toBe("asked the owner");
  }, 180_000);
  // no question more: a ceiling that is not lower than the teammate's level takes nothing from it
  it.each([["full", "full", "key card", "at once"], ["full", "full", "Your turn", "after a restart"], ["full", "ask", "key card", "after a restart"], ["No limits", "ask", "key card", "at once"], ["No limits", "full", "key card", "after a restart"]] as const)("the owner in an idle routine's chat at %s, a teammate at %s raised to that level, %s, answered %s: no card more", async (level, start, card, when) => {
    const { bot, turn } = await askedFromRoutineChat(level, "asks", start);
    const next = await answered(bot, turn, card, when, level === "No limits" ? NO_LIMITS : FULL);
    nothingMore(next);
  }, 180_000);

  it("another bot's routine asked: the woken turn has no proof of its work, so it can leave the owner no card and no Your turn to answer late", async () => {
    const { chat, turn } = await woken("another bot's routine");
    await expect(keyCard(chat, turn)).rejects.toThrow("unproven-continuation");
    await expect(yourTurn(chat, turn)).rejects.toThrow("unproven-continuation");
    await expect(park(chat, turn)).rejects.toThrow("unproven-continuation");
    expect((await messages(chat.threadId)).filter(row => row.secret || row.card?.requestId || row.text?.startsWith("Your turn: "))).toEqual([]);
    await finish(turn, chat.id);
  }, 120_000);

  /** The same in a room: the bot is a member, the room's level is the bot's own. */
  const roomRow = async (kind: string, card: string, when: string) => {
    const tag = tagOf(), bot = await browserBot(`Room ${tag}`, "ask"), mate = await newBot(`Mate ${tag}`), third = await newBot(`Third ${tag}`), routine = kind === "a project's routine";
    const { group } = routine ? await ok("POST", "/api/projects", { clientId: `project-${tag}`, purpose: "Check the list", mode: "chat", members: [bot.id, mate.id, third.id], leadBotId: bot.id })
      : await ok("POST", "/api/groups", { name: tag, memberIds: [bot.id, mate.id, third.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    const chat: Chat = { id: bot.id, threadId: group.threadId };
    const say = async (words: string) => { await ok("POST", `/api/groups/${group.id}/messages`, { text: `${HOLD} ${words}`, threadId: chat.threadId, responderId: bot.id, sendId: crypto.randomUUID() }); return turnFor(words); };
    let first: Turn;
    if (routine) {
      const made = await ok("POST", "/api/routines", { botId: bot.id, name: tag, prompt: `ROOMRUN_${tag} ${HOLD}`, target: "room-goal", groupId: group.id, enabled: false, permissionMode: "ask", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
      await ok("POST", `/api/routines/${made.routine.id}/run`, {});
      first = await turnFor(`ROOMRUN_${tag}`);
    } else first = await say(`ROOM_${tag}`);
    const turn = await wokenBy(chat, first, tag, { id: group.id, mate });
    const bindingId = card === "Your turn" ? await yourTurn(chat, turn) : undefined, messageId = bindingId ? undefined : await keyCard(chat, turn);
    await raise(bot, NO_LIMITS);
    if (when.includes("between")) await finish(await say(`ROOMBETWEEN_${tag}`), bot.id);
    if (when.includes("restart")) await restart(bot);
    if (bindingId) await pressContinue(chat, bindingId, when);
    else await ok("POST", `/api/bots/${bot.id}/secret-cards/${messageId}/dismiss`, { threadId: chat.threadId });
    return nextSteps(chat, bindingId ? "__fixture_permission_tool__" : "Murage credential update: the user declined", third);
  };
  // No limits: a browser step in a room asks nothing, like the same step in the bot's own chat.
  it.each(["the owner's own chat", "the owner's message in a room", "a teammate's answer in a room", "a second teammate's answer in a room", "the owner's message in a project", "a teammate's answer in a project", "a second teammate's answer in a project"])("No limits, a browser step in a turn from %s: no card", async from => {
    const tag = tagOf(), bot = await browserBot(`Step ${tag}`), mate = await newBot(`Mate ${tag}`), second = await newBot(`Mate ${tag}B`);
    await raise(bot, NO_LIMITS);
    let chat: Chat = bot, turn: Turn;
    if (from === "the owner's own chat") turn = await ownerTurn(bot, `OWNER_${tag}`);
    else {
      const { group } = from.endsWith("project") ? await ok("POST", "/api/projects", { clientId: `project-${tag}`, purpose: "Check the list", mode: "chat", members: [bot.id, mate.id, second.id], leadBotId: bot.id })
        : await ok("POST", "/api/groups", { name: tag, memberIds: [bot.id, mate.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      chat = { id: bot.id, threadId: group.threadId };
      await ok("POST", `/api/groups/${group.id}/messages`, { text: `${HOLD} ROOM_${tag} Open https://fixture.test/`, threadId: chat.threadId, responderId: bot.id, sendId: crypto.randomUUID() });
      turn = await turnFor(`ROOM_${tag}`);
      if (!from.startsWith("the owner")) turn = await wokenBy(chat, turn, tag, { id: group.id, mate });
      if (from.startsWith("a second")) turn = await wokenBy(chat, turn, `${tag}B`, { id: group.id, mate: second });
    }
    const rpc = browser(turn);
    await rpc("agent_browser_open", { url: "https://fixture.test/" });
    await rpc("agent_browser_snapshot");
    const clicked = await rpc("agent_browser_click", { selector: "button" });
    const cards = (await messages(chat.threadId)).filter(row => row.card?.requestId).map(row => [row.card.tool, row.card.title]);
    await finish(turn, bot.id);
    expect(cards).toEqual([]);
    expect(clicked).not.toMatch(/WAITING FOR THE OWNER|NOT DONE|YOUR TURN/);
  }, 120_000);

  // (a routine's turn gets no browser card: with nobody watching it leaves the page to the owner)
  it.each(rows(["a project's routine"], ["key card", "Your turn"]))("room, %s, %s, answered %s: goes on at the level it was asked at though the bot was raised", async (kind, card, when) => {
    const next = await roomRow(kind, card, when);
    expect(next.shell).toBe("asked the owner");
    expect(["asked the owner", "refused"]).toContain(next.contact);
  }, 180_000);
});
