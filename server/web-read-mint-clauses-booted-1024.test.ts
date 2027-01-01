import { createServer, type Server } from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

// Mint-clause witnesses of card-free web reads (1.0.24 row 62, design r3 W18, r3.1 A3), on a booted server. One turn per fixture, each
// satisfying every mint clause but one; the search reply must carry no result id there, and a `result` call must be refused with no
// page and no connection. Clause 1 (the turn is not one Full access or No limits covers): Full access (its policy level still reads Ask) and No limits. Clause 2 (not the owner's own direct line):
// a routine run. Clause 4 (env proxy on): a second server booted with NODE_USE_ENV_PROXY. Controls: Ask and Auto mint. The clauses
// of the owner-direct predicate (index.ts ownerDirectTurn) have booted rows: a routine run, unattended starts (end of file), the owner's line in a
// room, and a turn another bot handed off; owner-started.test.ts tables the marks themselves. Clause 3 is in web-read-booted.
const HOST = "pages.example.test", PROVIDER = (rows: { title: string; url: string; snippet: string }[]) => `process.env.MURAGE_TAVILY_SEARCH_KEY='fixture-key';{const fs=await import('node:fs');const file=process.env.MURAGE_DATA_DIR+'/config.json';const cfg=JSON.parse(fs.readFileSync(file,'utf8'));cfg.webSearch=Object.assign(cfg.webSearch||{},{provider:'tavily'});fs.writeFileSync(file,JSON.stringify(cfg));const realFetch=globalThis.fetch;globalThis.fetch=(input,init)=>String(input?.url??input)==='https://api.tavily.com/search'?Promise.resolve(new Response(JSON.stringify({results:${JSON.stringify(rows.map(row => ({ title: row.title, url: row.url, content: row.snippet })))}}),{status:200,headers:{'content-type':'application/json'}})):realFetch(input,init);}\n`; // the search provider's answer on a tree with no web-read seam (no egress here): the same rows, at the provider's one address
type Box = { fixture: VerificationServer; owner: Record<string, string>; bots: string[]; tokens: Set<string> };
let site: Server, hits = 0;
let main: Box, proxied: Box, unready: Box, lone: Box;
const api = async (box: Box, method: string, path: string, body?: unknown, auth?: Record<string, string>) => {
  const response = await fetch(box.fixture.info.url + path, { method, headers: { ...(auth ?? box.owner), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
async function boot(instrumentation?: string, unreadyGuard = false): Promise<Box> {
  const port = (site.address() as { port: number }).port;
  const rows = [{ title: "Sales", url: `http://${HOST}/sales`, snippet: "A sales page" }, { title: "More", url: `http://${HOST}/more`, snippet: "Another page" }];
  let fixture: VerificationServer;
  try { fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test", MURAGE_TEST_WEB_READ: JSON.stringify({ host: HOST, port, rows, ...(unreadyGuard ? { unready: true } : {}) }) }, instrumentationSource: PROVIDER(rows) + (instrumentation ?? "") }); }
  catch (error) {
    const log = /see (\S+\.log)/.exec(String(error))?.[1];
    throw new Error(`${error}\n${log ? readFileSync(log, "utf8").slice(-2500) : ""}`);
  }
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  const owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  // 1.0.25: an owner-created bot starts at Full access unless the owner chose a level; the Ask and Auto controls need an Ask start
  const pinned = await fetch(fixture.info.url + "/api/config", { method: "PATCH", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ newBots: { permissionLevel: "ask" } }) });
  expect(pinned.status).toBe(200);
  return { fixture, owner, bots: [], tokens: new Set() };
}
const tokenOf = (box: Box) => { try { return withTurnSecrets(JSON.parse(readFileSync(box.fixture.fixtureDumpPath, "utf8"))).mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string | undefined; } catch { return undefined; } };
/** Waits for the held fixture turn that `start` begins and returns its capability token. */
async function held(box: Box, start: () => Promise<void>): Promise<string> {
  rmSync(box.fixture.fixtureDumpPath, { force: true });
  await start();
  let token = "";
  await vi.waitFor(() => { const seen = tokenOf(box); if (!seen || box.tokens.has(seen)) throw new Error("Waiting for the isolated fixture turn."); token = seen; }, { timeout: 45_000 });
  box.tokens.add(token);
  return token;
}
async function ownerTurn(box: Box, patch: Record<string, unknown>) {
  const bot = (await api(box, "POST", "/api/bots", { name: `Mint clause ${box.bots.length}` })).body.bot as { id: string; threadId: string };
  box.bots.push(bot.id);
  // Full access and No limits are level changes: the owner reviews the change first (preview), then confirms it with that preview's id
  let confirm: Record<string, unknown> = {};
  if (patch.fullAccess) {
    const preview = await api(box, "POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", targetLevel: patch.noLimits ? "no-limits" : "full" });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    confirm = { settingsScope: "defaults", previewId: preview.body.previewId, ifRev: preview.body.botRev };
  }
  const patched = await api(box, "PATCH", `/api/bots/${bot.id}`, { ...patch, ...confirm });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  const token = await held(box, async () => { expect((await api(box, "POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__", threadId: bot.threadId })).status).toBe(202); });
  return { bot, token };
}
const internal = (box: Box, who: { bot: { id: string; threadId: string }; token: string }, path: string, extra: Record<string, unknown>) =>
  api(box, "POST", path, { fromBotId: who.bot.id, fromThreadId: who.bot.threadId, ...extra }, { authorization: `Bearer ${who.token}` });
const search = async (box: Box, who: { bot: { id: string; threadId: string }; token: string }) => {
  const reply = await internal(box, who, "/api/internal/web-search", { query: "sales page" });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.results as { url: string; result_id?: string }[];
};

beforeAll(async () => {
  site = createServer((_req, res) => { hits++; res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<html><body><p>the page MINT_BODY</p></body></html>"); });
  await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
  main = await boot();
  proxied = await boot("process.env.NODE_USE_ENV_PROXY = '1';");
  unready = await boot(undefined, true);
  lone = await boot("process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';"); // The unattended rows verify each prompt, including on a reused session.
}, 400_000);
afterAll(async () => {
  for (const box of [main, proxied, unready, lone]) {
    if (!box) continue;
    for (const id of box.bots) await runControlMurage(["interrupt", "--bot", id, "--url", box.fixture.info.url]).catch(() => undefined);
    await box.fixture.close();
  }
  await new Promise<void>(done => site?.close(() => done()));
}, 120_000);

/** A fixture that must mint nothing: no id on any row, and a `result` call naming a made-up id is refused with no connection. */
async function expectNoIds(box: Box, who: { bot: { id: string; threadId: string }; token: string }, why: string) {
  const before = hits;
  const rows = await search(box, who);
  expect(rows.length, why).toBeGreaterThan(0);
  expect(rows.map(row => row.result_id), `${why}: no id`).toEqual(rows.map(() => undefined));
  const refused = await internal(box, who, "/api/internal/web-read", { input: { result: "0000-1-1" } });
  expect(refused.status, `${why}: a result call is refused`).not.toBe(200);
  expect(refused.body.text, why).toBeUndefined();
  expect(hits, `${why}: no connection`).toBe(before);
}

for (const [level, patch] of [["Ask", {}], ["Auto", { autoApprove: true, acknowledgeLocalAuto: true }]] as const) {
  it(`W18 control: at ${level} on a direct owner turn the search reply carries result ids`, async () => {
    const who = await ownerTurn(main, patch);
    const rows = await search(main, who);
    expect(rows.every(row => typeof row.result_id === "string"), `${level}: every row has an id`).toBe(true);
  }, 120_000);
}

it("W18 clause 1: at Full access (policy level still Ask) the search reply carries no result id and a result call is refused", async () => {
  await expectNoIds(main, await ownerTurn(main, { autoApprove: true, acknowledgeLocalAuto: true, fullAccess: true, acknowledgeFullAccess: true }), "Full access");
}, 120_000);

it("W18 clause 1: at No limits the search reply carries no result id and a result call is refused", async () => {
  await expectNoIds(main, await ownerTurn(main, { autoApprove: true, acknowledgeLocalAuto: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true }), "No limits");
}, 120_000);

it("W18 clause 2: a routine run (not the owner's own direct line) gets no result id and a result call is refused", async () => {
  const bot = (await api(main, "POST", "/api/bots", { name: "Mint clause routine" })).body.bot as { id: string; threadId: string };
  main.bots.push(bot.id);
  let routineId = "";
  const token = await held(main, async () => {
    const created = await api(main, "POST", "/api/routines", { botId: bot.id, name: "Mint clause routine", prompt: "__fixture_hold_authority__ routine", schedule: { type: "once", at: Date.now() + 3_600_000 } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    routineId = created.body.routine?.id ?? created.body.id;
    const run = await api(main, "POST", `/api/routines/${routineId}/run`, {});
    expect(run.status, JSON.stringify(run.body)).toBe(201);
  });
  const run = (await api(main, "GET", "/api/routines")).body.runs?.find((r: any) => r.botId === bot.id && r.routineId === routineId);
  expect(run?.threadId, "the run this fixture started is the one whose turn holds the token").toBeTruthy();
  const who = { bot: { id: bot.id, threadId: run.threadId }, token };
  await expectNoIds(main, who, "routine run");
}, 120_000);

/** The identity the held fixture turn was started with (its own agents mount), so a row never guesses which thread a room or a hand-off ran on. */
const heldIdentity = (box: Box) => { const env = withTurnSecrets(JSON.parse(readFileSync(box.fixture.fixtureDumpPath, "utf8"))).mcpConfig.mcpServers.agents.env as Record<string, string>; return { id: env.MURAGE_BOT_ID, threadId: env.MURAGE_THREAD_ID }; };

it("W18 clause 2: the owner's line in a room (not a direct chat) gets no result id and a result call is refused", async () => {
  const bot = (await api(main, "POST", "/api/bots", { name: "Mint clause room member" })).body.bot as { id: string; threadId: string };
  main.bots.push(bot.id);
  const group = (await api(main, "POST", "/api/groups", { name: "Mint clause room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
  expect(group?.threadId, "the room exists").toBeTruthy();
  try {
    const token = await held(main, async () => { expect((await api(main, "POST", `/api/groups/${group.id}/messages`, { text: "__fixture_hold_authority__ mint clause room" })).status).toBe(202); });
    const turn = heldIdentity(main);
    expect(turn.id, "the held turn is the room member's").toBe(bot.id);
    expect(turn.threadId, "and it runs outside the member's direct chat").not.toBe(bot.threadId);
    await expectNoIds(main, { bot: turn, token }, "room turn");
  } finally { await api(main, "POST", `/api/groups/${group.id}/interrupt`, {}); }
}, 120_000);

it("W18 clause 2: a turn another bot handed off (ask-bot) gets no result id and a result call is refused", async () => {
  // the sender is at No limits so the hand-off itself needs no card; the receiver is a plain Ask bot, which mints on its owner's own line (the Ask control)
  const sender = await ownerTurn(main, { autoApprove: true, acknowledgeLocalAuto: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  const receiver = (await api(main, "POST", "/api/bots", { name: "Mint clause receiver" })).body.bot as { id: string; threadId: string };
  main.bots.push(receiver.id);
  // ask-bot answers only when the receiver's turn ends, so it is not awaited: the receiver's held turn is the fixture
  let sent: { status: number; body: any } | undefined;
  const token = await held(main, async () => { void internal(main, sender, "/api/internal/ask-bot", { toBotId: receiver.id, message: "__fixture_hold_authority__ mint clause hand-off" }).then(reply => { sent = reply; }, () => undefined); })
    .catch(error => { throw new Error(`${error}\nask-bot answered ${JSON.stringify(sent)}`); });
  const turn = heldIdentity(main);
  expect(turn.id, "the held turn is the receiver's, started by the sender's ask").toBe(receiver.id);
  await expectNoIds(main, { bot: turn, token }, "hand-off turn");
}, 120_000);

it("W18 clause 4: with the environment proxy on, the search reply carries no result id and a result call is refused", async () => {
  await expectNoIds(proxied, await ownerTurn(proxied, {}), "env proxy on");
}, 120_000);

it("W18 clause 3b: with the guard self-test failed (guard.ready=false) the search reply carries no result id and a result call is refused", async () => {
  await expectNoIds(unready, await ownerTurn(unready, {}), "guard not ready");
}, 120_000);

// W18 "unattended" (design r3 W18 lists it apart from the routine row): a start nobody proved was the owner's runs unattended
// (startTurn opts.unattended, origin "unproven"). Its three production starts, each on a plain Ask bot, which mints on the owner's
// own line (the Ask control): a send with no desktop or phone proof, an edit with no proof, and a queued batch holding an unproven line.
// Two layers keep ids from such a turn. It is not the owner's audience, so it is started without the agents tools: it holds no
// credential that opens the search route. And were it given them, the owner-direct mint clause still answers no id (expectNoIds).
const noProof = { "x-fixture-caller": "no owner proof" }; // no desktop secret and no companion credential: requestOrigin answers "unproven"
type Dump = { prompt?: unknown; mcpConfig: { mcpServers: Record<string, { env?: Record<string, string> }> } };
const idle = (box: Box, botId: string) => vi.waitFor(async () => { expect((await api(box, "GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, "the bot is idle").toBe(false); }, { timeout: 30_000, interval: 200 });
async function plainBot(box: Box, name: string) {
  const bot = (await api(box, "POST", "/api/bots", { name })).body.bot as { id: string; threadId: string };
  box.bots.push(bot.id);
  return bot;
}
/** Waits for the engine launch of the turn `start` begins, known by the words it was started with, and returns what it was launched with. */
async function launched(box: Box, words: string, start: () => Promise<void>): Promise<Dump> {
  rmSync(box.fixture.fixtureDumpPath, { force: true });
  await start();
  let dump: Dump | undefined;
  await expect.poll(() => {
    try { dump = withTurnSecrets(JSON.parse(readFileSync(box.fixture.fixtureDumpPath, "utf8"))) as Dump; } catch { dump = undefined; }
    return JSON.stringify(dump?.prompt ?? "");
  }, { timeout: 45_000, message: "the engine receives the unproven turn's prompt" }).toContain(words);
  return dump!;
}
async function expectUnattendedNoIds(box: Box, bot: { id: string; threadId: string }, dump: Dump, why: string) {
  const servers = dump.mcpConfig.mcpServers;
  const token = servers.agents?.env?.MURAGE_COMMS_TOKEN;
  // were such a turn ever started with the agents tools, the mint clause alone must still answer no id
  if (token) return expectNoIds(box, { bot, token }, why);
  // as started today it has no agents tools: nothing the turn holds opens the search route, so there is no reply to carry an id
  const held = [...new Set(Object.values(servers).flatMap(server => Object.values(server.env ?? {})).filter(value => typeof value === "string" && value.length >= 16))];
  expect(held.length, `${why}: the turn holds the credentials of its other mounts`).toBeGreaterThan(0);
  const before = hits;
  for (const secret of held) {
    const who = { bot, token: secret };
    const reply = await internal(box, who, "/api/internal/web-search", { query: "sales page" });
    expect(reply.status === 200 ? (reply.body.results ?? []).map((row: { result_id?: string }) => row.result_id) : [], `${why}: no credential of the turn gets a result id`).toEqual(reply.status === 200 ? (reply.body.results ?? []).map(() => undefined) : []);
    const read = await internal(box, who, "/api/internal/web-read", { input: { result: "0000-1-1" } });
    expect(read.status, `${why}: a result call is refused`).not.toBe(200);
    expect(read.body.text, why).toBeUndefined();
  }
  expect(hits, `${why}: no connection`).toBe(before);
}

it("W18 unattended: a send nobody proved was the owner's (no desktop or phone proof) gets no result id and a result call is refused", async () => {
  const bot = await plainBot(lone, "Mint clause unproven send");
  const words = "__fixture_hold_authority__ mint clause unproven send";
  const dump = await launched(lone, words, async () => { const sent = await api(lone, "POST", `/api/bots/${bot.id}/messages`, { text: words, threadId: bot.threadId }, noProof); expect(sent.status, JSON.stringify(sent.body)).toBe(202); });
  await expectUnattendedNoIds(lone, bot, dump, "unproven send");
  await api(lone, "POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(lone, bot.id);
}, 120_000);

it("W18 unattended: an edit nobody proved was the owner's reruns the turn unattended: no result id and a result call is refused", async () => {
  const bot = await plainBot(lone, "Mint clause unproven edit");
  // Stop the owner's first turn before an unsigned caller tries to edit it.
  const first = "__fixture_hold_authority__ mint clause line to edit";
  await held(lone, async () => { expect((await api(lone, "POST", `/api/bots/${bot.id}/messages`, { text: first, threadId: bot.threadId })).status).toBe(202); });
  expect((await api(lone, "POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
  await idle(lone, bot.id);
  const line = ((await api(lone, "GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[]).filter(m => m.role === "user" && m.text === first).at(-1);
  expect(line?.id, "the owner's line is in the chat").toBeTruthy();
  const words = "__fixture_hold_authority__ mint clause edited with no proof";
  // H122 (MAIN :27985, :28138) hides the owner's line. Only the caller's own line can exercise an unattended edit.
  expect((await api(lone, "POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { text: words }, noProof)).status).toBe(404);
  const original = "__fixture_hold_authority__ mint clause unsigned original";
  let ownId: string | undefined;
  await launched(lone, original, async () => {
    const sent = await api(lone, "POST", `/api/bots/${bot.id}/messages`, { text: original, threadId: bot.threadId }, noProof);
    expect(sent.status).toBe(202);
    ownId = sent.body.message?.id;
    expect(ownId).toBeTruthy();
  });
  expect((await api(lone, "POST", `/api/bots/${bot.id}/interrupt`, {})).status).toBe(200);
  await idle(lone, bot.id);
  const dump = await launched(lone, words, async () => {
    const edited = await api(lone, "POST", `/api/bots/${bot.id}/messages/${ownId}/edit`, { text: words }, noProof);
    expect(edited.status, JSON.stringify(edited.body)).toBe(202);
  });
  await expectUnattendedNoIds(lone, bot, dump, "unproven edit");
  await api(lone, "POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(lone, bot.id);
}, 120_000);

it("W18 unattended: a queued batch that holds an unproven line drains into an unattended turn: no result id and a result call is refused", async () => {
  const bot = await plainBot(lone, "Mint clause unproven drain");
  await held(lone, async () => { expect((await api(lone, "POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__ mint clause busy turn", threadId: bot.threadId })).status).toBe(202); });
  const { pid } = JSON.parse(readFileSync(lone.fixture.fixtureDumpPath, "utf8")) as { pid: number };
  expect(Number.isSafeInteger(pid)).toBe(true);
  // the bot is busy: the unproven line waits in the queue, and runs as its own turn when the owner's turn has ended
  const words = "__fixture_hold_authority__ mint clause queued with no proof";
  const queued = await api(lone, "POST", `/api/bots/${bot.id}/messages`, { text: words, threadId: bot.threadId }, noProof);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  expect(queued.body.queued, "the unproven line was queued behind the busy turn").toBe(true);
  // Stop would hold the unproven line. The regular finish must drain it.
  const dump = await launched(lone, words, async () => {
    writeFileSync(join(lone.fixture.fixtureFinishGateDir, String(pid)), "finish");
  });
  await expectUnattendedNoIds(lone, bot, dump, "unproven queued drain");
}, 120_000);
