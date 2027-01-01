import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { brokerPathAccepted, brokerPathFromArgv } from "./permission-pipe.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/browser-display-fixture.ts";
import { once } from "node:events";
import { readFileSync, mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

import { turnSecret } from "./turn-credential.ts";
import { BROWSER_HELD_FOR_ANSWER_REASON } from "../shared/browser-unavailable.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const sockets: Socket[] = [];
const evidence: unknown[] = [];
const api = async (method: string, path: string, body?: unknown) => {
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), body);
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const messages = async (thread: string) => fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), (await api("GET", `/api/threads/${thread}/messages?limit=100`)).body.messages);
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
    process.env.MURAGE_USER_DATA = dataDir;
    ${fakeHostDescriptorSource({ driverSource: "", driverEnv: {} })}
    process.env.MURAGE_AGENT_BROWSER_PATH = process.execPath;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.features = { browser: true };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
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
        // BROWSERQ-1020: while the marker files exist this engine never confirms a turn's close, then says it holds no child of it.
        const mark = name => "globalThis.process.getBuiltinModule('node:fs').existsSync(globalThis.process.env.MURAGE_DATA_DIR + '/" + name + "')";
        let source = fs.readFileSync(new URL(url), 'utf8');
        const swap = (from, to) => { if (!source.includes(from)) throw new Error('fixture anchor changed: ' + from); source = source.replace(from, to); };
        swap('awaitTurnTeardown: async (threadId, turnId) => {', 'awaitTurnTeardown: async (threadId, turnId) => { if (' + mark('teardown-hold') + ') return { closeConfirmed: false, reason: "timeout" };');
        swap('awaitTurnClose: (threadId, turnId) => {', 'awaitTurnClose: (threadId, turnId) => { if (' + mark('teardown-hold') + ') return new Promise(() => {});');
        swap('knowsTurnClose: (threadId, turnId) => {', 'knowsTurnClose: (threadId, turnId) => { if (' + mark('teardown-hold') + ') return ' + mark('engine-no-child') + ' ? false : true;');
        // FPFIXA-R7: while a marker exists, the Stop's interrupt still closes the turn (its open question retires on the closing broker), then
        // rejects (interrupt-reject) or answers an unconfirmed close (interrupt-unconfirmed).
        swap('if (live) return stopProofs.get(live.turnId)?.promise ?? { closeConfirmed: false, reason: "stop-failed" };', 'if (live) { const proof = await (stopProofs.get(live.turnId)?.promise ?? { closeConfirmed: false, reason: "stop-failed" }); if (' + mark('interrupt-reject') + ') throw new Error("fixture interrupt rejected"); if (' + mark('interrupt-unconfirmed') + ') return { closeConfirmed: false, reason: "stop-failed" }; return proof; }');
        // M1b on Windows: the dead engine's connections end first and its exit is seen later. While the marker exists the exit waits.
        swap('child.once("exit", releaseOverlay);', 'child.once("exit", releaseOverlay); { const handle = child._handle, seen = handle?.onexit; if (typeof seen !== "function") throw new Error("fixture: no exit handler"); handle.onexit = (...told) => { const late = () => { if (' + mark('engine-connections-first') + ') setTimeout(late, 25); else seen.apply(handle, told); }; late(); }; }');
        return { format: 'module-typescript', shortCircuit: true, source };
      }
      if (url.endsWith('/drivers/cli-mount-relay.ts')) {
        // M1b: a dead engine's exit and the end of its connections reach Murage in either order (on Windows the connections end first). While
        // the marker exists the connections' end waits, so the exit is seen first.
        // next() first: the mount-evidence preload instruments this same file, and question() reads what it records.
        const loaded = next(url, context), source = Buffer.from(loaded.source).toString('utf8'), from = 'socket.on("close", () => {' + String.fromCharCode(10) + '      clearTimeout(timer);';
        if (source.split(from).length !== 2) throw new Error('fixture anchor changed: ' + from);
        const late = "globalThis.process.getBuiltinModule('node:fs').existsSync(globalThis.process.env.MURAGE_DATA_DIR + '/engine-exit-first')";
        return { ...loaded, source: source.replace(from, 'socket.on("close", async () => { while (' + late + ') await new Promise(resolve => setTimeout(resolve, 25));' + from.slice(from.indexOf(String.fromCharCode(10)))) };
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
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  if (fixture && process.env.BROWSER_WAIT_EVIDENCE) {
    const dir = process.env.BROWSER_WAIT_EVIDENCE; mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workflow.json"), JSON.stringify({ info: fixture.info, evidence }, null, 2));
    writeFileSync(join(dir, "server.log"), readFileSync(fixture.info.logPath));
  }
  await fixture?.close();
});
async function hold(botId: string, threadId: string, label: string) {
  label = `${label}-${threadId}`;
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text: `__fixture_hold_authority__ ${label} Open https://fixture.test/` })).status).toBe(202);
  let dump: any;
  await expect.poll(() => { try { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return JSON.stringify(dump.prompt).includes(label); } catch { return false; } }, { timeout: 20_000 }).toBe(true);
  const status = await api("GET", `/api/bots/${botId}/browser-extension`);
  const binding = status.body.bindings?.find((b: any) => b.threadId === threadId);
  if (binding) expect((await api("POST", `/api/bots/${botId}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: "https://fixture.test", access: "allow" })).status).toBe(200);
  return dump;
}
function mount(dump: any) { return Object.values(dump.mcpConfig.mcpServers).find((m: any) => m.env?.MURAGE_CONTROL_URL && m.args?.some((a: string) => a.includes("unified-browser"))) as any; }
async function rpc(mounted: any, name = "agent_browser_snapshot", args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const res = await fetch(fixture.info.url + "/api/internal/unified-browser", { method: "POST", signal, headers: { authorization: `Bearer ${turnSecret("MURAGE_CONTROL_TOKEN", mounted.env)}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = { error: text }; }
  const result = { status: res.status, body };
  evidence.push({ rpc: name, result });
  return result;
}
async function expectRevoked(mounted: any, retired = true) {
  // MAIN RULING INT-CONFLICT-DEFAULT d87055bbc3 93532017acc: a recognized retired generation is refused before live binding lookup; restart forgets the token and keeps the context-free fence response.
  expect(await rpc(mounted)).toEqual(retired
    ? { status: 401, body: { error: "internal turn owner is unavailable" } }
    : { status: 409, body: { error: LEDGER_REFUSAL_LINE } });
}
async function choose(botId: string, profile?: string) {
  const preview = await api("GET", `/api/bots/${botId}/browser-choice/preview?mode=builtin${profile ? `&profile=${profile}` : ""}`);
  expect(preview.status).toBe(200);
  return api("PATCH", `/api/bots/${botId}`, { browserChoice: { mode: "builtin", profile, baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } });
}
async function create(profile?: string) {
  const bot = (await api("POST", "/api/bots", { name: "Browser wait fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false })).status).toBe(200);
  if (profile === "extension") {
    const preview = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension&profile=profile`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const chosen = await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-extension", profile: "profile", baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } });
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browserApproval: "step" })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/browser-extension/sites`, { profileId: "profile", origin: "https://fixture.test", rule: "allow" })).status).toBe(200);
  } else if (profile) expect((await choose(bot.id, profile)).body.applied).toBe(true);
  const second = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Sibling" })).body.task.threadId;
  return { bot, second };
}
async function question(dump: any, threadId: string, kind = "question") {
  const broker = brokerPathFromArgv(dump.mcpConfig.mcpServers.muragebox.args[1]);
  expect(brokerPathAccepted(broker)).toBe(true);
  const socket = connect(broker); sockets.push(socket); await once(socket, "connect");
  socket.on("data", data => evidence.push({ broker: data.toString() }));
  socket.write(JSON.stringify({ t: "ask", kind, id: "owner-question", tool: kind === "question" ? "AskUserQuestion" : "Bash", input: kind === "permission" ? { command: "rm ./NEVER_EXECUTED_BROWSER_FIXTURE" } : { questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }], multiSelect: false }] } }) + "\n");
  let card: any;
  await expect.poll(async () => { card = (await messages(threadId)).find(m => m.card?.requestId && !m.card.answered)?.card; return !!card; }, { timeout: 5000 }).toBe(true);
  return card;
}
it.each([[undefined, "question"], ["guest", "question"], [undefined, "permission"], ["guest", "permission"], ["extension", "question"], ["extension", "permission"]])("lends %s browser during owner %s, then resumes with a fresh snapshot", async (profile, kind) => {
  const { bot, second } = await create(profile);
  let third: string | undefined;
  try {
    const first = await hold(bot.id, bot.threadId, "waiting-owner");
    const a = mount(first); expect(a).toBeTruthy(); if (profile === "extension") expect((await rpc(a, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(a)).status).toBe(200);
    const card = await question(first, bot.threadId, kind);
    const next = await hold(bot.id, second, "sibling-with-browser");
    const b = mount(next); expect(b, "sibling must mount the browser while owner is unanswered").toBeTruthy();
    if (profile === "extension") expect((await rpc(b, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(b)).status).toBe(200);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
    third = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next sibling" })).body.task.threadId;
    const c = mount(await hold(bot.id, third!, "another-sibling-with-browser"));
    expect(c).toBeTruthy(); if (profile === "extension") expect((await rpc(c, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200); expect((await rpc(c)).status).toBe(200);
    // Selection stays pinned even though the waiting turn has lent execution.
    expect((await choose(bot.id, profile ? undefined : "guest")).body.queued).toBe(true);
    expect((await rpc(a)).body.code).toBe("browser_waiting_for_owner");
    const submission = { threadId: bot.threadId, requestId: card.requestId, ...(kind === "question" ? { behavior: "answer", answers: [{ id: card.questions[0].id, selected: ["Yes"] }] } : { behavior: "deny" }) };
    const wrongTarget = await api("POST", `/api/threads/${bot.threadId}/respond`, { ...submission, threadId: second });
    expect(wrongTarget).toMatchObject({ status: 400, body: { error: "invalid_display_action" } });
    expect((await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card.answered).toBeFalsy();
    const answer = await api("POST", `/api/bots/${bot.id}/respond`, submission);
    expect(answer.status).toBe(200);
    expect((await rpc(a)).body.code).toBe("browser_busy_sibling");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: third });
    expect((await rpc(a, "agent_browser_get_url")).body.code).toBe("browser_snapshot_required");
    expect((await rpc(a)).status).toBe(200);
    expect((await rpc(a, "agent_browser_get_url")).status).toBe(200);
    evidence.push({ answer, messages: await messages(bot.threadId), sibling: await messages(second) });
  } finally { evidence.push({ messages: await messages(bot.threadId), state: (await api("GET", "/api/bots?messages=0")).body }); for (const threadId of [bot.threadId, second, ...(third ? [third] : [])]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 60_000);

it.each(["unanswered", "answered", "disconnect"])("ends extension reacquisition with a visible bounded state: %s", async end => {
  const { bot, second } = await create("extension");
  const marker = join(fixture.info.dataDir, "short-approval-wait");
  const controller = new AbortController();
  let pending: Promise<any> | undefined;
  try {
    const a = mount(await hold(bot.id, bot.threadId, "bounded-owner"));
    expect((await rpc(a, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(a)).status).toBe(200);
    if (end === "unanswered") writeFileSync(marker, "");
    let outcome: any;
    pending = rpc(a, "agent_browser_click", { selector: "button" }, controller.signal)
      .catch(error => ({ disconnected: String(error) })).then(result => { outcome = result; return result; });
    let card: any;
    await expect.poll(async () => { card = (await messages(bot.threadId)).find(m => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card; return !!card; }, { timeout: 5000 }).toBe(true);
    const b = mount(await hold(bot.id, second, "bounded-sibling"));
    expect((await rpc(b, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(b)).status).toBe(200);
    if (end !== "unanswered") {
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "allow" })).status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(outcome).toBeUndefined();
    }
    if (end === "disconnect") controller.abort();
    await expect.poll(() => outcome, { timeout: 10_000 }).toBeDefined();
    if (end !== "disconnect") {
      expect(outcome).toMatchObject({ status: 409, body: { code: "browser_resume_timeout" } });
      expect(outcome.body.error).toMatch(/step was not run.*Do not retry automatically/);
      const rows = await messages(bot.threadId);
      expect(rows.filter(m => m.tool?.name?.includes("timed out while waiting to resume"))).toHaveLength(1);
      expect(rows.filter(m => JSON.stringify(m).includes(BROWSER_HELD_FOR_ANSWER_REASON))).toHaveLength(0);
      if (end === "unanswered") {
        expect(rows.find(m => m.card?.requestId === card.requestId)?.card).toMatchObject({ options: ["Allow", "Deny"] });
        expect(rows.find(m => m.card?.requestId === card.requestId)?.card.answered).toBeFalsy();
      }
    }
    expect((await rpc(b)).status).toBe(200);
    // No ended RPC may spring back to life when the sibling finally releases.
    const commandFile = join(fixture.info.dataDir, "extension-commands.jsonl");
    const before = readFileSync(commandFile, "utf8");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(readFileSync(commandFile, "utf8").slice(before.length)).not.toContain("Input.dispatchMouseEvent");
    // A new request succeeds: the old RPC's executor and reservation unwound.
    expect((await rpc(a)).status).toBe(200);
    if (end === "unanswered") {
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "deny" })).status).toBe(200);
      expect((await messages(bot.threadId)).find(m => m.card?.requestId === card.requestId)?.card.answered).toBe("deny");
    }
    evidence.push({ bounded: end, outcome, messages: await messages(bot.threadId), sibling: await messages(second) });
  } finally {
    if (existsSync(marker)) unlinkSync(marker);
    controller.abort();
    for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    await pending;
  }
}, 60_000);

it.each(["cancel", "crash", "restart"])("releases a waiting browser across %s and rejects its old capability", async end => {
  const { bot, second } = await create();
  try {
    const first = await hold(bot.id, bot.threadId, `wait-before-${end}`);
    const a = mount(first);
    const old = { env: { MURAGE_CONTROL_TOKEN: turnSecret("MURAGE_CONTROL_TOKEN", a.env) } };
    await question(first, bot.threadId);
    const b = mount(await hold(bot.id, second, `sibling-before-${end}`));
    expect(b).toBeTruthy(); expect((await rpc(b)).status).toBe(200);
    if (end === "restart") {
      evidence.push({ beforeRestart: fixture.info, serverLog: readFileSync(fixture.info.logPath, "utf8") });
      await fixture.restart();
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    } else {
      if (end === "crash") process.kill(first.pid, "SIGKILL"); // Only this fixture's fake provider.
      else expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id);
        return state.tasks.find((t: any) => t.threadId === bot.threadId).busy;
      }, { timeout: 10_000 }).toBe(false);
      expect((await rpc(b)).status).toBe(200);
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
    }
    await expectRevoked(old, end !== "restart");
    const next = mount(await hold(bot.id, second, `browser-after-${end}`));
    expect(next).toBeTruthy(); expect((await rpc(next)).status).toBe(200);
    evidence.push({ end, messages: await messages(bot.threadId), sibling: await messages(second) });
  } finally { for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 60_000);

it("drains an in-flight browser call before admitting the sibling and discards its old result", async () => {
  const { bot, second } = await create();
  const gate = join(fixture.info.dataDir, "browser-call-hold");
  let running: Promise<Awaited<ReturnType<typeof rpc>>> | undefined;
  try {
    const first = await hold(bot.id, bot.threadId, "inflight-holder");
    writeFileSync(gate, "");
    running = rpc(mount(first));
    await expect.poll(() => existsSync(gate + ".entered")).toBe(true);
    await question(first, bot.threadId);
    const sibling = hold(bot.id, second, "inflight-sibling");
    await expect.poll(async () => {
      const state = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id);
      return state.tasks.find((t: any) => t.threadId === second).waitingFor?.resource;
    }).toBe("browser");
    unlinkSync(gate);
    const stale = await running;
    expect(stale).toMatchObject({ status: 409, body: { code: "browser_not_authorized" } }); expect(JSON.stringify(stale.body)).not.toContain("fixture page");
    const b = mount(await sibling); expect(b).toBeTruthy(); expect((await rpc(b)).status).toBe(200);
    evidence.push({ inflight: stale, sibling: await messages(second) });
  } finally {
    if (existsSync(gate)) unlinkSync(gate);
    await running;
    for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
  }
}, 60_000);


