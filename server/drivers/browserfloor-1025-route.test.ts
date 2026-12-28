// q1025-browserfloor (MAIN-RULING :16362 (2), FINAL-TABLE :16356). Owners: built-in floor gate + witnesses = q1025-browserfloor;
// packaged rows = q1025-browsermountpkg; rulings = MAIN. On the packaged Mac and Windows a plain click on the kit page's link
// ("Continue to the next page") came back "YOUR TURN: This step needs you in person (prove you are human). The page could not be read
// well enough to tell", also with No limits: the built-in gate ignored a click's `ref` and could not resolve an `@eN` it had not seen, and
// a failed read became a human check. The floor fires only on positive evidence; a CAPTCHA still stops. This witness enters where the
// engine does: the real browser proxy over stdio, against the real POST /api/internal/unified-browser on a booted server, with the
// turn's own control token. Declared fakes, none of them the thing under test: the agent-browser binary and its native relay (no Chrome
// in the container); the relay serves the kit page (one link) and, once the link is clicked, a human-check page.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { boundProxyState, boundTerminalReason, spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { turnSecret } from "../turn-credential.ts";

const PROXY = fileURLToPath(new URL("./unified-browser-proxy.ts", import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    process.env.MURAGE_AGENT_BROWSER_PATH = process.execPath;
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
    // A channel message (the guest row) reaches the engine with the product's metadata after it; the inert engine still holds the turn.
    process.env.FAKE_TELEGRAM_DIR = path.join(process.env.MURAGE_DATA_DIR, 'telegram'); fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR);
    await import(${JSON.stringify(new URL("../testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    const { pathToFileURL } = await import('node:url');
    const originalCli = path.join(process.cwd(), 'server/testing/fake-claude-cli.ts'), cli = path.join(process.env.MURAGE_DATA_DIR, 'hold-fixture.ts');
    const hold = 'fixtureRequested(promptText(prompt), "__fixture_hold_authority__")';
    let cliSource = fs.readFileSync(originalCli, 'utf8'); if (!cliSource.includes(hold)) throw new Error('hold fixture marker moved');
    cliSource = cliSource.replace(hold, 'promptText(prompt).includes("__fixture_hold_authority__")')
      .replace(/from "([.][^"\\n]+)"/g, (_m, spec) => 'from ' + JSON.stringify(new URL(spec, pathToFileURL(originalCli)).href));
    fs.writeFileSync(cli, cliSource); fs.chmodSync(cli, 0o755);
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); cfg.features = { browser: true }; cfg.instances.verification.config.cli = cli;
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
        const KIT = '- heading "Kit page" [ref=e3]\\\\n- link "Continue to the next page" [ref=e1]';
        const CHECK = '- heading "Security check" [ref=e4]\\\\n- checkbox "I am not a robot" [ref=e2]';
        // Each browser session (each turn's own browser) starts on the kit page; one turn's click never moves another turn's page.
        const text = (value) => ({content: [{type: 'text', text: value}]});
        export function createNativeBrowser() { let page = KIT; return {
          request: async (method, params) => {
            if (method === 'tools/list') return {tools: ['agent_browser_snapshot', 'agent_browser_click', 'agent_browser_get_html'].map(name => ({name, inputSchema: {type: 'object', properties: {}}}))};
            const args = params?.arguments ?? {};
            if (params?.name === 'agent_browser_snapshot') return text(page);
            if (params?.name === 'agent_browser_click') { const did = 'clicked ' + args.selector; if (page === KIT && args.selector === '@e1') page = CHECK; return text(did); }
            if (params?.name === 'agent_browser_get_html' && args.selector === 'e7') return text('<a href="/elsewhere">Elsewhere</a>'); return text('fixture page ' + params?.name);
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
      return next(url, context);
    } });
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A bot on its own (built-in) browser, a turn of the given kind held open on it, and the browser mount the server gave that turn. */
type Start = (bot: any, text: string) => Promise<unknown>;
const ownerTyped: Start = async (bot, text) => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  return bot.threadId;
};
async function heldBrowserTurn(start: Start = ownerTyped, name = "Browser mount fixture") {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: true, composio: false })).status).toBe(200);
  const label = `browsermount-${bot.id}`;
  const started = await start(bot, `__fixture_hold_authority__ ${label} Open https://fixture.test/`);
  let dump: any;
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(row => row.includes(label));
      if (line) dump = withTurnSecrets(JSON.parse(line));
      return !!dump;
    } catch { return false; }
  }, { timeout: 90_000 }).toBe(true);
  const servers = Object.values(dump.mcpConfig.mcpServers) as any[];
  const mounted = servers.find((m: any) => m.env?.MURAGE_CONTROL_URL && m.args?.some((a: string) => a.includes("unified-browser")));
  // The mount belongs to the turn this kind started (its thread), not to another turn of the bot.
  if (mounted && typeof started === "string") expect(mounted.env.MURAGE_THREAD_ID).toBe(started);
  return { bot, mounted, servers, threadId: (mounted?.env.MURAGE_THREAD_ID ?? servers.find((m: any) => m.env?.MURAGE_THREAD_ID)?.env.MURAGE_THREAD_ID) as string };
}

