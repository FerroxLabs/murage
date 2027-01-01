// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-forgetwindow (MAIN r2): a start parked in the spend check (index.ts startTurnAdmitting, spendGate.admitStart) while a word Forget
// begins AND ends. Owners: this witness and the startTurn re-read = q1026-forgetwindow; the live Forget stages = cl-liveforget4; the spend
// gate = unchanged. On a started verification server with a Flux bot (its start awaits the account read in spendGate.admitStart), the fixture's
// account read (/v1/key/limits) is held while the file spend-hold exists, so the start is parked exactly there. The real forgetOne
// (memory/forget-one.ts, the call memory/routes.ts makes for POST /api/internal/memory/forget {words}) runs to its end inside the hold, the
// hold is released, and the fake engine's own prompt log (FAKE_CLAUDE_DUMP_LOG) says what the engine received.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { writeWhole } from "./testing/whole-file.ts";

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
    // r10 pause seams (they only wait, they change no step): a drain start waits before its Forget gate check while drain-pause exists, then
    // writes the gate state it saw (index.ts drain start); a word Forget waits after its delete, its gate still shut, while word-gate exists
    const { registerHooks } = await import('node:module');
    const pause = (name, after) => '{ const fs = process.getBuiltinModule("node:fs"), p = process.env.MURAGE_DATA_DIR + "/' + name + '"; if (fs.existsSync(p)) { fs.writeFileSync(p + "-seen", "1"); while (fs.existsSync(p)) await new Promise(r => setTimeout(r, 10)); ' + after + ' } } ';
    const seams = {
      '/server/index.ts': [['if (forgetGateState(botId) !== "open") await forgetGateWait(botId);', pause('drain-pause', 'fs.writeFileSync(p + "-gate", forgetGateState(botId));')],
        // and a start waits before startTurn's own Forget gate check (after it read the words it carries) while start-pause exists
        ['if (forgetGateState(bot.id) !== "open") await forgetGateWait(bot.id, rebuildOf !== undefined);', pause('start-pause', '')]],
      '/server/memory/forget-one.ts': [['    let scrubbed = false;', pause('word-gate', '')]],
    };
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context), seam = Object.entries(seams).find(([end]) => url.endsWith(end));
      if (!seam) return loaded;
      let source = String(loaded.source);
      for (const [cut, add] of seam[1]) {
        if (source.split(cut).length !== 2) throw new Error('forgetwindow seam not found once in ' + seam[0]);
        source = source.replace(cut, add + cut);
      }
      return { ...loaded, source };
    } });
    // the live word Forget needs the memory core (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE)
    process.env.MURAGE_MEMCORE = '1';
    process.env.FAKE_CLAUDE_HOLD_GATE = at('turn-gate'); process.env.FAKE_CLAUDE_HOLD_SEEN = at('turn-held');
    const file = at('config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: 'sk-flux-forgetwindow-fixture-0000000000' }; cfg.spend = { monthlyLimitUsd: 100 };
    // H201 (round 9): a fake source engine that meets its limit once (fake-ask-driver.ts, the 'limit' file), so a limit failover runs the
    // stopped line again on a Flux backup, from the line (send-store.ts isFromLine), and that start parks in the spend check
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("drivers/builtIn.ts", serverDir).href)});
    const { makeAskDriver } = await import(${JSON.stringify(new URL("testing/fake-ask-driver.ts", serverDir).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    // r10: the ask fixture mounts phoneJobs as a real engine does (phone-authority-api.test.ts), so a turn that minted says so in its dump
    const { PHONE_JOBS_ENGINES } = await import(${JSON.stringify(new URL("phone-jobs-engines.ts", serverDir).href)});
    PHONE_JOBS_ENGINES.fakeAsk = { mounts: true, where: 'test fixture' };
    fs.mkdirSync(at('ask'), { recursive: true });
    cfg.instances['fw-src'] = { driver: 'fakeAsk', displayName: 'Limited source', environment: { FAKE_ASK_DIR: at('ask') } };
    // r10: the same source with the agents mount (FAKE_ASK_TOOLS), so a minted turn gets phoneJobs
    // r10: an engine that stops the owner's line needing sign-in while signed-out exists; signing in runs the line again (resumeStoppedSend)
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("testing/fake-late-terminal-driver.ts", serverDir).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    cfg.instances['fw-signin'] = { driver: 'fakeLateTerminal', displayName: 'Sign-in fixture', environment: { FAKE_LATE_SIGNED_OUT: at('signed-out'), FAKE_LATE_DUMP: at('late-dump.jsonl') } };
    cfg.instances['fw-phone'] = { driver: 'fakeAsk', displayName: 'Limited phone source', environment: { FAKE_ASK_DIR: at('ask'), FAKE_ASK_TOOLS: '1' } };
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
      fs.writeFileSync(result + '.part', JSON.stringify(reply)); fs.renameSync(result + '.part', result);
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
      const answer = value => { fs.writeFileSync(phraseResult + '.part', JSON.stringify(value)); fs.renameSync(phraseResult + '.part', phraseResult); };
      done.then(() => answer({ status: 200 }), error => answer({ status: error.status ?? 500, message: String(error.message) }));
    }, 20).unref();
  ` });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  expect((await api("PUT", "/api/config", { profile: { name: "Window fixture", email: "fixture@example.invalid" } })).status).toBe(200);
}, 90_000);
afterEach(() => { for (const name of ["spend-hold", "turn-gate", "phrase-gate", "drain-pause", "word-gate", "start-pause", "signed-out"]) rmSync(at(name), { force: true }); });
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
  writeWhole(at("forget-request.json"), JSON.stringify({ words, reach }));
  await expect.poll(() => existsSync(at("forget-result.json")), { timeout: 60_000 }).toBe(true);
  return JSON.parse(readFileSync(at("forget-result.json"), "utf8")) as { status: number; messages?: number; message?: string };
}
/** Begin a phrase forget held RUNNING (its door waits while phrase-gate exists); resolves once the gate is shut. */
async function heldPhraseForget(phrase: string, reach: unknown) {
  for (const name of ["phrase-result.json", "phrase-running"]) rmSync(at(name), { force: true });
  writeFileSync(at("phrase-gate"), "1");
  writeWhole(at("phrase-request.json"), JSON.stringify({ phrase, reach }));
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
const chips = async (threadId: string) => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []) as Array<{ queueId: string; state: string; text: string; notice?: string; noticeDetail?: string }>;
const promptsSince = (before: number) => turns().slice(before).map(turn => String(turn.prompt)).join("\n");
/** Where the words sit in a prompt, for the failure message. */
const around = (prompt: string, words: string) => prompt.includes(words) ? prompt.slice(Math.max(0, prompt.indexOf(words) - 300), prompt.indexOf(words) + 200) : prompt.slice(-400);
/** Park the next Flux start in the spend check, run `start`, Forget the words to the end inside the hold, release. Returns the engine turn
 *  count before the start (every engine turn after it is this start's: the tests run one at a time, one bot each). */
async function forgetWhileParked(bot: { id: string; threadId: string }, start: () => Promise<unknown> | void, words = WORDS) {
  const before = turns().length, parked = held();
  writeFileSync(at("spend-hold"), "1");
  await start();
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(parked);
  // nothing of the bot is running (an earlier turn has fully ended): the Forget has no turn to stop, the parked start is all there is
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const lines = JSON.stringify(await transcript(bot.threadId));
  const forgot = await forgetWords([words], { botId: bot.id, threadId: bot.threadId });
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  // the Forget ran to its end while the start was parked. FLIPPED (cl-fencebuild4; DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1, Sean's locked
  // sentence "Your chats are not changed"): the owner's stored rows are byte-identical (a line stored before the park keeps its words, a
  // start that had stored none still has none); each case below asserts the engine never receives the words
  expect(JSON.stringify(await transcript(bot.threadId))).toBe(lines);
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
  // CORRECTED (MAIN-RULING 19:55Z, joint fence table row 11; was: the run starts with "check [forgotten] weekly"): a run whose words a
  // crossing Forget took never starts, masked or not
  expect([201, 409], JSON.stringify((await ran!).body)).toContain((await ran!).status);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const prompt = promptsSince(before);
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  expect(prompt, around(prompt, "weekly")).not.toContain("weekly");
}, 120_000);

it("S plain owner send: a send parked in the spend check while the Forget ran never reaches the engine with the words", async () => {
  const bot = await fluxBot("Send window fixture");
  let sent: Promise<{ status: number }> | undefined;
  const before = await forgetWhileParked(bot, () => { sent = api("POST", `/api/bots/${bot.id}/messages`, { text: `note ${WORDS} for later`, threadId: bot.threadId }); });
  expect([202, 409]).toContain((await sent!).status);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  await expect.poll(async () => (await chips(bot.threadId)).every(chip => chip.state !== "sending" && chip.state !== "queued"), { timeout: 30_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const prompt = promptsSince(before);
  console.info("FORGETWINDOW-S", JSON.stringify({ chips: await chips(bot.threadId), turns: turns().length - before }));
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  // CORRECTED (MAIN-RULING 19:55Z, joint fence table row 11; was: "the send still runs, with the rewritten words"): the send a Forget
  // changed while it was parked never runs, in its old or rewritten words; it is the held chip (forgotten, Dismiss only), no line is written
  expect(prompt, around(prompt, "for later")).not.toContain("for later");
  expect((await transcript(bot.threadId)).filter(message => message.role === "user").map(message => message.text)).toEqual([]);
  expect((await chips(bot.threadId)).filter(chip => chip.text.includes("for later")).map(chip => [chip.state, chip.noticeDetail, chip.text.includes(WORDS)])).toEqual([["refused", "forgotten", false]]);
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
  // CORRECTED (MAIN-RULING 19:55Z, row 11; was: it runs as "check <earlier> and [forgotten] monthly"): the crossing Forget's words are in it,
  // so it never starts
  expect([201, 409], JSON.stringify((await ran!).body)).toContain((await ran!).status);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const prompt = promptsSince(before);
  expect(prompt, around(prompt, WORDS)).not.toContain(WORDS);
  expect(prompt, around(prompt, "monthly")).not.toContain("monthly");
  // control (Astra: "preserve a new owner retyping previously forgotten words"): a run a Forget crossed whose words it did not take, with
  // a word forgotten EARLIER typed again, starts with its words as they are
  const kept = await api("POST", "/api/routines", { botId: bot.id, name: "Edge routine two", prompt: `check ${EARLIER} fortnightly`, schedule: { type: "once", at: Date.now() + 86_400_000 } });
  expect(kept.status, JSON.stringify(kept.body)).toBe(201);
  let keptRan: Promise<{ status: number; body: unknown }> | undefined;
  const keptBefore = await forgetWhileParked(bot, () => { keptRan = api("POST", `/api/routines/${kept.body.routine.id}/run`, {}); }, "cobalt ferrules");
  expect((await keptRan!).status, JSON.stringify((await keptRan!).body)).toBe(201);
  await expect.poll(() => promptsSince(keptBefore).includes("fortnightly"), { timeout: 30_000 }).toBe(true);
  expect(promptsSince(keptBefore), around(promptsSince(keptBefore), "fortnightly")).toContain(`check ${EARLIER} fortnightly`);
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

it("P3 a start a phrase Forget crossed whose words do not hold the phrase is sent as typed (MAIN-RULING :34379, memcore-door C3-WORKER)", async () => {
  const bot = await fluxBot("Unrelated window fixture");
  const before = turns().length, line = "pack the coast maps tonight";
  const finish = await heldPhraseForget(WORDS, { botId: bot.id, threadId: bot.threadId });
  const sent = api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
  await expect.poll(async () => (await chips(bot.threadId)).some(chip => chip.text === line), { timeout: 30_000 }).toBe(true);
  expect(existsSync(at("phrase-result.json"))).toBe(false);
  expect((await finish()).status).toBe(200);
  expect((await sent).status).toBe(202);
  await expect.poll(() => promptsSince(before).includes(line), { timeout: 30_000 }).toBe(true);
  expect((await chips(bot.threadId)).filter(chip => chip.text === line).map(chip => chip.state)).not.toContain("refused");
}, 120_000);

// P3's other side: a start holding the phrase where only one side of the phrase forget finds it is still refused. In another case, the chat
// side's folded whole-word row finds it (forgotten-phrases.ts noteForgottenPhrases); inside a longer word, only the door's instr does.
for (const [arm, line] of [["folded", "keep SAFFRON Lanterns close"], ["folded pasted", "keep\\nSAFFRON Lanterns close"], ["door", "ask the saffron lanternsmith"]] as const) {
  it(`P4 ${arm}: a start holding the phrase a crossing phrase Forget forgot is refused, never sent`, async () => {
    const bot = await fluxBot(`Holding window fixture ${arm}`);
    const before = turns().length;
    const finish = await heldPhraseForget(WORDS, { botId: bot.id, threadId: bot.threadId });
    const sent = api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
    await expect.poll(async () => (await chips(bot.threadId)).some(chip => chip.text === line), { timeout: 30_000 }).toBe(true);
    expect((await finish()).status).toBe(200);
    await expectRefusedNotBusy(bot, sent, before, line);
  }, 120_000);
}

// MAIN-RULING :36399 (6) (ASTRA BLOCK :36136): the REAL Settings phrase Forget (POST /api/memory/action notes-forget {phrase} ->
// memory/settings.ts forgetPhraseStopped -> memcore/door.ts and its chat sweep: message-db.ts forgetSpansInMessages, send-store.ts
// forgetInOwnerSends) runs to its end while the owner's send is parked in the spend check.
// SP-A a send the Forget did not touch answers; SP-B a send whose stored words it rewrote is held as the refused chip, nothing reaches the engine.
async function settingsPhraseForgetWhileParked(bot: { id: string; threadId: string }, line: string) {
  const before = turns().length, parked = held();
  writeFileSync(at("spend-hold"), "1");
  const sent = api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
  await expect.poll(held, { timeout: 30_000 }).toBeGreaterThan(parked);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: WORDS, idempotencyKey: `${Date.now()}-forgetwindow-settings-${line.length}` });
  expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
  rmSync(at("spend-hold"), { force: true });
  const status = (await sent).status;
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  return { before, status };
}

it("SP-A a send the real Settings phrase Forget crossed but did not touch answers and reaches the engine as typed", async () => {
  const bot = await fluxBot("Settings untouched fixture");
  const line = "pack the coast maps tonight";
  const { before, status } = await settingsPhraseForgetWhileParked(bot, line);
  expect(status).toBe(202);
  await expect.poll(() => promptsSince(before).includes(line), { timeout: 30_000 }).toBe(true);
  expect((await chips(bot.threadId)).filter(chip => chip.text === line).map(chip => chip.state)).not.toContain("refused");
}, 120_000);

it("SP-B a send whose stored words the real Settings phrase Forget rewrote is held as the refused chip and never reaches the engine", async () => {
  const bot = await fluxBot("Settings rewritten fixture");
  const { before, status } = await settingsPhraseForgetWhileParked(bot, `do not delete ${WORDS} from the shelf`);
  await expect.poll(async () => (await chips(bot.threadId)).every(chip => chip.state !== "sending" && chip.state !== "queued"), { timeout: 30_000 }).toBe(true);
  const prompt = promptsSince(before);
  console.info("FORGETWINDOW-SP-B", JSON.stringify({ status, chips: await chips(bot.threadId), turns: turns().length - before }));
  // nothing of the send reaches the engine: neither the words nor the rewritten instruction ("do not delete [forgotten] ...")
  expect(prompt, around(prompt, "from the shelf")).not.toContain("from the shelf");
  expect([202, 409]).toContain(status);
  // held visibly: the refused chip (the Forget's, Dismiss or Send again), which no longer carries the words
  expect((await chips(bot.threadId)).map(chip => [chip.state, chip.noticeDetail, chip.text.includes("from the shelf"), chip.text.includes(WORDS)])).toEqual([["refused", "forgotten", true, false]]);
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

it("H hand-off (item 2c): a bot's hand-off parked in the spend check while the Forget ran on the sending bot's chat never starts: it ends with a word-free cancelled receipt", async () => {
  const lead = await fluxBot("Hand-off lead fixture"), mate = await fluxBot("Hand-off mate fixture");
  // the owner says the words to the lead; its turn is held (fake engine __fixture_hold_authority__) while it hands them on
  const said = `__fixture_hold_authority__ tell the team about ${WORDS}`;
  expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: said, threadId: lead.threadId })).status).toBe(202);
  const source = await dumpOf(said);
  const token = source.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string;
  expect(token, "setup: the lead's turn has a comms token").toMatch(/^[a-f0-9]{48}$/);
  const handed = `pass ${WORDS} along to the team`;
  const receipts = () => existsSync(at("delegation-receipts.json"))
    ? (JSON.parse(readFileSync(at("delegation-receipts.json"), "utf8")) as Array<Record<string, unknown>>).filter(receipt => receipt.sourceThreadId === lead.threadId) : [];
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
  // the start the spend check released ends (a turn, or the hand-off's receipt)
  await expect.poll(() => receipts().length > 0 || promptsSince(before).includes("along to the team"), { timeout: 30_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 3_000));
  await expect.poll(() => busy(mate.id), { timeout: 30_000 }).toBe(false);
  const prompt = turns().slice(before).map(turn => String(turn.prompt)).filter(text => text.includes("along to the team")).join("\n");
  console.info("FORGETWINDOW-H", JSON.stringify({ turns: turns().length - before, prompt: around(prompt, "along to the team"), receipts: receipts() }));
  // FLIPPED (Astra fencebuild7 item 1, the ARB-FENCE6 ruling: cancelled after the wait): the sending bot's Forget committed while the start waited, so the
  // hand-off never starts (it used to run with the words masked) and ends with its cancelled receipt, which holds no word
  expect({ started: prompt.length > 0, receipts: receipts().map(receipt => receipt.status), receiptWords: JSON.stringify(receipts()).includes(WORDS) })
    .toEqual({ started: false, receipts: ["cancelled"], receiptWords: false });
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
  const roomLine = await ownerRow(room.threadId, line);
  const again = await forgetWords([WORDS], "owner");
  expect(again.status, JSON.stringify(again)).toBe(200);
  // FLIPPED (cl-fencebuild4, ADDENDUM 2 item 1): the room's owner line is byte-identical, and no engine turn ran with the words
  expect(await ownerRow(room.threadId, line)).toBe(roomLine);
  expect(promptsSince(before), around(promptsSince(before), WORDS)).not.toContain(WORDS);
}, 120_000);

it.each([
  { name: "noSteer", sendId: "fixture-second-send", noSteer: true },
  { name: "ordinary", sendId: "fixture-plain-send", noSteer: false },
])("A second $name send accepted during admission stays held after Forget", async ({ sendId, noSteer }) => {
  const bot = await fluxBot("Second send fixture");
  const before = turns().length, parked = held(), route = `/api/bots/${bot.id}/messages`;
  const said = `Keep ${WORDS} by the window`;
  writeFileSync(at("spend-hold"), "1");
  const first = api("POST", route, { text: "Open the door", threadId: bot.threadId });
  await expect.poll(held, { timeout: 15_000 }).toBeGreaterThan(parked);
  const second = api("POST", route, { text: said, sendId, noSteer, threadId: bot.threadId });
  await expect.poll(() => chips(bot.threadId), { timeout: 15_000 }).toContainEqual(expect.objectContaining({ state: "sending", text: said }));
  expect((await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
  const rewritten = "Keep [forgotten] by the window";
  expect(await chips(bot.threadId)).toContainEqual(expect.objectContaining({ state: "refused", text: rewritten }));
  rmSync(at("spend-hold"), { force: true });
  expect((await first).status).toBe(202);
  const result = await second;
  expect({ status: result.status, held: result.body?.held, chips: (await chips(bot.threadId)).filter(chip => chip.text.includes("by the window")).map(chip => [chip.state, chip.text]) })
    .toEqual({ status: 202, held: true, chips: [["refused", rewritten]] });
  await expect.poll(() => promptsSince(before), { timeout: 15_000 }).toContain("Open the door");
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  expect(promptsSince(before)).not.toContain("by the window");
}, 120_000);

it("N a delayed question answer stays held after Forget while a clean answer still runs", async () => {
  const bot = await fluxBot("Delayed question fixture");
  const route = `/api/bots/${bot.id}/messages`;
  const asking = "__fixture_hold_authority__ ask for two delivery details";
  expect((await api("POST", route, { text: asking, threadId: bot.threadId })).status).toBe(202);
  const source = await dumpOf(asking);
  const token = source.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN as string;
  const open = async (question: string) => {
    const response = await fetch(fixture.info.url + "/api/internal/ask-user", { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ questions: [{ question, options: [{ label: "None" }], allowOther: true }] }),
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const { messageId } = await response.json() as { messageId: string };
    const card = (await transcript(bot.threadId) as Array<{ id: string; card?: { requestHandle: string } }>)
      .find(message => message.id === messageId)?.card;
    expect(card?.requestHandle).toBe(`q.${messageId}`);
    return { sendId: `ask-${messageId}`, card: card! };
  };
  const affected = await open("What is the delivery phrase?");
  const clean = await open("What colour is the envelope?");
  writeFileSync(join(fixture.fixtureFinishGateDir, String(source.pid)), "finish");
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  const before = turns().length, parked = held();
  rmSync(at("turn-held"), { force: true });
  writeFileSync(at("spend-hold"), "1");
  // two cards are open: words from the message box would be refused (ruling r1792), a call's line names itself as chat
  const first = api("POST", route, { text: "Check deliveries hold-this-turn", threadId: bot.threadId, questionHandle: "chat" });
  await expect.poll(held, { timeout: 15_000 }).toBeGreaterThan(parked);
  const press = ({ card }: typeof affected, other: string) =>
    api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "answer",
      answers: [{ questionHandle: "q.0", optionHandles: [], other }],
    });
  const cleanText = "Use the blue envelope";
  const pending = press(affected, `Deliver ${WORDS} today`);
  const sibling = press(clean, cleanText);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try {
    const read = db.prepare("SELECT status,text,prompt FROM owner_sends WHERE thread_id=? AND send_id=?");
    const row = (sendId: string) => read.get(bot.threadId, sendId);
    await expect.poll(() => [row(affected.sendId)?.status, row(clean.sendId)?.status], { timeout: 15_000 }).toEqual(["sending", "sending"]);
    expect((await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
    rmSync(at("spend-hold"), { force: true });
    expect((await first).status).toBe(202);
    const answer = await pending;
    expect((await sibling).status).toBe(200);
    await expect.poll(() => existsSync(at("turn-held")), { timeout: 15_000 }).toBe(true);
    expect(row(affected.sendId)).toEqual({ status: "refused", text: "Deliver [forgotten] today", prompt: null });
    expect(answer).toMatchObject({ status: 409, body: { code: "answer_held", text: "Deliver [forgotten] today" } });
  } finally {
    db.close();
    writeFileSync(at("turn-gate"), "1");
  }
  await expect.poll(() => promptsSince(before), { timeout: 15_000 }).toContain(cleanText);
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  expect(promptsSince(before)).not.toContain("Deliver [forgotten] today");
  expect(promptsSince(before)).not.toContain(WORDS);
}, 120_000);

it("B an ordinary ask-prefixed send is rewritten and held by Forget", async () => {
  const bot = await fluxBot("Ordinary ID fixture");
  const parked = held(), route = `/api/bots/${bot.id}/messages`;
  const said = `File ${WORDS} under supplies`, sendId = "ask-123456789012";
  writeFileSync(at("spend-hold"), "1");
  const first = api("POST", route, { text: "Open the cabinet", threadId: bot.threadId });
  await expect.poll(held, { timeout: 15_000 }).toBeGreaterThan(parked);
  const second = api("POST", route, { text: said, sendId, noSteer: true, threadId: bot.threadId });
  await expect.poll(() => chips(bot.threadId), { timeout: 15_000 }).toContainEqual(expect.objectContaining({ state: "sending", text: said }));
  expect((await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
  const after = await chips(bot.threadId);
  rmSync(at("spend-hold"), { force: true });
  expect((await first).status).toBe(202);
  await second;
  expect(after).toContainEqual(expect.objectContaining({ state: "refused", text: "File [forgotten] under supplies" }));
  expect((await api("POST", route, { text: said, sendId, noSteer: true, threadId: bot.threadId })).status).toBe(409);
}, 120_000);

it("C a second queued send cannot put a forgotten quote back on disk", async () => {
  const bot = await fluxBot("Queued quote fixture");
  const route = `/api/bots/${bot.id}/messages`, said = `Remember ${WORDS} by the path`;
  const seeded = await api("POST", route, { text: said, threadId: bot.threadId });
  expect(seeded.status).toBe(202);
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  const quote = (await transcript(bot.threadId)).find(message => message.text === said);
  expect(quote?.id).toBeTruthy();
  const before = turns().length, parked = held();
  writeFileSync(at("spend-hold"), "1");
  rmSync(at("turn-held"), { force: true });
  const first = api("POST", route, { text: "Check the path hold-this-turn", threadId: bot.threadId });
  await expect.poll(held, { timeout: 15_000 }).toBeGreaterThan(parked);
  const reply = "Leave the pebble here";
  const second = api("POST", route, { text: reply, sendId: "fixture-queued-quote", noSteer: true, replyToId: quote?.id, threadId: bot.threadId });
  await expect.poll(() => chips(bot.threadId), { timeout: 15_000 }).toContainEqual(expect.objectContaining({ state: "sending", text: reply }));
  expect((await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
  // FLIPPED (cl-fencebuild4, ADDENDUM 2 item 1): the quoted owner row is byte-identical; the queued reply's prompt (checked below) is what
  // must not carry the quote's words back to disk or to the engine
  expect(JSON.stringify((await transcript(bot.threadId)).find(message => message.id === quote?.id))).toBe(JSON.stringify(quote));
  rmSync(at("spend-hold"), { force: true });
  expect((await first).status).toBe(202);
  expect((await second).status).toBe(202);
  await expect.poll(() => existsSync(at("turn-held")), { timeout: 15_000 }).toBe(true);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try {
    const queued = db.prepare("SELECT status,prompt,text FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, "fixture-queued-quote") as { status: string; prompt: string | null; text: string } | undefined;
    // FLIPPED (cl-fencebuild5, ADDENDUM 2 item 1): the quoted line is kept for the owner, so a reply that waited across the Forget is held as
    // the drain holds a queued reply (refused chip with its own words, no prompt): no rendered quote reaches disk or the engine
    expect({ status: queued?.status, prompt: queued?.prompt, text: queued?.text, staleQuote: `${queued?.text}${queued?.prompt}`.includes(WORDS) })
      .toEqual({ status: "refused", prompt: null, text: reply, staleQuote: false });
  } finally {
    db.close();
    writeFileSync(at("turn-gate"), "1");
  }
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  // the first send ran; the held reply never reached the engine, and no engine input carried the forgotten words
  expect(promptsSince(before)).toContain("Check the path");
  expect(promptsSince(before)).not.toContain(reply);
  expect(promptsSince(before)).not.toContain(WORDS);
}, 120_000);

it("D dismissing a rewritten send while admission waits keeps it dismissed", async () => {
  const bot = await fluxBot("Dismissed send fixture");
  const before = turns().length, parked = held(), route = `/api/bots/${bot.id}/messages`;
  const said = `Leave ${WORDS} by the stair`, sendId = "fixture-dismissed-send";
  writeFileSync(at("spend-hold"), "1");
  const first = api("POST", route, { text: "Check the stairs", threadId: bot.threadId });
  await expect.poll(held, { timeout: 15_000 }).toBeGreaterThan(parked);
  const second = api("POST", route, { text: said, sendId, noSteer: true, threadId: bot.threadId });
  await expect.poll(() => chips(bot.threadId), { timeout: 15_000 }).toContainEqual(expect.objectContaining({ state: "sending", text: said }));
  expect((await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId })).status).toBe(200);
  const heldChip = (await chips(bot.threadId)).find(chip => chip.text === "Leave [forgotten] by the stair");
  expect(heldChip).toEqual(expect.objectContaining({ state: "refused", queueId: expect.any(String) }));
  const { queueId } = heldChip!;
  expect((await api("DELETE", `/api/bots/${bot.id}/queue/${queueId}`, {})).status).toBe(200);
  rmSync(at("spend-hold"), { force: true });
  expect((await first).status).toBe(202);
  const result = await second;
  expect({ status: result.status, cancelled: result.body?.cancelled, chips: (await chips(bot.threadId)).filter(chip => chip.queueId === queueId) })
    .toEqual({ status: 202, cancelled: true, chips: [] });
  await expect.poll(() => promptsSince(before), { timeout: 15_000 }).toContain("Check the stairs");
  await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  expect(promptsSince(before)).not.toContain("by the stair");
}, 120_000);

// The original row can already display this same chip while the parked retry is still starting.
async function expectRetryRefusal(threadId: string, sendId: string, rewritten: string) {
  await expect.poll(async () => ({
    retry: (await sendRows(threadId)).filter(row => row.send_id !== sendId).map(row => row.status),
    chips: (await chips(threadId)).map(chip => [chip.state, chip.text]),
  }), { timeout: 30_000 }).toEqual({ retry: ["refused"], chips: expect.arrayContaining([["refused", rewritten]]) });
}

it("F a from-line retry (H201 limit failover) whose line a Forget rewrote while its start was parked is held, never sent", async () => {
  const made = await api("POST", "/api/bots", { name: "From-line fixture", modelSelection: { instanceId: "fw-src", model: "ask-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "verification", model: "flux-fast" }, routines: false })).status).toBe(200);
  writeFileSync(at("ask/limit"), "");
  const said = `Pack ${WORDS} by the door`, sendId = "fixture-from-line-send";
  // the source turn meets its limit; the failover's retry of the stopped line (its own row) parks in the backup's spend check
  let first: SendRowView | undefined; const before = await forgetWhileParked(bot, async () => { expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: said, sendId, threadId: bot.threadId })).status).toBe(202); await expect.poll(async () => (await sendRows(bot.threadId)).filter(row => row.send_id !== sendId).map(row => row.status), { timeout: 30_000 }).toEqual(["started"]); first = (await sendRows(bot.threadId)).find(row => row.send_id === sendId); });
  const rewritten = "Pack [forgotten] by the door";
  await expectRetryRefusal(bot.threadId, sendId, rewritten);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try {
    // the retry's own row (a send id of its own; the hold clears the line it named) is the one held, not left started
    const rows = db.prepare("SELECT send_id,status FROM owner_sends WHERE thread_id=?").all(bot.threadId) as Array<{ send_id: string; status: string }>;
    expect(rows.filter(row => row.send_id !== sendId).map(row => row.status), JSON.stringify(rows)).toEqual(["refused"]);
  } finally { db.close(); }
  expect(promptsSince(before)).not.toContain("by the door");
  // the first, stopped row keeps its status and owner (the Forget may change its fingerprint and time), and no row keeps the old words
  const after = await sendRows(bot.threadId);
  expect(after.filter(row => row.send_id === sendId).map(row => [row.status, row.owner_id])).toEqual([[heldFirst(first), first?.owner_id]]);
  expect(after.filter(row => `${row.text ?? ""}${row.prompt ?? ""}`.includes(WORDS))).toEqual([]);
}, 120_000);

it("G a phone-carried limit failover (direct start of its line) whose line a Forget rewrote while its start was parked is held, never sent", async () => {
  // :32892: the source turn mints the phone authority, so its failover carries it and starts the stopped line directly (admitDirectSend
  // carriedLine -> sendStore.startFromLine -> startTurn), not through the drain; that start parks in the Flux backup's spend check
  expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
  try {
    // one registered phone (the contract's registration fixture), through the real route with the door envelope phone-authority-api.test.ts uses
    const registration = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
    const door = await fetch(fixture.info.url + "/api/phones/self", { method: "PUT", body: JSON.stringify(registration), headers: { "content-type": "application/json",
      "x-test-bare-loopback": "1", "x-murage-door-token": "c".repeat(64), "x-murage-phone-device": "22222222-2222-4222-8222-222222222222", "x-murage-phone-scope": "jobs" } });
    expect(door.status).toBe(200);
    const made = await api("POST", "/api/bots", { name: "Phone carry fixture", modelSelection: { instanceId: "fw-phone", model: "ask-1" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, phoneApps: { calendar: "read" } });
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "verification", model: "flux-fast" }, routines: false })).status).toBe(200);
    writeFileSync(at("ask/limit"), "");
    const said = `Wrap ${WORDS} by the gate`, sendId = "fixture-phone-carry-send";
    // the failover's own answer (resendFailover logs a resend that threw): the held start is the chip, never "could not start"
    const couldNotStart = () => readFileSync(fixture.info.logPath, "utf8").split("limit failover: the resend could not start").length - 1;
    const thrownBefore = couldNotStart();
    let first: SendRowView | undefined; const before = await forgetWhileParked(bot, async () => {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: said, sendId, threadId: bot.threadId })).status).toBe(202);
      await expect.poll(async () => (await sendRows(bot.threadId)).filter(row => row.send_id !== sendId).map(row => row.status), { timeout: 30_000 }).toEqual(["started"]);
      first = (await sendRows(bot.threadId)).find(row => row.send_id === sendId);
    });
    // the source turn held the phone authority (its engine got the phoneJobs mount): the failover carried it
    const sourceTurns = readFileSync(at("ask/dump.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === bot.threadId && !row.steer);
    expect(sourceTurns.map(row => row.phoneJobs !== undefined)).toEqual([true]);
    const rewritten = "Wrap [forgotten] by the gate";
    await expectRetryRefusal(bot.threadId, sendId, rewritten);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    const after = await sendRows(bot.threadId);
    expect(after.filter(row => row.send_id !== sendId).map(row => row.status), JSON.stringify(after.map(row => [row.send_id, row.status]))).toEqual(["refused"]);
    expect(promptsSince(before)).not.toContain("by the gate");
    expect(couldNotStart()).toBe(thrownBefore);
    expect(after.filter(row => row.send_id === sendId).map(row => [row.status, row.owner_id])).toEqual([[heldFirst(first), first?.owner_id]]);
    expect(after.filter(row => `${row.text ?? ""}${row.prompt ?? ""}`.includes(WORDS))).toEqual([]);
  } finally { await api("PATCH", "/api/config", { features: { phoneTools: false } }); }
}, 120_000);

it("H a from-line retry whose drain start waits at the Forget gate while a word Forget runs is held, never sent (drain M15 site)", async () => {
  const made = await api("POST", "/api/bots", { name: "Drain gate fixture", modelSelection: { instanceId: "fw-src", model: "ask-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "verification", model: "flux-fast" }, routines: false })).status).toBe(200);
  for (const name of ["drain-pause-seen", "drain-pause-gate", "word-gate-seen"]) rmSync(at(name), { force: true });
  writeFileSync(at("ask/limit"), "");
  writeFileSync(at("drain-pause"), "1");
  const before = turns().length;
  const said = `Fold ${WORDS} by the stove`, sendId = "fixture-drain-gate-send";
  // the source turn meets its limit; the failover's retry of the stopped line is started on its own row and its drain start waits
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: said, sendId, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(at("drain-pause-seen")), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await sendRows(bot.threadId)).filter(row => row.send_id !== sendId).map(row => row.status), { timeout: 30_000 }).toEqual(["started"]);
  const first = (await sendRows(bot.threadId)).find(row => row.send_id === sendId);
  const row = await ownerRow(bot.threadId, said);
  // a real word Forget records the line and is held running (its gate shut); then the drain start reaches its gate check
  writeFileSync(at("word-gate"), "1");
  rmSync(at("forget-result.json"), { force: true });
  writeWhole(at("forget-request.json"), JSON.stringify({ words: [WORDS], reach: { botId: bot.id, threadId: bot.threadId } }));
  await expect.poll(() => existsSync(at("word-gate-seen")), { timeout: 30_000 }).toBe(true);
  // FLIPPED (cl-fencebuild4, ADDENDUM 2 item 1): the owner's line is byte-identical; the hold and the engine checks below carry the fence
  expect(await ownerRow(bot.threadId, said)).toBe(row);
  rmSync(at("drain-pause"), { force: true });
  await expect.poll(() => existsSync(at("drain-pause-gate")), { timeout: 30_000 }).toBe(true);
  expect(readFileSync(at("drain-pause-gate"), "utf8")).not.toBe("open");
  rmSync(at("word-gate"), { force: true });
  await expect.poll(() => existsSync(at("forget-result.json")), { timeout: 60_000 }).toBe(true);
  expect(JSON.parse(readFileSync(at("forget-result.json"), "utf8")).status).toBe(200);
  const rewritten = "Fold [forgotten] by the stove";
  await expectRetryRefusal(bot.threadId, sendId, rewritten);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const after = await sendRows(bot.threadId);
  expect(after.filter(row => row.send_id !== sendId).map(row => row.status), JSON.stringify(after.map(row => [row.send_id, row.status]))).toEqual(["refused"]);
  expect(promptsSince(before)).not.toContain("by the stove");
  expect(after.filter(row => row.send_id === sendId).map(row => [row.status, row.owner_id])).toEqual([[heldFirst(first), first?.owner_id]]);
  expect(after.filter(row => `${row.text ?? ""}${row.prompt ?? ""}`.includes(WORDS))).toEqual([]);
}, 120_000);

/** The owner's stored row that says `said`, whole (byte-identical checks around a Forget: ADDENDUM 2 item 1, the row is never rewritten). */
const ownerRow = async (threadId: string, said: string) => {
  const rows = (await transcript(threadId)).filter(message => message.role === "user" && message.text === said);
  expect(rows, `the owner's row "${said}"`).toHaveLength(1);
  return JSON.stringify(rows[0]);
};
/** A line the sign-in engine stopped needing sign-in, then signed in again while `pause` holds the resume's start (H201 from-line retry). */
async function signedOutResume(name: string, said: string, sendId: string, pause: "drain-pause" | "start-pause") {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fw-signin", model: "late-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  for (const file of ["drain-pause-seen", "drain-pause-gate", "start-pause-seen", "word-gate-seen"]) rmSync(at(file), { force: true });
  writeFileSync(at("signed-out"), "");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: said, sendId, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => (await transcript(bot.threadId)).some(message => (message as { tool?: { name?: string } }).tool?.name?.includes("needs you to sign in")), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const attempts = lateTurns(bot.threadId).length;
  writeFileSync(at(pause), "1");
  rmSync(at("signed-out"), { force: true });
  expect((await api("POST", "/api/engine-signin-probe", { instanceId: "fw-signin", signedIn: true })).status).toBe(200);
  // the resume (its own row, a send id of its own) is started from the line and its start waits
  await expect.poll(() => existsSync(at(`${pause}-seen`)), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await sendRows(bot.threadId)).filter(row => row.send_id !== sendId).map(row => row.status), { timeout: 30_000 }).toEqual(["started"]);
  return { bot, attempts, first: (await sendRows(bot.threadId)).find(row => row.send_id === sendId) };
}
const lateTurns = (threadId: string) => existsSync(at("late-dump.jsonl"))
  ? readFileSync(at("late-dump.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { threadId?: string; steer?: boolean }).filter(row => row.threadId === threadId && !row.steer) : [];
/** After the Forget: the resume is the held chip with the rewritten words, its own row refused, the engine got nothing more, the first row unchanged. */
async function resumeHeld(bot: { id: string; threadId: string }, sendId: string, rewritten: string, attempts: number, first: SendRowView | undefined) {
  await expectRetryRefusal(bot.threadId, sendId, rewritten);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const after = await sendRows(bot.threadId);
  expect(after.filter(row => row.send_id !== sendId).map(row => row.status), JSON.stringify(after.map(row => [row.send_id, row.status]))).toEqual(["refused"]);
  expect(lateTurns(bot.threadId).length).toBe(attempts);
  expect(after.filter(row => row.send_id === sendId).map(row => [row.status, row.owner_id])).toEqual([[heldFirst(first), first?.owner_id]]);
  expect(after.filter(row => `${row.text ?? ""}${row.prompt ?? ""}`.includes(WORDS))).toEqual([]);
}

it("I a sign-in resume whose drain start waits at the Forget gate while a word Forget runs is held, never sent (drain M15 site)", async () => {
  const sendId = "fixture-signin-drain-send";
  const { bot, attempts, first } = await signedOutResume("Sign-in drain fixture", `Hang ${WORDS} by the porch`, sendId, "drain-pause");
  writeFileSync(at("word-gate"), "1");
  rmSync(at("forget-result.json"), { force: true });
  writeWhole(at("forget-request.json"), JSON.stringify({ words: [WORDS], reach: { botId: bot.id, threadId: bot.threadId } }));
  await expect.poll(() => existsSync(at("word-gate-seen")), { timeout: 30_000 }).toBe(true);
  rmSync(at("drain-pause"), { force: true });
  await expect.poll(() => existsSync(at("drain-pause-gate")), { timeout: 30_000 }).toBe(true);
  expect(readFileSync(at("drain-pause-gate"), "utf8")).not.toBe("open");
  rmSync(at("word-gate"), { force: true });
  await expect.poll(() => existsSync(at("forget-result.json")), { timeout: 60_000 }).toBe(true);
  expect(JSON.parse(readFileSync(at("forget-result.json"), "utf8")).status).toBe(200);
  await resumeHeld(bot, sendId, "Hang [forgotten] by the porch", attempts, first);
}, 120_000);

it("J a sign-in resume whose line a Forget rewrote while its start waited inside startTurn is held, never sent (startTurn M15 site)", async () => {
  const sendId = "fixture-signin-start-send";
  const { bot, attempts, first } = await signedOutResume("Sign-in start fixture", `Leave ${WORDS} by the shed`, sendId, "start-pause");
  const row = await ownerRow(bot.threadId, `Leave ${WORDS} by the shed`);
  const forgot = await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId });
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  // FLIPPED (cl-fencebuild4, ADDENDUM 2 item 1): the owner's line is byte-identical
  expect(await ownerRow(bot.threadId, `Leave ${WORDS} by the shed`)).toBe(row);
  rmSync(at("start-pause"), { force: true });
  await resumeHeld(bot, sendId, "Leave [forgotten] by the shed", attempts, first);
}, 120_000);