it("resumes an extension bootstrap tab by navigating, then requires a fresh snapshot", async () => {
  const { bot, second } = await create("extension");
  try {
    const first = await hold(bot.id, bot.threadId, "bootstrap-owner"); const a = mount(first);
    const card = await question(first, bot.threadId);
    expect(mount(await hold(bot.id, second, "bootstrap-sibling"))).toBeTruthy();
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
    await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "answer", answers: [{ id: card.questions[0].id, selected: ["Yes"] }] });
    const opened = await rpc(a, "agent_browser_open", { url: "https://fixture.test/" });
    expect(opened, "bootstrap navigation must recover without a snapshot of about:blank").toMatchObject({ status: 200 });
    expect((await rpc(a, "agent_browser_click", { selector: "button" })).body.code).toBe("browser_snapshot_required");
    expect((await rpc(a, "agent_browser_open", { url: "https://fixture.test/other" })).status).toBe(409);
    expect((await rpc(a)).status).toBe(200);
    expect((await rpc(a, "agent_browser_get_url")).status).toBe(200);
    evidence.push({ bootstrap: opened, messages: await messages(bot.threadId) });
  } finally { for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 60_000);

it.each(["site", "action"].flatMap(kind => ["answer", "cancel", "restart", "stop-after-answer"].map(end => [kind, end])))
("lends extension browser during %s approval and handles %s", async (kind, end) => {
  const { bot, second } = await create("extension");
  let pending: Promise<any> | undefined;
  try {
    const first = await hold(bot.id, bot.threadId, "extension-approval"); const a = mount(first);
    if (kind === "site") {
      const binding = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings.find((b: any) => b.threadId === bot.threadId);
      expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "site", bindingId: binding.bindingId, origin: "https://fixture.test", access: "ask" })).status).toBe(200);
    }
    else { expect((await rpc(a, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200); expect((await rpc(a)).status).toBe(200); }
    pending = rpc(a, kind === "site" ? "agent_browser_open" : "agent_browser_click", kind === "site" ? { url: "https://fixture.test/" } : { selector: "button" }).catch(error => ({ disconnected: String(error) }));
    let card: any;
    await expect.poll(async () => { card = (await messages(bot.threadId)).find(m => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card; return !!card; }, { timeout: 5000 }).toBe(true);
    const ownerBinding = (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings.find((b: any) => b.threadId === bot.threadId).bindingId;
    const commands = () => existsSync(join(fixture.info.dataDir, "extension-commands.jsonl")) ? readFileSync(join(fixture.info.dataDir, "extension-commands.jsonl"), "utf8").split("\n").filter(line => line && JSON.parse(line).bindingId === ownerBinding).join("\n") : "";
    const beforeAnswer = commands();
    const b = mount(await hold(bot.id, second, "extension-approval-sibling"));
    expect(b, "sibling must mount the browser while extension approval is unanswered").toBeTruthy();
    expect((await rpc(b, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(b)).status).toBe(200);
    expect((await rpc(a)).body.code).toBe("browser_waiting_for_owner");
    expect(commands(), "the parked RPC must send no browser commands while its card waits").toBe(beforeAnswer);
    if (end === "restart") {
      evidence.push({ beforeRestart: fixture.info, serverLog: readFileSync(fixture.info.logPath, "utf8") });
      await fixture.restart();
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
      await expectRevoked(a, false);
      const nextThread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "After restart" })).body.task.threadId;
      expect(mount(await hold(bot.id, nextThread, "extension-after-restart"))).toBeTruthy();
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: nextThread });
    } else if (end === "cancel") {
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      await expectRevoked(a);
      expect((await rpc(b)).status).toBe(200);
    } else {
      // Answer while the sibling owns the route: the approval continuation must wait for ownership.
      let settled = false; void pending.then(() => { settled = true; });
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: card.requestId, behavior: "allow" })).status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 100)); expect(settled).toBe(false);
      expect(commands(), "the answer cannot dispatch until the sibling releases ownership").toBe(beforeAnswer);
      if (end === "stop-after-answer") {
        await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
        expect((await pending).status).toBe(409);
        expect(commands()).toBe(beforeAnswer);
        await expectRevoked(a);
        expect((await rpc(b)).status).toBe(200);
        return;
      }
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
      const result = await pending; expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
      expect(commands().slice(beforeAnswer.length)).toContain(kind === "site" ? "Page.navigate" : "Input.dispatchMouseEvent");
      expect((await rpc(a, "agent_browser_get_url")).body.code).toBe("browser_snapshot_required");
      expect((await rpc(a)).status).toBe(200);
    }
    evidence.push({ kind, end, result: await pending, messages: await messages(bot.threadId), sibling: await messages(second) });
  } finally {
    evidence.push({ kind, end, messages: await messages(bot.threadId), sibling: await messages(second) });
    for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    await pending;
  }
}, 60_000);