/** The real proxy over stdio, as the engine runs it: requests go one at a time, each after the previous reply. */
async function engineCalls(mounted: any, requests: unknown[]) {
  const child = await spawnBoundProxy("unifiedBrowser", process.execPath, [PROXY], {
    // The mount's env as the server gave it (its owner-turn flag included or not); only the turn token is read from its credential file.
    env: { PATH: process.env.PATH, ...mounted.env, MURAGE_CONTROL_TOKEN: turnSecret("MURAGE_CONTROL_TOKEN", mounted.env) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies: any[] = [];
  const closed = new Promise(resolve => child.once("close", resolve));
  const send = (request: unknown) => child.stdin.write(`${JSON.stringify(request)}\n`);
  const delivered = new Promise<void>(resolve => createInterface({ input: child.stdout }).on("line", line => {
    replies.push(JSON.parse(line));
    // The reply is delivered inside the fixture's release transaction: offer the next request after it, as an engine does (a request
    // written from inside the delivery callback nests a second release transaction and seals the fixture ingress, not the route).
    if (replies.length === requests.length) resolve(); else queueMicrotask(() => send(requests[replies.length]));
  }));
  send(requests[0]);
  let wait: ReturnType<typeof setTimeout> | undefined;
  try {
    // A request the proxy swallows (no reply, no seal) fails on the reply assertion after a bounded wait, not on the test timeout.
    await Promise.race([delivered, closed, new Promise(resolve => { wait = setTimeout(resolve, 15_000); })]);
    clearTimeout(wait);
    return { replies, state: boundProxyState(child), reason: boundTerminalReason(child) };
  } finally { child.kill(); await closed; }
}

const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

const said = (reply: any) => (reply?.result?.content ?? []).map((c: any) => String(c?.text ?? "")).join("\n");

it("q1025-browserfloor WF1: a plain click on the kit page is never a human check; a real human check still stops", async () => {
  const { bot, mounted } = await heldBrowserTurn();
  try {
    const { replies } = await engineCalls(mounted, [
      call(1, "agent_browser_snapshot", {}),
      // The packaged Mac M1-D: the engine named its target as ref.
      call(2, "agent_browser_click", { ref: "e1" }),
      // The packaged Windows M1-D: a ref the gate cannot resolve, so its element read fails.
      call(3, "agent_browser_click", { selector: "@e7" }),
      call(4, "agent_browser_click", { selector: "@e1" }),
      call(5, "agent_browser_snapshot", {}),
      // Positive evidence: the human-check box, by ref and by selector.
      call(6, "agent_browser_click", { ref: "e2" }),
      call(7, "agent_browser_click", { selector: "@e2" }),
    ]);
    expect(replies.map(reply => reply.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(said(replies[1]), "click {ref} on the kit link").not.toMatch(/YOUR TURN/);
    // Past the floor, the route names the argument it takes (`selector`), so the bot retries the same click with it (as for get_text).
    expect(replies[1].result).toMatchObject({ isError: true, code: "browser_arguments" });
    expect(said(replies[2]), "click on a ref the gate never saw").toBe("clicked @e7");
    expect(said(replies[3])).toBe("clicked @e1");
    expect(said(replies[4])).toContain("I am not a robot");
    expect(said(replies[5]), "click {ref} on the human check").toMatch(/^YOUR TURN: This step needs you in person \(prove you are human\)/);
    expect(said(replies[6]), "click {selector} on the human check").toMatch(/^YOUR TURN: This step needs you in person \(prove you are human\)/);
    // MAIN-RULING :16421 (1): the host marks the owner's own typed turn, and only that turn trusts a step the floor could not read.
    expect(mounted.env.MURAGE_BROWSER_OWNER_TURN, "the host's owner-turn flag on the owner's typed turn").toBe("1");
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); }
}, 60_000);

// MAIN-RULING :16483 (2) / ASTRA :16464: every turn kind is started through its real entry on the booted server, which mounts the browser
// (index.ts, the built-in browser mount); the proxy runs on that mount's env as given. Only the owner's typed turn carries the owner flag,
// so only it passes the click on a ref the gate could not read; every other kind gets the v6a floor's refusal.
const runThread = async (runId: string) => {
  let threadId: string | undefined;
  await expect.poll(async () => (threadId = (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === runId)?.threadId), { timeout: 30_000 }).toBeTruthy();
  return threadId!;
};
const routine = (scheduled: boolean): Start => async (bot, text) => {
  const made = await api("POST", "/api/routines", { botId: bot.id, name: bot.name, prompt: text, enabled: scheduled,
    schedule: scheduled ? { type: "once", at: Date.now() + 1000 } : { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  expect(made.status).toBe(201);
  if (!scheduled) {
    const started = await api("POST", `/api/routines/${made.body.routine.id}/run`, {});
    expect(started.status).toBe(201);
    return runThread(started.body.run.id);
  }
  let run: any;
  await expect.poll(async () => (run = (await api("GET", "/api/routines")).body.runs.find((r: any) => r.routineId === made.body.routine.id))?.threadId, { timeout: 90_000 }).toBeTruthy();
  expect(run.triggerSource).toBe("schedule");
  return run.threadId;
};
const webhook: Start = async (bot, text) => {
  const made = await api("POST", "/api/webhooks", { botId: bot.id, name: bot.name, prompt: text });
  expect(made.status).toBe(201);
  const res = await fetch(made.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "fixture" }) });
  expect(res.status).toBe(202);
  return runThread((await res.json() as any).runId);
};
// A person on a paired chat channel who is not linked as the owner: a guest.
const guest: Start = async (bot, text) => {
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
  const dir = join(fixture.info.dataDir, "telegram"), updates: unknown[] = [];
  const arrive = (id: number, body: string) => {
    updates.push({ update_id: id, message: { message_id: id, date: 1700000000 + id, text: body, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
    writeFileSync(join(dir, "staged.json"), JSON.stringify(updates)); renameSync(join(dir, "staged.json"), join(dir, "updates.json"));
  };
  expect((await api("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } })).status).toBe(200);
  const pair = await api("POST", "/api/telegram/pair", { targetBotId: bot.id });
  expect(pair.status).toBe(200); arrive(1, "/pair " + pair.body.code);
  await expect.poll(async () => (await api("GET", "/api/telegram/status")).body.paired, { timeout: 15_000 }).toBe(true);
  const binding = (await api("POST", "/api/memory/action", { action: "humans" })).body.bindings[0];
  expect((await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "person" })).status).toBe(200);
  arrive(2, text);
};
// A guest (or any person other than the owner: a shared thread, an email reply) never reaches the mount: a direct turn mints the
// built-in browser only for the owner's own audience (index.ts, `directOwnerAudience && liveBot && builtInBrowserEnabled(cfg)`). That row
// asserts the turn ran with no browser mount at all, so no owner flag can reach it.
const TURNS: Array<{ row: string; start: Start; owner: boolean; browser?: false }> = [
  { row: "owner typed turn", start: ownerTyped, owner: true },
  { row: "guest turn (paired channel, not the owner)", start: guest, owner: false, browser: false },
  { row: "webhook-triggered turn", start: webhook, owner: false },
  { row: "manually started routine turn", start: routine(false), owner: false },
  { row: "scheduled routine turn", start: routine(true), owner: false },
];
for (const { row, start, owner, browser } of TURNS) it(`q1025-browserfloor WF1b ${row}: ${owner ? "trusts a step the floor could not read" : "keeps the v6a floor"} on the real mount`, async () => {
  const { bot, mounted, servers, threadId } = await heldBrowserTurn(start, `Browser floor ${row}`);
  try {
    if (browser === false) {
      expect(servers.length, `${row}: the turn ran with its mounts`).toBeGreaterThan(0);
      expect(mounted, `${row}: no built-in browser mount`).toBeUndefined();
      return;
    }
    expect(mounted, `${row}: the built-in browser mount`).toBeTruthy();
    const { replies } = await engineCalls(mounted, [
      call(1, "agent_browser_snapshot", {}),
      // The packaged Windows M1-D click: a ref the gate cannot resolve, so its element read fails.
      call(2, "agent_browser_click", { selector: "@e7" }),
    ]);
    expect(replies.map(reply => reply.id), row).toEqual([1, 2]);
    if (owner) expect(said(replies[1]), `${row}: unread click`).toBe("clicked @e7");
    else expect(said(replies[1]), `${row}: unread click`).toMatch(/^YOUR TURN: This step needs you in person/);
    expect(mounted.env.MURAGE_BROWSER_OWNER_TURN, `${row}: the host's owner-turn flag`).toBe(owner ? "1" : undefined);
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 150_000);

// MAIN-RULING :16855 (2) on QUESTION :16767 (packaged M1-R): on a turn that is not the owner's own, a click named by `ref` reached the floor
// with no target, so a call no browser tool accepts became a human hand-off and the routine stopped. The ref names its element on every
// turn: a plain link passes the floor and the route refuses the argument (nothing runs, the reply names `selector`), and the retry with
// the selector is judged again and runs. A ref on the human check, and a ref the gate never saw (not read live, though "e7" reads benign;
// "@e7" stays unreadable for the owner rows above), still hand off.
const REF_TURNS: Array<{ row: string; start: Start }> = [
  { row: "manually started routine turn", start: routine(false) },
  { row: "scheduled routine turn", start: routine(true) },
  { row: "webhook-triggered turn", start: webhook },
];
for (const { row, start } of REF_TURNS) it(`q1025-browserfloor WF1c ${row}: a ref click gets the argument refusal, not a hand-off; the selector retry runs`, async () => {
  const { bot, mounted, threadId } = await heldBrowserTurn(start, `Browser ref ${row}`);
  try {
    expect(mounted, `${row}: the built-in browser mount`).toBeTruthy();
    expect(mounted.env.MURAGE_BROWSER_OWNER_TURN, `${row}: not the owner's turn`).toBeUndefined();
    const { replies } = await engineCalls(mounted, [
      call(1, "agent_browser_snapshot", {}),
      // The packaged M1-R click: the engine named the kit link by ref.
      call(2, "agent_browser_click", { ref: "e1" }),
      call(3, "agent_browser_click", { selector: "@e1" }),
      call(4, "agent_browser_snapshot", {}),
      call(5, "agent_browser_click", { ref: "e2" }),
      call(6, "agent_browser_click", { ref: "e7" }),
    ]);
    expect(said(replies[1]), `${row}: click {ref} on the kit link`).not.toMatch(/YOUR TURN/);
    expect(replies[1].result, `${row}: the route refuses the argument`).toMatchObject({ isError: true, code: "browser_arguments" });
    expect(said(replies[1])).toMatch(/`ref`.*`selector`/);
    expect(said(replies[2]), `${row}: the selector retry`).toBe("clicked @e1");
    expect(said(replies[3])).toContain("I am not a robot");
    expect(said(replies[4]), `${row}: click {ref} on the human check`).toMatch(/^YOUR TURN: This step needs you in person \(prove you are human\)/);
    expect(said(replies[5]), `${row}: click {ref} the gate never saw`).toMatch(/^YOUR TURN: This step needs you in person/);
    expect(replies.map(reply => reply.id), row).toEqual([1, 2, 3, 4, 5, 6]);
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }); }
}, 150_000);