it("K restart: a sign-in resume held by a Forget during its start stays the held chip across a restart and never runs", async () => {
  // what a restart does with the retry row: boot recovery moves only dispatched rows (send-store.ts recover), so the row keeps what the
  // hold made it before the restart; on 64600813f7 that is 'started' (no chip, never run), here the refused chip with the rewritten words
  const sendId = "fixture-signin-restart-send";
  const { bot, attempts, first } = await signedOutResume("Sign-in restart fixture", `Store ${WORDS} by the well`, sendId, "start-pause");
  const forgot = await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId });
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  rmSync(at("start-pause"), { force: true });
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  await resumeHeld(bot, sendId, "Store [forgotten] by the well", attempts, first);
}, 180_000);

it.each([["nothing", undefined], ["the folder", "moved"]])("SIGNIN-BEFORE (fenceg2, Astra High 'sign-in and failover recreate an engine-bound copy'): a Forget committed BEFORE the sign-in leaves the stopped line recorded; signing in makes no resume row, no announcement and no turn (changed meanwhile: %s)", async (_what, moved) => {
  const sendId = `fixture-signin-before-send${moved ?? ""}`, said = `Park ${WORDS} by the gate`;
  const made = await api("POST", "/api/bots", { name: "Sign-in before fixture", modelSelection: { instanceId: "fw-signin", model: "late-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  writeFileSync(at("signed-out"), "");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: said, sendId, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => (await transcript(bot.threadId)).some(message => (message as { tool?: { name?: string } }).tool?.name?.includes("needs you to sign in")), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const attempts = lateTurns(bot.threadId).length;
  const forgot = await forgetWords([WORDS], { botId: bot.id, threadId: bot.threadId });
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  if (moved) {
    mkdirSync(at(moved), { recursive: true });
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { cwd: at(moved) })).status).toBe(200);
  }
  rmSync(at("signed-out"), { force: true });
  expect((await api("POST", "/api/engine-signin-probe", { instanceId: "fw-signin", signedIn: true })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 3_000));
  await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  const rows = await sendRows(bot.threadId);
  const lines = (await transcript(bot.threadId)).map(message => (message as { tool?: { name?: string } }).tool?.name ?? "");
  expect({ resumeRows: rows.filter(row => row.send_id !== sendId).map(row => [row.status, row.text]), worded: rows.filter(row => row.send_id !== sendId && `${row.text ?? ""}${row.prompt ?? ""}`.includes(WORDS)).length,
    announced: lines.some(name => name.includes("signed in again")), turns: lateTurns(bot.threadId).length - attempts })
    .toEqual({ resumeRows: [], worded: 0, announced: false, turns: 0 });
}, 120_000);

/** FLIPPED (cl-fencebuild4; DESIGN-FORGET-FENCE-1216 A "Rewritten chips remain resendable", ADDENDUM 3 item 4): the first, stopped row
 *  carried the words, so the Forget holds it (refused, its owner kept) instead of leaving a Send again that would resend them. */
const heldFirst = (first: SendRowView | undefined) => first?.status === "stopped" || first?.status === "failed" ? "refused" : first?.status;
type SendRowView = { send_id: string; status: string; owner_id: string; text: string | null; prompt: string | null };
/** The chat's owner_sends rows, read from messages.db (read-only). */
async function sendRows(threadId: string): Promise<SendRowView[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try { return db.prepare("SELECT send_id,status,owner_id,text,prompt FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId) as SendRowView[]; } finally { db.close(); }
}