// BROWSERQ-1020 (customer-seen on 1.0.19: "1st in line for the browser profile ... About 252 min."), through the real HTTP routes:
// index.ts asks the holder's own engine and the store whether a finished turn is gone (browserExecutions.gone -> turnGone).
// User failure: my turn sat first in line for the browser behind a turn that had ended and whose engine had nothing left of it.
it("BROWSERQ-1020 API: an ended holder keeps the browser while its engine cannot confirm the close, and the turn in line gets it once the engine says it holds no child", async () => {
  const { bot, second } = await create();
  const held = join(fixture.info.dataDir, "teardown-hold"), noChild = join(fixture.info.dataDir, "engine-no-child");
  const waiting = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === second).waitingFor;
  try {
    const first = await hold(bot.id, bot.threadId, "gone-holder");
    expect((await rpc(mount(first))).status).toBe(200);
    writeFileSync(held, "");
    const label = `gone-sibling-${second}`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: second, text: `__fixture_hold_authority__ ${label} Open https://fixture.test/` })).status).toBe(202);
    await expect.poll(async () => (await waiting())?.resource, { timeout: 15_000 }).toBe("browser");
    // The holder's turn ends (its engine process dies); the engine never confirms the close, so the run is retained.
    process.kill(first.pid, "SIGKILL"); // Only this fixture's fake provider.
    await new Promise(resolve => setTimeout(resolve, 4_000));
    // Unknown: the holder is kept, first in line with no minutes.
    const kept = await waiting();
    expect(kept).toMatchObject({ resource: "browser", position: 1 });
    expect(kept.estimateMs).toBeUndefined();
    // Positive evidence: the engine now says it holds no child of that turn. The next 30 s look hands the browser on.
    writeFileSync(noChild, "");
    await expect.poll(async () => (await waiting())?.resource, { timeout: 45_000, interval: 500 }).toBeUndefined();
    let dump: any;
    await expect.poll(() => { try { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return JSON.stringify(dump.prompt).includes(label); } catch { return false; } }, { timeout: 20_000 }).toBe(true);
    const b = mount(dump); expect(b).toBeTruthy();
    expect((await rpc(b)).status).toBe(200);
    evidence.push({ gone: true, holder: await messages(bot.threadId), sibling: await messages(second) });
  } finally {
    for (const marker of [held, noChild]) if (existsSync(marker)) unlinkSync(marker);
    for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
  }
}, 120_000);

