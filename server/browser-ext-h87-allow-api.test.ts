// H87 (MAIN-RULING :21367, owners: browser approval cards = q1026-browser-ext, rulings + ledger = MAIN): the owner's Allow on a browser
// approval card is taken and then nothing happens. Booted, through the real routes: POST /api/bots/:id/messages (the owner's turn),
// /api/internal/unified-browser (the bot's click that parks on the card), POST /api/bots/:id/respond (the owner's Allow), a real
// turn end (the fake engine's finish gate) and a real kill + restart. Pass bar: an Allow either continues the task once, or the card
// already says it can no longer be used; never a 500, never a tappable card that does nothing.
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/browser-display-fixture.ts";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { turnSecret } from "./turn-credential.ts";
import { openSse } from "./testing/sse.ts";
import { fixtureFileReceipt } from "./testing/fixture-file-receipt.ts";

// The continuation's own words (index.ts continueBrowserApproval); the fake engine holds that turn open so it can be seen.
const CONTINUED = "The owner allowed the step you were waiting on";
const REFUSAL_RECEIPTS = "held-card-memory-refusals";
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), body);
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const messages = async (thread: string) => fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), (await api("GET", `/api/threads/${thread}/messages?limit=100`)).body.messages) as any[];
const dump = () => { try { return existsSync(fixture.fixtureDumpPath) ? withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))) : null; } catch { return null; } };
type HeldContinuation = { pid: number; threadId: string | null };
const continuationFile = () => join(fixture.info.dataDir, "continuations.log");
const holdsFor = (text: string, threadId: string) => text.split("\n").filter(Boolean)
  .map(line => JSON.parse(line) as HeldContinuation).filter(hold => hold.threadId === threadId);
