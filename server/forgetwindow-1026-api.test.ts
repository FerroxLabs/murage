// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-forgetwindow (MAIN r2): a start parked in the spend check (index.ts startTurnAdmitting, spendGate.admitStart) while a word Forget
// begins AND ends. Owners: this witness and the startTurn re-read = q1026-forgetwindow; the live Forget stages = cl-liveforget4; the spend
// gate = unchanged. On a started verification server with a Flux bot (its start awaits the account read in spendGate.admitStart), the fixture's
// account read (/v1/key/limits) is held while the file spend-hold exists, so the start is parked exactly there. The real forgetOne
// (memory/forget-one.ts, the call memory/routes.ts makes for POST /api/internal/memory/forget {words}) runs to its end inside the hold, the
// hold is released, and the fake engine's own prompt log (FAKE_CLAUDE_DUMP_LOG) says what the engine received.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const WORDS = "saffron lanterns";
let fixture: VerificationServer;
let headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const turns = () => existsSync(fixture.fixtureTurnLogPath)
  ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [];
const held = () => existsSync(at("spend-held")) ? readFileSync(at("spend-held"), "utf8").split("\n").filter(Boolean).length : 0;

beforeAll(async () => {
  const serverDir = new URL(".", import.meta.url);
  fixture = await launchVerificationServer(process.env, undefined, { qualifySpendPause: true, dumpLog: true, turnLog: { replies: ["fixture reply"] }, env: {
    FAKE_CLAUDE_HOLD_MARKER: "hold-this-turn", FAKE_CLAUDE_HOLD_GATE: "/nonexistent-placeholder",
  }, instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dataDir = process.env.MURAGE_DATA_DIR, at = name => path.join(dataDir, name);
    // the live word Forget needs the memory core (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE)
    process.env.MURAGE_MEMCORE = '1';
    process.env.FAKE_CLAUDE_HOLD_GATE = at('turn-gate'); process.env.FAKE_CLAUDE_HOLD_SEEN = at('turn-held');
    const file = at('config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: 'sk-flux-forgetwindow-fixture-0000000000' }; cfg.spend = { monthlyLimitUsd: 100 };
    fs.writeFileSync(file, JSON.stringify(cfg));
    let seq = 0; const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        if (url.pathname !== '/v1/key/limits') return new Response(null, { status: 404 });
        // the hold: the account read every Flux start awaits in spendGate.admitStart waits while spend-hold exists
        if (fs.existsSync(at('spend-hold'))) {
          fs.appendFileSync(at('spend-held'), 'held\\n');
          while (fs.existsSync(at('spend-hold'))) await new Promise(resolve => setTimeout(resolve, 10));
        }
        const stamp = new Date(Date.UTC(2026, 10, 13, 12, 0, ++seq)).toISOString();
        return Response.json({ key_id: 'fixture-key', key_monthly_budget_usd: null, key_monthly_token_limit: null, spent_usd_this_month: 1,
          tokens_this_month: 0, spend_basis: 'customer_billed_sale', resets_at: '2026-12-01T00:00:00Z', as_of: stamp,
          account_id: 'fixture-account', month: '2026-11', account_spent_usd_this_month: 1, account_as_of: stamp });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated forgetwindow fixture');
    };
    const request = at('forget-request.json'), result = at('forget-result.json');
    setInterval(async () => {
      if (!fs.existsSync(request)) return;
      const { words, reach } = JSON.parse(fs.readFileSync(request, 'utf8'));
      fs.rmSync(request);
      const { forgetOne } = await import(${JSON.stringify(new URL("memory/forget-one.ts", serverDir).href)});
      let reply;
      try { const body = await forgetOne(words, reach); reply = { status: 200, messages: body.messages }; }
      catch (error) { reply = { status: error.status ?? 500, message: String(error.message) }; }
      fs.writeFileSync(result, JSON.stringify(reply));
    }, 20).unref();
    // r5: a phrase forget through the real gate (forget-one.ts forgetPhraseStopped: stopFirst, the crossing record) whose door waits while
    // phrase-gate exists, so the test holds a forget RUNNING; phrase-running says the gate is shut. A phrase forget's words are not kept.
    const phraseRequest = at('phrase-request.json'), phraseResult = at('phrase-result.json');
    setInterval(async () => {
      if (!fs.existsSync(phraseRequest)) return;
      const { phrase, reach } = JSON.parse(fs.readFileSync(phraseRequest, 'utf8'));
      fs.rmSync(phraseRequest);
      const { forgetPhraseStopped, forgetGateState } = await import(${JSON.stringify(new URL("memory/forget-one.ts", serverDir).href)});
      const door = async () => { while (fs.existsSync(at('phrase-gate'))) await new Promise(resolve => setTimeout(resolve, 10)); return { forgotten: 0 }; };
      const done = forgetPhraseStopped(door, reach, phrase);
      while (forgetGateState() !== 'running') await new Promise(resolve => setTimeout(resolve, 5));
      fs.writeFileSync(at('phrase-running'), '1');
      done.then(() => fs.writeFileSync(phraseResult, JSON.stringify({ status: 200 })), error => fs.writeFileSync(phraseResult, JSON.stringify({ status: error.status ?? 500, message: String(error.message) })));
    }, 20).unref();
  ` });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  expect((await api("PUT", "/api/config", { profile: { name: "Window fixture", email: "fixture@example.invalid" } })).status).toBe(200);
}, 90_000);
afterEach(() => { for (const name of ["spend-hold", "turn-gate", "phrase-gate"]) rmSync(at(name), { force: true }); });
afterAll(async () => {
  // evidence outside the repo tree when the runner names a folder for it
  if (fixture && process.env.FW_EVIDENCE_FILE) copyFileSync(fixture.info.logPath, process.env.FW_EVIDENCE_FILE);
  await fixture?.close();
});

async function fluxBot(name: string) {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: "flux-fast" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return made.body.bot as { id: string; threadId: string };
}
async function forgetWords(words: string[], reach: unknown) {
  rmSync(at("forget-result.json"), { force: true });
  writeFileSync(at("forget-request.json"), JSON.stringify({ words, reach }));
  await expect.poll(() => existsSync(at("forget-result.json")), { timeout: 60_000 }).toBe(true);
  return JSON.parse(readFileSync(at("forget-result.json"), "utf8")) as { status: number; messages?: number; message?: string };
}
/** Begin a phrase forget held RUNNING (its door waits while phrase-gate exists); resolves once the gate is shut. */
async function heldPhraseForget(phrase: string, reach: unknown) {
  for (const name of ["phrase-result.json", "phrase-running"]) rmSync(at(name), { force: true });
  writeFileSync(at("phrase-gate"), "1");
  writeFileSync(at("phrase-request.json"), JSON.stringify({ phrase, reach }));
  await expect.poll(() => existsSync(at("phrase-running")), { timeout: 30_000 }).toBe(true);
  return async () => {
    rmSync(at("phrase-gate"), { force: true });
    await expect.poll(() => existsSync(at("phrase-result.json")), { timeout: 60_000 }).toBe(true);
    return JSON.parse(readFileSync(at("phrase-result.json"), "utf8")) as { status: number; message?: string };
  };
}
const transcript = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as Array<{ id: string; role: string; text?: string }>;
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy as boolean | undefined;
/** The chips under the composer (GET /api/bots pendingSends, as the app reads them). */
const chips = async (threadId: string) => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []) as Array<{ state: string; text: string; notice?: string; noticeDetail?: string }>;
const promptsSince = (before: number) => turns().slice(before).map(turn => String(turn.prompt)).join("\n");
/** Where the words sit in a prompt, for the failure message. */
const around = (prompt: string, words: string) => prompt.includes(words) ? prompt.slice(Math.max(0, prompt.indexOf(words) - 300), prompt.indexOf(words) + 200) : prompt.slice(-400);
/** Park the next Flux start in the spend check, run `start`, Forget the words to the end inside the hold, release. Returns the engine turn
 *  count before the start (every engine turn after it is this start's: the tests run one at a time, one bot each). */
async function forgetWhileParked(bot: { id: string; threadId: string }, start: () => Promise<unknown> | void) {
  const before = turns().length, parked = held();
  writeFileSync(at("spend-hold"), "1");
  await start();
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(parked);
  // nothing of the bot is running (an earlier turn has fully ended): the Forget has no turn to stop, the parked start is all there is
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const forgot = await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId });
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  // the Forget ran to its end while the start was parked: the stored line no longer holds the words
  expect((await transcript(bot.threadId)).some(message => message.text?.includes(WORDS))).toBe(false);
  rmSync(at("spend-hold"), { force: true });
  return before;
}

it("Q queued owner line: a drained line the Forget rewrote while its start was parked never reaches the engine with the words", async () => {
  const bot = await fluxBot("Queued window fixture");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first line hold-this-turn", threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(at("turn-held")), { timeout: 30_000 }).toBe(true);
  const first = turns().length;
  // the bot is working: the owner's next line waits in line (stored in the chat), its start comes from the drain
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `please keep ${WORDS} for the trip`, threadId: bot.threadId })).status).toBe(202);
  // r4 (MAIN: the rest of the batch goes on): a second line in the same batch, which the Forget did not touch
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "also bring the maps", threadId: bot.threadId })).status).toBe(202);
  const before = await forgetWhileParked(bot, () => { writeFileSync(at("turn-gate"), "1"); });
  // the first turn was the engine's before the park (the queued line was not steered into it)
  expect(first).toBe(before);
  expect(promptsSince(0)).not.toContain("for the trip");
  // after the release: the drained line reaches the engine in a turn of its own, or it is held as a chip
  const heldChip = async () => (await chips(bot.threadId)).some(chip => chip.text.includes("for the trip"));
  await expect.poll(async () => promptsSince(before).includes("for the trip") || await heldChip(), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const prompt = promptsSince(before);
  console.info("FORGETWINDOW-Q", JSON.stringify({ turns: turns().length - before, chips: await chips(bot.threadId), transcript: await transcript(bot.threadId) }));
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  // the line the Forget rewrote is never sent on its own: it waits for the owner as the Forget's held chip, with the rewritten words
  expect(prompt).not.toContain("for the trip");
  // the other line of the batch goes on: it reaches the engine, and then nothing of the bot stays busy
  await expect.poll(() => promptsSince(before).includes("also bring the maps"), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  expect(promptsSince(before), around(promptsSince(before), WORDS)).not.toContain(WORDS);
  // the held line stays visible under the composer for the owner to send again or dismiss
  expect((await chips(bot.threadId)).map(chip => [chip.state, chip.text, chip.notice, chip.noticeDetail]))
    .toEqual([["refused", "please keep [forgotten] for the trip", "refused", "forgotten"]]);
}, 120_000);

it("R routine run (also a webhook's: the same RoutineManager startTurn, index.ts routine deps): a run parked in the spend check while the Forget ran never reaches the engine with the words", async () => {
  const bot = await fluxBot("Routine window fixture");
  const created = await api("POST", "/api/routines", { botId: bot.id, name: "Window routine", prompt: `check ${WORDS} weekly`, schedule: { type: "once", at: Date.now() + 86_400_000 } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const routine = created.body.routine as { id: string };
  let ran: Promise<{ status: number; body: unknown }> | undefined;
  const before = await forgetWhileParked(bot, () => { ran = api("POST", `/api/routines/${routine.id}/run`, {}); });
  expect((await ran!).status, JSON.stringify((await ran!).body)).toBe(201);
  // the run's own engine turn
  await expect.poll(() => promptsSince(before).includes("weekly"), { timeout: 30_000 }).toBe(true);
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("weekly")).join("\n");
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  expect(prompt).toContain("check [forgotten] weekly");
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
}, 120_000);

it("S plain owner send: a send parked in the spend check while the Forget ran never reaches the engine with the words", async () => {
  const bot = await fluxBot("Send window fixture");
  let sent: Promise<{ status: number }> | undefined;
  const before = await forgetWhileParked(bot, () => { sent = api("POST", `/api/bots/${bot.id}/messages`, { text: `note ${WORDS} for later`, threadId: bot.threadId }); });
  expect((await sent!).status).toBe(202);
  await expect.poll(() => turns().length, { timeout: 30_000 }).toBeGreaterThan(before);
  // this send's own engine turn (the one that answers its line)
  await expect.poll(() => turns().slice(before).some(turn => String(turn.prompt).includes("for later")), { timeout: 30_000 }).toBe(true);
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("for later")).join("\n");
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  // the send still runs, with what its row says now: the rewritten words
  expect(prompt).toContain("note [forgotten] for later");
  expect((await transcript(bot.threadId)).filter(message => message.role === "user").map(message => message.text)).toEqual(["note [forgotten] for later"]);
}, 120_000);

it("QR queued reply (Astra 7f3df20037 High): a queued line's quote, built before the spend wait, never reaches the engine with the words the Forget took", async () => {
  const bot = await fluxBot("Queued reply window fixture");
  // the hold's seen-file of an earlier test's turn would say this bot's first turn is held before it is
  rmSync(at("turn-held"), { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `remember ${WORDS} by the door hold-this-turn`, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(at("turn-held")), { timeout: 30_000 }).toBe(true);
  const quoted = (await transcript(bot.threadId)).find(message => message.text?.includes("by the door"))!;
  // the bot is working: the owner's reply to that line waits in line; its quote is rendered by the drain (index.ts drainQueuedSends start)
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what did I mean here", threadId: bot.threadId, replyToId: quoted.id })).status).toBe(202);
  const before = await forgetWhileParked(bot, () => { writeFileSync(at("turn-gate"), "1"); });
  // r5 (Astra 24be64dbe6 High 1): the reply whose quoted line the Forget rewrote is held for the owner, as a rewritten line is (M15)
  const heldReply = async () => (await chips(bot.threadId)).some(chip => chip.text === "what did I mean here" && chip.state === "refused");
  await expect.poll(async () => promptsSince(before).includes("what did I mean here") || await heldReply(), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  // every turn that carries the reply (the held first turn logs its own prompt only as it ends, after the park)
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("what did I mean here")).join("\n");
  console.info("FORGETWINDOW-QR", JSON.stringify({ chips: await chips(bot.threadId), quote: prompt.slice(Math.max(0, prompt.indexOf("quoted excerpt") - 50), prompt.indexOf("quoted excerpt") + 200) }));
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  // the quote rendered before the wait never goes: the reply is not sent, it stays visible under the composer
  expect(prompt).toBe("");
  expect((await chips(bot.threadId)).filter(chip => chip.text === "what did I mean here").map(chip => chip.state)).toEqual(["refused"]);
}, 120_000);

it("E item 3: a start a Forget crossed masks only that Forget's words; a word forgotten earlier, which the owner typed again, stays", async () => {
  const bot = await fluxBot("Edge window fixture");
  const EARLIER = "amber quilts";
  expect((await forgetWords([EARLIER], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
  const created = await api("POST", "/api/routines", { botId: bot.id, name: "Edge routine", prompt: `check ${EARLIER} and ${WORDS} monthly`, schedule: { type: "once", at: Date.now() + 86_400_000 } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  let ran: Promise<{ status: number; body: unknown }> | undefined;
  const before = await forgetWhileParked(bot, () => { ran = api("POST", `/api/routines/${created.body.routine.id}/run`, {}); });
  expect((await ran!).status, JSON.stringify((await ran!).body)).toBe(201);
  await expect.poll(() => promptsSince(before).includes("monthly"), { timeout: 30_000 }).toBe(true);
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("monthly")).join("\n");
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  expect(prompt, around(prompt, "monthly")).toContain(`check ${EARLIER} and [forgotten] monthly`);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
}, 120_000);

/** The owner's send, refused because a forget whose words are not kept crossed it: no engine turn, the line stays visible as the refused
 *  chip, nothing of the bot stays busy. */
async function expectRefusedNotBusy(bot: { id: string; threadId: string }, sent: Promise<{ status: number }>, before: number, line: string) {
  expect([202, 409]).toContain((await sent).status);
  // the start has ended one way or the other: nothing of the bot is busy, and the line is out of its waiting state
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  await expect.poll(async () => (await chips(bot.threadId)).every(chip => chip.state !== "sending" && chip.state !== "queued"), { timeout: 30_000 }).toBe(true);
  const prompt = promptsSince(before);
  console.info("FORGETWINDOW-P", JSON.stringify({ chips: await chips(bot.threadId), turns: turns().length - before }));
  expect(prompt, around(prompt, line)).not.toContain(line);
  // held visibly: the line stays under the composer as the refused chip
  expect((await chips(bot.threadId)).filter(chip => chip.text === line).map(chip => chip.state)).toEqual(["refused"]);
}

it("P1 a Forget still running when the spend wait ends: the start waits for it, and a Forget whose words are not kept refuses the line visibly, not busy", async () => {
  const bot = await fluxBot("Running window fixture");
  const before = turns().length, parked = held(), line = `keep ${WORDS} in the drawer`;
  writeFileSync(at("spend-hold"), "1");
  const sent = api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(parked);
  const finish = await heldPhraseForget(WORDS, { botId: bot.id, threadId: bot.threadId });
  // the spend wait ends while the Forget still runs
  rmSync(at("spend-hold"), { force: true });
  expect(existsSync(at("phrase-result.json"))).toBe(false);
  expect((await finish()).status).toBe(200);
  await expectRefusedNotBusy(bot, sent, before, line);
}, 120_000);

it("P2 a start begun while a Forget runs (Astra 01859587ef High): that Forget crossed it too", async () => {
  const bot = await fluxBot("Begun window fixture");
  const before = turns().length, line = `file ${WORDS} under travel`;
  const finish = await heldPhraseForget(WORDS, { botId: bot.id, threadId: bot.threadId });
  const sent = api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
  // the start waits for the running Forget (forget-one.ts forgetGateWait)
  await expect.poll(async () => (await chips(bot.threadId)).some(chip => chip.text.includes("under travel")), { timeout: 30_000 }).toBe(true);
  expect(existsSync(at("phrase-result.json"))).toBe(false);
  expect((await finish()).status).toBe(200);
  await expectRefusedNotBusy(bot, sent, before, line);
}, 120_000);

/** The newest dumped turn whose prompt carries `text`, once its MCP servers are written (as fullaccess-handoff-phone-1026-api.test.ts). */
async function dumpOf(text: string): Promise<any> {
  let dump: any;
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").filter(l => l.includes(text)).at(-1);
      dump = line ? withTurnSecrets(JSON.parse(line)) : undefined;
      return Boolean(dump?.mcpConfig?.mcpServers?.agents);
    } catch { return false; }
  }, { timeout: 30_000 }).toBe(true);
  return dump;
}

it("H hand-off (item 2c): a bot's hand-off parked in the spend check while the Forget ran on the sending bot's chat never reaches the engine with the words", async () => {
  const lead = await fluxBot("Hand-off lead fixture"), mate = await fluxBot("Hand-off mate fixture");
  // the owner says the words to the lead; its turn is held (fake engine __fixture_hold_authority__) while it hands them on
  const said = `__fixture_hold_authority__ tell the team about ${WORDS}`;
  expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: said, threadId: lead.threadId })).status).toBe(202);
  const source = await dumpOf(said);
  const token = source.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string;
  expect(token, "setup: the lead's turn has a comms token").toMatch(/^[a-f0-9]{48}$/);
  const handed = `pass ${WORDS} along to the team`;
  // the real hand-off route the lead's tools call (handoff-dispatch.ts: the mate's start names the lead's chat as its source)
  const before = await forgetWhileParked(lead, async () => {
    const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: mate.id, message: handed, depth: 0 }),
    });
    expect(queued.status, `setup: delegate answered ${queued.status} ${await queued.clone().text()}`).toBe(200);
    // the lead's turn ends; the mate's start is what waits in the spend check
    writeFileSync(join(fixture.fixtureFinishGateDir, String(source.pid)), "finish");
  });
  // the mate's own engine turn (the one that carries the hand-off)
  await expect.poll(() => promptsSince(before).includes("along to the team"), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(mate.id), { timeout: 30_000 }).toBe(false);
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("along to the team")).join("\n");
  console.info("FORGETWINDOW-H", JSON.stringify({ turns: turns().length - before, prompt: around(prompt, "along to the team") }));
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  // the hand-off still runs, with the sending bot's forgotten words masked
  expect(prompt).toContain("pass [forgotten] along to the team");
}, 120_000);

it("RM room start (item 4, startGroupTurn): no Forget crosses a room start parked in the spend check: its Stop ends the start (stopped row), the Forget forgets nothing, and asked again it goes through", async () => {
  const bot = await fluxBot("Room member window fixture");
  const made = await api("POST", "/api/groups", { name: "Window room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const room = made.body.group as { id: string; threadId: string };
  const before = turns().length, parked = held(), line = `room note ${WORDS} for friday`;
  writeFileSync(at("spend-hold"), "1");
  const sent = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: line });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  // the member's start waits in the room's spend check (index.ts runGroupMemberTurn spendGate.admitStart) under its live claim
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(parked);
  const forgot = await forgetWords([WORDS], "owner");
  console.info("FORGETWINDOW-RM", JSON.stringify(forgot));
  // the Forget stops the claimed room start first and is then refused (it forgets nothing): no Forget ever ends while a room start
  // waits, so the window the direct starts have does not exist here (SITES.md: room NOT-APPLICABLE)
  expect(forgot.status, JSON.stringify(forgot)).toBe(409);
  expect(forgot.message).toContain("MEMORY_FORGET_TURN_RUNNING");
  expect((await transcript(room.threadId)).some(message => message.text?.includes(WORDS))).toBe(true);
  rmSync(at("spend-hold"), { force: true });
  // the Forget's Stop first ended the parked room start (the room shows the stopped row, nothing reached the engine, nothing is busy)
  await expect.poll(async () => (await transcript(room.threadId)).some(message => message.role === "bot"), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const rows = await transcript(room.threadId) as Array<{ role: string; kind?: string; tool?: { name?: string; ok?: boolean } }>;
  console.info("FORGETWINDOW-RM-AFTER", JSON.stringify({ turns: turns().length - before, rows }));
  expect(rows.filter(row => row.role === "bot").map(row => [row.kind, row.tool?.ok, String(row.tool?.name ?? "").startsWith("stopped:")])).toEqual([["activity", false, true]]);
  expect(promptsSince(before), around(promptsSince(before), WORDS)).not.toContain(WORDS);
  // with the start ended, the owner's Forget asked again goes through
  expect((await forgetWords([WORDS], "owner")).status).toBe(200);
  expect((await transcript(room.threadId)).some(message => message.text?.includes(WORDS))).toBe(false);
}, 120_000);