it("FPFIXA-R6 Stop of a turn whose owner question is open answers once its interrupt closed the turn (the retired card's refusal does not hold it)", async () => {
  const { bot, second } = await create();
  try {
    const first = await hold(bot.id, bot.threadId, "stop-open-question");
    await question(first, bot.threadId);
    const b = mount(await hold(bot.id, second, "stop-open-question-sibling"));
    expect((await rpc(b)).status).toBe(200);
    // The engine interrupt retires the open question on the closing broker; the Stop must still answer, well inside the test's own time.
    const stop = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    const answered = await Promise.race([stop, new Promise<"no answer">(resolve => setTimeout(() => resolve("no answer"), 20_000))]);
    expect(answered, "Stop of a turn with an open owner question must answer").toMatchObject({ status: 200 });
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.card?.requestId && !m.card.answered), { timeout: 10_000 }).toBe(false);
  } finally {
    // bounded: on a build where this Stop never answers, the clean-up must not turn the failed assertion into a test timeout
    for (const threadId of [second, bot.threadId]) await Promise.race([api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }), new Promise(resolve => setTimeout(resolve, 5_000))]);
  }
}, 60_000);

it.each(["interrupt-reject", "interrupt-unconfirmed"])("FPFIXA-R7 Stop of a turn whose owner question is open answers 409 when its interrupt closed the turn but %s (the retired card's refusal does not hold it)", async marker => {
  const { bot, second } = await create();
  const file = join(fixture.info.dataDir, marker);
  try {
    const first = await hold(bot.id, bot.threadId, `stop-${marker}`);
    await question(first, bot.threadId);
    const b = mount(await hold(bot.id, second, `stop-${marker}-sibling`));
    expect((await rpc(b)).status).toBe(200);
    writeFileSync(file, "");
    // The interrupt retires the open question on the closing broker and then fails or cannot confirm: the Stop answers, unconfirmed.
    const stop = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    const answered = await Promise.race([stop, new Promise<"no answer">(resolve => setTimeout(() => resolve("no answer"), 20_000))]);
    expect(answered, `Stop whose interrupt ${marker} must answer`).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed" } });
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.card?.requestId && !m.card.answered), { timeout: 10_000 }).toBe(false);
  } finally {
    if (existsSync(file)) unlinkSync(file);
    // bounded: on a build where this Stop never answers, the clean-up must not turn the failed assertion into a test timeout
    for (const threadId of [second, bot.threadId]) await Promise.race([api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }), new Promise(resolve => setTimeout(resolve, 5_000))]);
  }
}, 60_000);