const continuations = (threadId: string) => {
  const file = continuationFile();
  return existsSync(file) ? holdsFor(readFileSync(file, "utf8"), threadId).length : 0;
};
const busy = async (botId: string) => (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === botId)?.busy === true;
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `const CONTINUED = ${JSON.stringify(CONTINUED)};
    const fs = await import('node:fs'); const path = await import('node:path');
    process.env.MURAGE_AGENT_BROWSER_PATH = process.execPath;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1'; process.env.FAKE_CLAUDE_DUMP_HISTORY = path.join(process.env.MURAGE_DATA_DIR, 'turns.jsonl');
    process.env.FAKE_CLAUDE_HOLD_MARKER = CONTINUED; process.env.FAKE_CLAUDE_HOLD_GATE = path.join(process.env.MURAGE_DATA_DIR, 'hold-gate-never'); process.env.FAKE_CLAUDE_HOLD_THREAD_SEEN = path.join(process.env.MURAGE_DATA_DIR, 'continuations.log');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.features = { browser: true };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { MemoryDispatchReceipt } = await import(${JSON.stringify(new URL('./memory/dispatch.ts', import.meta.url).href)});
    const assertCurrent = MemoryDispatchReceipt.prototype.assertCurrent;
    const refusalFile = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(REFUSAL_RECEIPTS)});
    let refusals = 0;
    MemoryDispatchReceipt.prototype.assertCurrent = function (...args) {
      assertCurrent.apply(this, args);
      if (refusals < 2 && fs.existsSync(refusalFile) && fs.readFileSync(refusalFile, 'utf8').split('\\n', 1)[0] === this.access.threadId) {
        refusals++;
        fs.appendFileSync(refusalFile, 'refused\\n');
        throw new Error('MEMORY_CONTEXT_REVOKED');
      }
    };
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      ${setupWaits}
      if (url.endsWith('/server/index.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const retired = 'return localJson(res, 410, { error: BOT_BROWSER_SETUP_GONE });';
        const preparing = "await store.prepareThread(threadId); // the card lookups below read the thread's line index";
        if (!source.includes(retired) || !source.includes(preparing)) throw new Error('Browser continuation fixture anchor changed');
        const fixtureSource = source.replace(retired, \`
          if (body.fixture === "legacy-browser-setup") {
            const { seedBrowserSetupCard } = await import("./testing/browser-setup-card-seed.ts");
            return localJson(res, 201, seedBrowserSetupCard(serviceAuthority, {
              requestKey: randomUUID(), botId: internalClaim.botId, threadId: internalClaim.threadId, ownerMessageId: String(body.ownerMessageId),
              ...(body.remembered ? { decision: "accepted", remembered: true, profileId: "profile", selectionRevision: store.bot(internalClaim.botId)?.selectionRevision } : {}),
            }));
          }
          \${retired}
        \`).replace(preparing, \`
          const gate = process.env.MURAGE_DATA_DIR + '/browser-continuation-preparing';
          if (browserFixtureFs.existsSync(gate)) {
            browserFixtureFs.writeFileSync(gate + '.entered', '');
            while (browserFixtureFs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
          }
          \${preparing}
        \`).replace(${JSON.stringify(browserSetupOptIn)}, ${JSON.stringify(browserSetupOptIn + holdSetupOptIn)});
        return { format: 'module-typescript', shortCircuit: true, source: 'import * as browserFixtureFs from "node:fs";\\n' + fixtureSource };
      }
      if (url.endsWith('/browser-extension-approvals.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        return { format: 'module-typescript', shortCircuit: true, source: source.replace('const waitMs=input.waitMs??45000;', "const waitMs=fs.existsSync(process.env.MURAGE_DATA_DIR + '/short-approval-wait') ? 3000 : input.waitMs??45000;") };
      }
      if (url.endsWith('/browser-extension-broker.ts')) return { format: 'module', shortCircuit: true, source: 'export { startBrowserExtensionBroker } from '+JSON.stringify(${JSON.stringify(new URL('./testing/browser-wait-extension.ts', import.meta.url).href)})+';' };
      if (url.endsWith('/browser-extension-integration.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        return { format: 'module-typescript', shortCircuit: true, source: 'import { extensionFixture } from '+JSON.stringify(${JSON.stringify(new URL('./testing/browser-wait-extension.ts', import.meta.url).href)})+';\\n'+source.replace('this.options = options;', 'this.options = { ...options, createEngine: extensionFixture.createEngine, collectFacts: extensionFixture.collectFacts };') };
      }
      if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
        import {existsSync, writeFileSync} from 'node:fs'; import {join} from 'node:path';
        export function createNativeBrowser() { return {
          request: async (method, params) => {
            const gate = join(process.env.MURAGE_DATA_DIR, 'browser-call-hold');
            if (params?.name === 'agent_browser_snapshot' && existsSync(gate)) {
              writeFileSync(gate + '.entered', '');
              while (existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
            }
            return method === 'tools/list' ? {tools: [{name: 'agent_browser_snapshot', inputSchema: {type: 'object', properties: {}}}]} : {content: [{type: 'text', text: 'fixture page'}]};
          },
          protected: async () => false, resetStream() {}, input() {}, command: async () => '', connect: async () => 'fixture-stream', close: async () => {},
        }; }
      \` };
      if (url.endsWith('/browser-engine.ts')) {
        // No native executable runs in this fixture; only its spec is constructed.
        const source = fs.readFileSync(new URL(url), 'utf8').replace('if (browserHostRequiresSandboxBypass({', 'if (false && browserHostRequiresSandboxBypass({');
        const start = source.indexOf('export async function verifyAgentBrowserBinary(');
        const end = source.indexOf('export async function ensureChrome(', start);
        if (start < 0 || end < 0) throw new Error('fixture anchor changed');
        return { format: 'module-typescript', shortCircuit: true, source: source.slice(0, start) + 'export async function verifyAgentBrowserBinary() {}\\n' + source.slice(end) };
      }
      if (url.endsWith('/drivers/claude.ts')) {
        // Row G only (while <data>/stop-after-close exists): the Stop's interrupt resolves after the stopped turn's child closed and its
        // turn settled, the order codex has (FABLE :21594: drivers/codex.ts settles the turn in its close handler before interruptTurn
        // resolves). Everything else in the driver, and every server path the Stop and the turn's end take, runs as shipped.
        const source = fs.readFileSync(new URL(url), 'utf8');
        const anchor = 'if (live) return stopProofs.get(live.turnId)?.promise ?? { closeConfirmed: false, reason: "stop-failed" };';
        if (!source.includes(anchor)) throw new Error('fixture anchor changed');
        return { format: 'module-typescript', shortCircuit: true, source: source.replace(anchor, "if (live && (await import('node:fs')).existsSync(process.env.MURAGE_DATA_DIR + '/stop-after-close')) { const proof = stopProofs.get(live.turnId)?.promise; if (proof) return proof.then(result => new Promise(resolve => setTimeout(() => resolve(result), 1500))); }\\n" + anchor) };
      }
      return next(url, context);
    } });
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  // F33 (server/automatic-default.ts): a fresh install starts new bots at Full access, which runs the permission rows' in-project
  // command with no card. These rows test the owner wait a card opens, so the fixture's bots start at Ask first.
  expect((await api("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
}, 120_000);
afterAll(async () => { await fixture?.close(); });
function mount(d: any) { return Object.values(d.mcpConfig.mcpServers).find((m: any) => m.env?.MURAGE_CONTROL_URL && m.args?.some((a: string) => a.includes("unified-browser"))) as any; }
async function rpc(mounted: any, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST", headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", mounted.env)}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) });
  return { status: res.status, body: await res.text() };
}
/** The owner's typed turn T0 mounts Murage for Chrome, opens the allowed site, and its click parks on a step card (the bot is told to end its turn). */
async function park(label: string, marker = "", projectCard?: "approval" | "setup-decline" | "setup-continue") {
  const bot = (await api("POST", "/api/bots", { name: "H87 fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false })).status).toBe(200);
  const preview = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension&profile=profile`);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-extension", profile: "profile", baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browserApproval: "step" })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension/sites`, { profileId: "profile", origin: "https://fixture.test", rule: "allow" })).status).toBe(200);
  const tag = `H87_T0_${label}_${bot.id}`;
  const text = `__fixture_hold_authority__ ${marker}${tag} Open https://fixture.test/`;
  let room: { id: string; threadId: string } | undefined;
  if (projectCard) {
    const made = await api("POST", "/api/groups", { name: `Browser room ${label}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    room = made.body.group;
    expect((await api("PATCH", `/api/groups/${room!.id}`, { channelProject: { goal: "Use the fixture page" } })).status).toBe(200);
  }
  const threadId = room?.threadId ?? bot.threadId;
  const send = room
    ? await api("POST", `/api/groups/${room.id}/messages`, { text, responderId: bot.id, sendId: crypto.randomUUID() })
    : await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text });
  expect(send.status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(tag), { timeout: 20_000 }).toBe(true);
  const t0 = dump();
  const binding = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings?.find((b: any) => b.threadId === threadId);
  if (binding) expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: "https://fixture.test", access: "allow" })).status).toBe(200);
  const mounted = mount(t0);
  if (projectCard === "setup-decline" || projectCard === "setup-continue") {
    const ownerMessageId = (await messages(threadId)).findLast(row => row.role === "user")?.id;
    expect(ownerMessageId).toBeTruthy();
    const headers = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", t0.mcpConfig.mcpServers.agents?.env)}`, "content-type": "application/json" };
    const legacy = await fetch(fixture.info.url + "/api/internal/request-browser-connection", { method: "POST", headers, body: JSON.stringify({ fixture: "legacy-browser-setup", ownerMessageId, remembered: projectCard === "setup-continue" }) });
    expect(legacy.status).toBe(201);
    const { messageId } = await legacy.json() as { messageId: string };
    return { bot, room, card: { messageId }, t0, mounted, seen: continuations(threadId) };
  }
  expect((await rpc(mounted, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
  expect((await rpc(mounted, "agent_browser_snapshot")).status).toBe(200);
  const shortWait = join(fixture.info.dataDir, "short-approval-wait");
  writeFileSync(shortWait, "");
  let parked: { status: number; body: string };
  try { parked = await rpc(mounted, "agent_browser_click", { selector: "button" }); } finally { unlinkSync(shortWait); }
  // setup, not the behaviour under test: the click parked on an open card and told the bot to end its turn
  expect(parked.body).toContain("WAITING FOR THE OWNER");
  const card = (await messages(threadId)).find(m => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card;
  expect(card?.requestId).toBeTruthy();
  return { bot, room, card, t0, mounted, seen: continuations(threadId) };
}
/** T0 ends as a turn ends (the engine finishes its reply), not by Stop. Settled = the bot went idle, or (an Allow already taken)
 *  the continuation took the bot at T0's idle release; the fixture holds that turn open, so idle is never seen then. */
async function finish(botId: string, threadId: string, t0: any, seen: number) {
  writeFileSync(join(fixture.fixtureFinishGateDir, String(t0.pid)), "finish");
  await expect.poll(async () => continuations(threadId) > seen || !(await busy(botId)), { timeout: 20_000 }).toBe(true);
}
const allow = (bot: any, card: any) => api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "allow" });

function sawBrowserContinuation(marker: string, start: number) {
  const turns = readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").trim().split("\n");
  return turns.slice(start).some(line => JSON.stringify(JSON.parse(line).prompt).includes(marker));
}

it.skipIf(process.platform !== "linux").each(["approval", "setup-decline", "setup-continue"] as const)("Project Stop cancels a waiting browser %s continuation", async kind => {
  const { bot, room, card, t0, seen } = await park(`project-${kind}`, "", kind);
  const threadId = room!.threadId;
  await finish(bot.id, threadId, t0, seen);
  const competing = `__fixture_hold_authority__ project browser competitor ${kind}`;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: competing })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(competing);
  const competingTurn = dump(), competingSeen = continuations(bot.threadId);
  expect(await busy(bot.id)).toBe(true);
  const answer = kind === "approval"
    ? await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.requestId, behavior: "allow" })
    : await api("POST", `/api/threads/${threadId}/browser-setup/${card.messageId}`, { action: kind === "setup-decline" ? "decline" : "continue" });
  expect(answer.status).toBe(200);
  if (kind === "approval") expect(answer.body.outcome).toBe("allowed-once");
  else expect(answer.body.setup).toMatchObject({ continueRequested: true, decision: kind === "setup-decline" ? "declined" : "accepted" });
  expect((await api("POST", `/api/groups/${room!.id}/project/control/stop`, {})).status).toBe(200);
  const start = readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").trim().split("\n").length;
  await finish(bot.id, bot.threadId, competingTurn, competingSeen);
  const tick = (await api("POST", "/api/bots", { name: "Idle release fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  const tickText = `__fixture_hold_authority__ idle release ${kind}`;
  expect((await api("POST", `/api/bots/${tick.id}/messages`, { text: tickText })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000 }).toContain(tickText);
  await finish(tick.id, tick.threadId, dump(), continuations(tick.threadId));

  const marker = { approval: CONTINUED, "setup-decline": "The owner declined optional browser connection", "setup-continue": "The owner explicitly connected a browser profile and chose Continue" }[kind];
  const resumed = () => sawBrowserContinuation(marker, start);
  try { await expect.poll(resumed, { timeout: 8_000 }).toBe(true); } catch { /* checked below */ }
  console.log(`M306 browser ${kind} ${JSON.stringify({ resumed: resumed() })}`);
  expect(resumed()).toBe(false);
}, 120_000);

it.skipIf(process.platform !== "linux")("Project Stop cancels a browser continuation preparing its room", async () => {
  const { bot, room, card, t0, seen } = await park("project-preparing", "", "approval");
  await finish(bot.id, room!.threadId, t0, seen);
  const start = readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").trim().split("\n").length;
  const gate = join(fixture.info.dataDir, "browser-continuation-preparing");
  writeFileSync(gate, "hold");
  try {
    const answer = await api("POST", `/api/threads/${room!.threadId}/respond`, { requestId: card.requestId, behavior: "allow" });
    expect(answer).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
    await expect.poll(() => existsSync(`${gate}.entered`), { timeout: 15_000 }).toBe(true);
    expect((await api("POST", `/api/groups/${room!.id}/project/control/stop`, {})).status).toBe(200);
  } finally { unlinkSync(gate); }
  const resumed = () => sawBrowserContinuation(CONTINUED, start);
  try { await expect.poll(resumed, { timeout: 8_000 }).toBe(true); } catch { /* checked below */ }
  console.log(`M306 browser preparing ${JSON.stringify({ resumed: resumed() })}`);
  expect(resumed()).toBe(false);
}, 120_000);

const browserSetupOptIn = '    optIn: async (botId, profileId, browser, enableTools, revision) => {';
const holdSetupOptIn = `
  browserFixtureFs.writeFileSync(process.env.MURAGE_DATA_DIR + "/setup-profile-confirmed", "");
  const gate = process.env.MURAGE_DATA_DIR + '/browser-setup-continue-pending';
  if (browserFixtureFs.existsSync(gate)) {
    browserFixtureFs.writeFileSync(gate + '.entered', '');
    while (browserFixtureFs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
  }
`;

it.skipIf(process.platform !== "linux")("Project Stop cancels a browser setup Continue waiting for profile setup", async () => {
  const { bot, room, card, t0, seen } = await park("project-opt-in", "", "setup-continue");
  await finish(bot.id, room!.threadId, t0, seen);
  const start = readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").trim().split("\n").length;
  const gate = join(fixture.info.dataDir, "browser-setup-continue-pending");
  const path = `/api/threads/${room!.threadId}/browser-setup/${card.messageId}`;
  writeFileSync(gate, "hold");
  const first = api("POST", path, { action: "continue" });
  try {
    await expect.poll(() => existsSync(`${gate}.entered`), { timeout: 15_000 }).toBe(true);
    expect((await api("POST", `/api/groups/${room!.id}/project/control/stop`, {})).status).toBe(200);
  } finally { unlinkSync(gate); }
  expect((await first).status).toBe(200);
  const resumed = () => sawBrowserContinuation("The owner explicitly connected a browser profile and chose Continue", start);
  try { await expect.poll(resumed, { timeout: 8_000 }).toBe(true); } catch { /* checked below */ }
  console.log(`M306 browser opt-in ${JSON.stringify({ resumed: resumed() })}`);
  expect(resumed()).toBe(false);
  expect((await api("POST", path, { action: "continue" })).status).toBe(200);
  await expect.poll(resumed, { timeout: 15_000 }).toBe(true);
}, 120_000);
// Delay only the return of a real setup operation so Project Stop can finish first.
const setupWaits = String.raw`
  if (url.endsWith('/server/browser-extension-setup.ts')) {
    let source = fs.readFileSync(new URL(url), 'utf8');
    for (const [phase, call] of Object.entries({
      settlement: "await serviceQueue('browser').answer(record.ref.approvalId,{behavior:action==='decline'?'deny':'allow'});",
      replacement: "await this.options.startNewTask!(newest.bindingId!);",
    })) {
      if (!source.includes(call)) throw new Error('Missing setup wait: ' + phase);
      const gate = JSON.stringify(path.join(process.env.MURAGE_DATA_DIR, 'setup-' + phase));
      source = source.replace(call, '{ ' + call + ' const gate = ' + gate + ';' +
        'if (timingFs.existsSync(gate)) { timingFs.writeFileSync(gate + ".entered", "");' +
        'while (timingFs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10)); } }');
    }
    return { format: 'module-typescript', shortCircuit: true, source: 'import * as timingFs from "node:fs";\n' + source };
  }
`;

it.skipIf(process.platform !== "linux").each(["settlement", "replacement"])("Project Stop during browser setup %s cancels the pending answer", async phase => {
  const replacing = phase === "replacement";
  const { bot, room, card, t0, seen, mounted } = await park(phase, "", replacing ? "setup-continue" : "setup-decline");
  const threadId = room!.threadId;
  if (replacing) expect((await rpc(mounted, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
  await finish(bot.id, threadId, t0, seen);
  if (replacing) {
    const endpoint = `/api/bots/${bot.id}/browser-extension`;
    const binding = (await api("GET", endpoint)).body.bindings.findLast((entry: any) => entry.threadId === threadId);
    expect(binding?.bindingId).toBeTruthy();
    expect((await api("POST", endpoint, { action: "stop", bindingId: binding.bindingId })).status).toBe(200);
  }
  const start = readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").trim().split("\n").length;
  const gate = join(fixture.info.dataDir, "setup-" + phase);
  const confirmed = join(fixture.info.dataDir, "setup-profile-confirmed");
  if (existsSync(confirmed)) unlinkSync(confirmed);
  const answer = () => api("POST", `/api/threads/${threadId}/browser-setup/${card.messageId}`, { action: replacing ? "continue" : "decline" });
  writeFileSync(gate, "hold");
  const pending = answer();
  try {
    await expect.poll(() => existsSync(gate + ".entered"), { timeout: 15_000 }).toBe(true);
    expect((await api("POST", `/api/groups/${room!.id}/project/control/stop`, {})).status).toBe(200);
  } finally { unlinkSync(gate); }
  const stopped = await pending;
  expect(stopped.status).toBe(200);
  const marker = replacing ? "The owner explicitly connected a browser profile" : "The owner declined optional browser connection";
  const resumed = () => sawBrowserContinuation(marker, start);
  expect({ confirmed: existsSync(confirmed), resumed: stopped.body.setup.resumed === true || resumed(), queued: stopped.body.setup.continueRequested === true })
    .toEqual({ confirmed: false, resumed: false, queued: false });
  expect((await answer()).status).toBe(200);
  await expect.poll(resumed, { timeout: 15_000 }).toBe(true);
  expect(existsSync(confirmed)).toBe(replacing);
}, 120_000);

/** The pass bar: the task continued (once), or the card the owner sees is already closed with words. Either way never a 500. */
async function honoured(bot: any, card: any, answer: { status: number; body: any }, seen: number) {
  try { await expect.poll(() => continuations(bot.threadId), { timeout: 15_000 }).toBeGreaterThan(seen); } catch { /* checked below */ }
  await new Promise(resolve => setTimeout(resolve, 2000));
  const started = continuations(bot.threadId) - seen, ok = started === 1;
  const shown = (await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card;
  console.log(`H87 ${JSON.stringify({ answer, started, shown: shown && { answered: shown.answered, dismissed: shown.dismissed, held: shown.held } })}`);
  return { answer: answer.status, outcome: ok ? "continued" : started > 1 ? "continued-twice" : shown?.dismissed === true && answer.status !== 200 ? "closed-with-words" : "nothing-happened" };
}

it.skipIf(process.platform !== "linux")("H87 order A: an Allow after the raising turn ended continues the task", async () => {
  const { bot, card, t0, seen } = await park("A");
  await finish(bot.id, bot.threadId, t0, seen);
  const result = await honoured(bot, card, await allow(bot, card), seen);
  expect(result).toEqual({ answer: 200, outcome: "continued" });
}, 120_000);

it.skipIf(process.platform !== "linux")("H87 order B: an Allow inside the raising turn continues the task once that turn ends", async () => {
  const { bot, card, t0, seen } = await park("B");
  const answer = await allow(bot, card);
  // setup: the Allow was taken while T0 still runs (the bot is busy, so the continuation must wait for the turn to end)
  expect(answer).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
  await finish(bot.id, bot.threadId, t0, seen);
  const result = await honoured(bot, card, answer, seen);
  expect(result).toEqual({ answer: 200, outcome: "continued" });
}, 120_000);

it.skipIf(process.platform !== "linux")("H87 order C: a card that outlived a restart is closed before the tap, never a 500", async () => {
  const { bot, card, seen } = await park("C");
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  const before = (await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card;
  const answer = await allow(bot, card);
  const result = await honoured(bot, card, answer, seen);
  // A restart ends the restored task (SEC-07), so the Allow cannot be honoured: the card was closed before the tap (pass 2 of the pre-check).
  expect({ ...result, closedBeforeTap: before?.dismissed === true }).toEqual({ answer: 409, outcome: "closed-with-words", closedBeforeTap: true });
}, 180_000);

it.skipIf(process.platform !== "linux")("H87 order D: after a restart, once Chrome's side starts, the old card is closed before the tap, never a 500", async () => {
  const { bot, card, seen } = await park("D");
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  // The owner presses Connect (index.ts browser-extension route, action connect): that starts Chrome's side, and the start ends the
  // restored task (SEC-07, browser-extension-service.ts). Whether the helper registration itself succeeds here is not under test.
  const connect = await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect", browser: "chrome" });
  // setup: the route ran (a refusal before the start would be 400/403/415)
  expect([200, 409]).toContain(connect.status);
  const before = (await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card;
  const answer = await allow(bot, card);
  const result = await honoured(bot, card, answer, seen);
  expect({ ...result, closedBeforeTap: before?.dismissed === true }).toEqual({ answer: 409, outcome: "closed-with-words", closedBeforeTap: true });
}, 180_000);

// Row E is a GUARD, not a witness: it is GREEN on 4e69d5e4b8 too. With this fixture's engine (claude driver) the Stop's close proof is
// registered before the turn settles (drivers/claude.ts), so the window FABLE :21594 reads in codex does not open here; row G opens it.
it.skipIf(process.platform !== "linux")("H87 order E (FABLE :21594): an Allow inside the turn, then the owner's Stop: nothing continues", async () => {
  // The engine settles its turn on the Stop's SIGTERM before the interrupt call returns (as codex does, FABLE :21594): T0's terminal
  // event then folds while the Stop is still running.
  const { bot, card, seen } = await park("E", "__fixture_error_result_on_stop__ ");
  const answer = await allow(bot, card);
  // setup: the Allow was taken while T0 still runs, so its continuation waits for T0's idle release
  expect(answer).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
  // the owner presses Stop (POST /api/bots/:id/interrupt -> interruptDirectThread)
  const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  try { await expect.poll(() => continuations(bot.threadId), { timeout: 8_000 }).toBeGreaterThan(seen); } catch { /* checked below */ }
  const shown = (await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card;
  const started = continuations(bot.threadId) - seen;
  console.log(`H87 E ${JSON.stringify({ stop: stop.status, started, shown: shown && { answered: shown.answered, dismissed: shown.dismissed } })}`);
  expect({ stop: stop.status, started }).toEqual({ stop: 200, started: 0 });
}, 120_000);

// Row G is FABLE :21594's witness: the same Allow-then-Stop as row E, on an engine whose turn settles before the Stop's interrupt returns
// (codex's order, made here by the stop-after-close hook above). The stopped turn's idle release then drains the parked Allow while
// interruptDirectThread still awaits the engine; nothing may continue after the owner's Stop.
it.skipIf(process.platform !== "linux")("H87 order G (FABLE :21594): an Allow inside the turn, then the owner's Stop, the turn settling before the interrupt returns: nothing continues", async () => {
  const { bot, card } = await park("G", "__fixture_error_result_on_stop__ ");
  const starts = continuationStarts();
  const answer = await allow(bot, card);
  // setup: the Allow was taken while T0 still runs, so its continuation waits for T0's idle release
  expect(answer).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
  // the owner presses Stop (POST /api/bots/:id/interrupt -> interruptDirectThread); the engine answers it in codex's order
  const order = join(fixture.info.dataDir, "stop-after-close");
  writeFileSync(order, "");
  let stop: { status: number; body: any };
  try { stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); } finally { unlinkSync(order); }
  try { await expect.poll(() => continuationStarts() - starts, { timeout: 8_000 }).toBeGreaterThan(0); } catch { /* checked below */ }
  const shown = (await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card;
  console.log(`H87 G ${JSON.stringify({ stop: stop.status, started: continuationStarts() - starts, shown: shown && { answered: shown.answered, dismissed: shown.dismissed } })}`);
  expect({ stop: stop.status, started: continuationStarts() - starts }).toEqual({ stop: 200, started: 0 });
}, 120_000);

/** Continuation turns started, held or not: distinct engine processes whose turn-start dump (FAKE_CLAUDE_DUMP_HISTORY, written before
 *  the hold) carries the continuation's words. A held turn dumps again when the hold opens (same pid), so pids are counted, not lines. */
const continuationStarts = () => { const file = join(fixture.info.dataDir, "turns.jsonl"); return existsSync(file) ? new Set(readFileSync(file, "utf8").split("\n").filter(line => line.includes(CONTINUED)).map(line => JSON.parse(line).pid)).size : 0; };
// Row F is the last held-continuation case. Each prompt releases its own hold after its receipt.
it.skipIf(process.platform !== "linux")("H87 order F (ASTRA :21593): two Allows inside one turn both continue, the second after the first ends", async ({ onTestFinished }) => {
  const { bot, card, t0, mounted, seen } = await park("F");
  const stream = await openSse(fixture.info.url + "/api/events", headers);
  const gate = join(fixture.info.dataDir, "hold-gate-never");
  onTestFinished(() => { writeFileSync(gate, ""); stream.close(); });
  // setup: a second click in the same turn parks on a second step card
  const shortWait = join(fixture.info.dataDir, "short-approval-wait");
  writeFileSync(shortWait, "");
  try { expect((await rpc(mounted, "agent_browser_click", { selector: "a" })).body).toContain("WAITING FOR THE OWNER"); } finally { unlinkSync(shortWait); }
  const second = (await messages(bot.threadId)).find(m => m.card?.tool === "browser_extension_action" && !m.card.answered && m.card.requestId !== card.requestId)?.card;
  expect(second?.requestId).toBeTruthy();
  // setup: both Allows are taken while T0 still runs, so both continuations wait for T0's idle release, where one drain fires both
  for (const c of [card, second]) expect(await allow(bot, c)).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
  const starts = (frame: any) => frame.kind === "runtime" && frame.event.threadId === bot.threadId &&
    frame.event.type === "turn.started" && frame.event.generation > 0;
  const completed = (generation: number) => (frame: any) => frame.kind === "runtime" && frame.event.threadId === bot.threadId &&
    frame.event.type === "turn.completed" && frame.event.generation === generation && frame.event.ok === true;
  const heldPid = async (count: number) => {
    const text = await fixtureFileReceipt(continuationFile(), body => holdsFor(body, bot.threadId).length >= count);
    const held = holdsFor(text, bot.threadId);
    expect(held).toHaveLength(count);
    const { pid } = held.at(-1)!;
    expect(pid).toBeGreaterThan(0);
    return pid;
  };
  const finishHeld = (pid: number) => {
    writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), "finish");
    writeFileSync(`${gate}.${pid}.${bot.threadId}`, "");
  };
  await finish(bot.id, bot.threadId, t0, seen);
  // The fake CLI writes the hold receipt only when this prompt carries the continuation.
  const firstPid = await heldPid(seen + 1);
  const first = await stream.until(starts, 120_000);
  finishHeld(firstPid);

  const firstEnd = await stream.until(completed(first.event.generation), 120_000);
  const secondStart = await stream.until(frame => starts(frame) && frame.event.generation !== first.event.generation, 120_000);
  expect(stream.frames.indexOf(secondStart)).toBeGreaterThan(stream.frames.indexOf(firstEnd));
  finishHeld(await heldPid(seen + 2));
  await stream.until(completed(secondStart.event.generation), 120_000);
  expect(continuations(bot.threadId)).toBe(seen + 2);
  expect([...new Set(stream.frames.filter(starts).map(frame => frame.event.generation))])
    .toEqual([first.event.generation, secondStart.event.generation]);
}, 120_000);

// Area E D3 refusal. MAIN :26063 requires a real answered card, zero provider writes and one visible retry line.
it.skipIf(process.platform !== "linux")("a held card without a stored task refuses its last rebuild with one retry line and zero writes", async () => {
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  const { bot, card, t0, seen } = await park("last-rebuild");
  await finish(bot.id, bot.threadId, t0, seen);
  const promptWrites = () => readFileSync(join(fixture.info.dataDir, "turns.jsonl"), "utf8").split("\n").filter(Boolean).length;
  const before = promptWrites();
  expect(before).toBeGreaterThan(0);
  const refusals = join(fixture.info.dataDir, REFUSAL_RECEIPTS);
  writeFileSync(refusals, bot.threadId + "\n");
  try {
    expect(await allow(bot, card)).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
    // Observe terminal handling even when the owner row is dropped, or a mutant writes a prompt instead.
    await expect.poll(() => promptWrites() > before || readFileSync(fixture.info.logPath, "utf8").includes(`dispatch preparation failed on thread ${bot.threadId}:`), { timeout: 20_000 }).toBe(true);
    expect(readFileSync(refusals, "utf8")).toBe(bot.threadId + "\nrefused\nrefused\n");
    const rows = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
    const stored = fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), rows);
    expect(stored.find(row => row.card?.requestId === card.requestId)?.card.answered).toBe("allow");
    const retries = rows.filter(row => row.role === "bot" && row.kind === "activity" && row.tool?.name === "Murage couldn't start this reply. Send it again.");
    expect({ writes: promptWrites() - before, retries: retries.length }).toEqual({ writes: 0, retries: 1 });
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
  } finally {
    unlinkSync(refusals);
  }
}, 120_000);