// M1b (index.ts interruptDirectThread refusedEarly): the engine dies with the owner question open and never confirms the close, so the run is
// kept and the question's refused reply registers a turn refusal with no lease and no closer, outside any Stop. A Stop that joins that
// refusal waits on a close nobody performs; its own interrupt is that close.
it("FPFIXA-R8 M1b Stop of a kept turn whose open question was refused outside any Stop answers 409 (a refusal nobody closes does not hold it)", async () => {
  const { bot, second } = await create();
  const held = join(fixture.info.dataDir, "teardown-hold"), exitFirst = join(fixture.info.dataDir, "engine-exit-first");
  const refusal = "native fence refusal engine=claudeAgent site=claude.broker.finish kind=turn";
  try {
    const first = await hold(bot.id, bot.threadId, "m1b-gone");
    await question(first, bot.threadId);
    writeFileSync(held, ""); writeFileSync(exitFirst, "");
    const from = readFileSync(fixture.info.logPath, "utf8").length;
    process.kill(first.pid, "SIGKILL"); // Only this fixture's fake provider.
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").slice(from), { timeout: 10_000 }).toContain(refusal);
    unlinkSync(exitFirst);
    expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId).busy).toBe(true);
    const stop = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    const answered = await Promise.race([stop, new Promise<"no answer">(resolve => setTimeout(() => resolve("no answer"), 20_000))]);
    // the dead engine never confirms: the Stop answers unconfirmed and the run stays kept (JOINT RULING STOP-VS-REFUSAL, fail closed)
    expect(answered, "Stop of a kept turn with a refusal nobody closes must answer").toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed" } });
  } finally {
    for (const marker of [held, exitFirst]) if (existsSync(marker)) unlinkSync(marker);
    // bounded: on a build where this Stop never answers, the clean-up must not turn the failed assertion into a test timeout
    for (const threadId of [second, bot.threadId]) await Promise.race([api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }), new Promise(resolve => setTimeout(resolve, 5_000))]);
  }
}, 60_000);

// The other order, the usual one on Windows: the engine's connections end, and its exit is seen only after the Stop was answered.
it("FPFIXA-R8 M1b connections first: Stop of a kept turn whose question ended with the engine's connections answers what is proven", async () => {
  const { bot, second } = await create();
  const held = join(fixture.info.dataDir, "teardown-hold"), connectionsFirst = join(fixture.info.dataDir, "engine-connections-first");
  try {
    const first = await hold(bot.id, bot.threadId, "m1b-connections");
    await question(first, bot.threadId);
    writeFileSync(held, ""); writeFileSync(connectionsFirst, "");
    const from = readFileSync(fixture.info.logPath, "utf8").length;
    process.kill(first.pid, "SIGKILL"); // Only this fixture's fake provider.
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").slice(from), { timeout: 10_000 }).toContain("engine connection closed seals the relay");
    expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId).busy).toBe(true);
    const stop = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    const answered = await Promise.race([stop, new Promise<"no answer">(resolve => setTimeout(() => resolve("no answer"), 20_000))]);
    // Mac and Linux have only the unseen exit to go by, so the Stop stays unconfirmed (fail closed). Windows keeps the engine's whole tree in a
    // job: an empty job is the proof that it is gone (procs.ts awaitCliRootClose), so there the Stop is confirmed and the chat is free.
    expect(answered, "Stop of a kept turn whose engine's exit was not seen yet must answer").toMatchObject(process.platform === "win32"
      ? { status: 200, body: { ok: true } } : { status: 409, body: { code: "provider_stop_unconfirmed" } });
    if (process.platform === "win32") {
      expect(() => process.kill(first.pid, 0), "a confirmed Stop means the engine is gone").toThrow();
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId).busy, { timeout: 10_000 }).toBeFalsy();
    }
    expect((await messages(bot.threadId)).filter(m => m.card?.requestId && !m.card.answered), "no question stays open for an engine that is gone").toEqual([]);
  } finally {
    for (const marker of [held, connectionsFirst]) if (existsSync(marker)) unlinkSync(marker);
    for (const threadId of [second, bot.threadId]) await Promise.race([api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }), new Promise(resolve => setTimeout(resolve, 5_000))]);
  }
}, 60_000);

const waitingFor = async (bot: any, id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === id).waitingFor?.resource;

it("Chrome stays bound before a queued chat reaches its engine, even without screen tools", async () => {
  const { bot, second } = await create("extension");
  const prompt = `__fixture_hold_authority__ morning-${bot.id}`;
  const made = await api("POST", "/api/routines", { name: "Morning pages", prompt, botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
  expect(made.status).toBe(201);
  const run = await api("POST", `/api/routines/${made.body.routine.id}/run`);
  expect(run.status).toBe(201);
  const bindings = async () => (await api("GET", `/api/bots/${bot.id}/browser-extension`)).body.bindings;
  try {
    await expect.poll(() => {
      try { return JSON.stringify(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).prompt).includes(prompt); }
      catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    expect(await bindings()).toHaveLength(1);
    let started = false;
    const chat = hold(bot.id, second, "chrome-chat").then(dump => { started = true; return dump; });
    await expect.poll(async () => await waitingFor(bot, second) || started, { timeout: 20_000 }).toBeTruthy();
    expect(await waitingFor(bot, second)).toBe("browser");
    expect((await bindings()).some((b: any) => b.threadId === second)).toBe(false);
    const cancelled = await api("POST", `/api/routine-runs/${run.body.run.id}/cancel`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const mounted = mount(await chat);
    expect((await bindings()).some((b: any) => b.threadId === second)).toBe(true);
    expect((await rpc(mounted, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: second });
    await api("POST", `/api/routine-runs/${run.body.run.id}/cancel`);
    await api("DELETE", `/api/routines/${made.body.routine.id}`);
  }
}, 90_000);

it("Chrome stays bound as Allow resumes a step with another chat queued for the screen", async () => {
  const { bot, second } = await create("extension");
  // The fake host descriptor covers Mac and Linux. A shared folder keeps the approved holder on Windows.
  const patch = process.platform === "win32" ? { cwd: fixture.fixtureFinishGateDir } : { computer: "local" };
  expect((await api("PATCH", `/api/bots/${bot.id}`, patch)).status).toBe(200);
  try {
    const mounted = mount(await hold(bot.id, second, "approval-holder"));
    expect((await rpc(mounted, "agent_browser_open", { url: "https://fixture.test/" })).status).toBe(200);
    expect((await rpc(mounted)).status).toBe(200);
    const click = rpc(mounted, "agent_browser_click", { selector: "button" });
    const approval = async () => (await messages(second)).find(m => m.card?.tool === "browser_extension_action" && !m.card.answered)?.card;
    await expect.poll(approval, { timeout: 5000 }).toBeTruthy();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ queued" })).status).toBe(202);
    await expect.poll(() => waitingFor(bot, bot.threadId)).toBe(process.platform === "win32" ? "working-folder" : "computer");
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { threadId: second, requestId: (await approval()).requestId, behavior: "allow" })).status).toBe(200);
    expect((await click).status).toBe(200);
  } finally { for (const threadId of [bot.threadId, second]) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 90_000);
