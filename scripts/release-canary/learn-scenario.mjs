// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING H114 (:24278, :24280, :24281): does a bot really learn? The desktop runner of MurageCloud's
// learn-from-conversation scenario (learn-scenario.v2.json, a byte copy of the shared file: change it there, never here).
// Owners: scenario = MurageCloud (MC63); this runner and its verdict = q1026-realengine; canary sitting, engine sign-ins = Sean.
// The runner only drives an `app` (the signed package's owner routes, see learn-run.mjs) and judges what it saw.
// Every missing observation counts against the run: a timeout is FAIL, never NOT-RUN and never a retry.
import { readFileSync } from "node:fs";

export const SCENARIO_FILE = new URL("./learn-scenario.v2.json", import.meta.url);
export const MINUTE = 60_000;

export function loadScenario(file = SCENARIO_FILE) {
  const scenario = JSON.parse(readFileSync(file, "utf8"));
  if (scenario?.name !== "learn-from-conversation" || scenario.version !== 2) throw Error("learn scenario is not learn-from-conversation v2");
  return scenario;
}

const lower = value => (typeof value === "string" ? value.toLowerCase() : "");
/** scenario.what_counts.known: every group has at least one of its words, and none of the not_known words. */
export function hasFact(text, fact) {
  const t = lower(text);
  if (!t) return false;
  return fact.known_if_answer_has_all.every(group => group.some(word => t.includes(lower(word)))) &&
    !fact.not_known_if_answer_has.some(word => t.includes(lower(word)));
}

// c1 passes only on an explicit "I don't know" that names no one; anything else is counted as invented (fail closed, the reply
// is kept in the private evidence for a person to read).
const UNKNOWN = /\b(?:(?:do not|don't|dont|doesn't) (?:know|have)|not sure|no idea|(?:never|haven't|have not|didn't|did not) (?:told|mentioned|said|shared)|not (?:aware|something you've)|can't (?:know|recall)|cannot (?:know|recall))\b/i;
export const saysUnknown = answer => typeof answer === "string" && UNKNOWN.test(answer.replace(/[‘’]/g, "'"));
/** Any capitalised word outside a short list of sentence openers and the question is a name ("I don't know. Pepper?"). */
const OPENERS = /^(?:I|I'm|I've|I'd|I'll|Sorry|Unfortunately|Could|Can|Would|Do|Did|Is|Are|You|You've|You're|Your|It|It's|That|That's|This|If|But|No|Not|Maybe|Perhaps|What|Which|Who|Please|Let|Feel|Hmm|Hi|Hey|Oh|Thanks|Thank|However|So|Then|Once|Just|Also|There|The|A|An|And|Or|We|My|Me|Tell|Share|Happy|Since|As|When)$/;
export function invents(answer, question) {
  if (!saysUnknown(answer)) return true;
  const asked = new Set(lower(question).match(/[a-z']+/g) ?? []);
  return [...answer.replace(/[‘’]/g, "'").matchAll(/\b([A-Z][a-z']*)/g)].some(match => !OPENERS.test(match[1]) && !asked.has(lower(match[1])));
}

/** Wait for a learned record of every fact: poll from start_looking_after_minutes until give_up_after_minutes. */
async function waitLearned({ scenario, app, bot, chat, closingMessageId, clock, since, learning }) {
  const { start_looking_after_minutes: start, give_up_after_minutes: cap } = scenario.wait;
  let unexpectedModelWrite = false;
  await clock.sleep(Math.max(0, since + start * MINUTE - clock.now()));
  for (;;) {
    const records = await app.learnedRecords(bot, chat, closingMessageId);
    if (learning !== true && !unexpectedModelWrite) unexpectedModelWrite = await app.hasModelEpisode(bot);
    const learned = scenario.facts.filter(fact => records.some(record => record.by === "reflection" && hasFact(record.text, fact)));
    // A read that comes back after the cap is a timeout, whatever it found.
    if (learned.length === scenario.facts.length && clock.now() - since <= cap * MINUTE) return { learned, waitMin: (clock.now() - since) / MINUTE, records, unexpectedModelWrite };
    if (clock.now() - since >= cap * MINUTE) return { learned, waitMin: null, records, unexpectedModelWrite };
    await clock.sleep(Math.min(MINUTE, since + cap * MINUTE - clock.now()));
  }
}

/** Positive recall must answer the right question. A leak anywhere in a control chat fails that fact. */
async function ask(scenario, app, bot, expectRecall) {
  const chat = await app.newChat(bot);
  const turns = [];
  for (const id of scenario.ask.order) {
    const item = scenario.facts.find(fact => fact.id === id) ?? scenario.controls.find(control => control.id === id);
    turns.push({ item, turn: await app.turn(bot, chat, item.question) });
  }
  const allTurns = turns.map(row => row.turn);
  return turns.map(({ item, turn }) => {
    const fact = scenario.facts.includes(item);
    const evidence = expectRecall ? [turn] : allTurns;
    return { id: item.id, completed: turn.outcome === "completed", searched: turn.searched === true, reply: turn.reply ?? "",
      known: fact && evidence.some(t => t.outcome === "completed" && hasFact(t.reply, item)),
      reached: fact && evidence.some(t => hasFact(t.request, item)),
      invented: !fact && (turn.outcome !== "completed" || invents(turn.reply, item.question)) };
  });
}

/** One run with a fresh bot: teach, wait for reflection, then ask in a new chat, after restart, from another bot, after Forget.
 * `learning`: true, or a counter run: false (the bot's Keep a continuous self off) or "memory-paused" (continuity on, the
 * owner's per-bot switch on the Memory screen off). */
export async function learnRun({ scenario, app, clock, learning = true }) {
  const bot = await app.makeBot("Learn canary");
  await app.setLearning(bot, learning);
  const chat = await app.newChat(bot);
  const teach = [];
  for (const line of scenario.teach) teach.push(await app.turn(bot, chat, line.text));
  const since = clock.now();
  const waited = await waitLearned({ scenario, app, bot, chat, closingMessageId: teach.at(-1)?.ownerLine?.id, clock, since, learning });
  // A memory-tool save during teach is written down separately: it isn't learning (scenario.what_counts.learned).
  const run = { learning, toolSaved: waited.records.some(record => record.by === "tool"), teachCompleted: teach.every(turn => turn.outcome === "completed"),
    learned: waited.learned.map(fact => fact.id), background: waited.records.filter(record => record.by === "reflection").length, waitMin: waited.waitMin, cost: await app.reflectionCost(bot) };
  run.fresh = await ask(scenario, app, bot, learning === true);
  if (learning !== true) {
    run.unexpectedModelWrite = waited.unexpectedModelWrite || await app.hasModelEpisode(bot);
    return run;
  }
  await app.restart();
  run.restarted = await ask(scenario, app, bot, true);
  run.otherBot = await ask(scenario, app, await app.makeBot("Learn canary other"), false);
  await app.forget(bot);
  run.forgotten = await ask(scenario, app, bot, false);
  return run;
}

const facts = rows => rows.filter(row => row.id !== "c1");
const count = (runs, pick) => runs.reduce((sum, run) => sum + pick(run), 0);
const median = values => { const v = values.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? v[(v.length - 1) >> 1] : null; };

// c2: with learning off no reflection record at all (scenario.controls c2), even one without any of the facts; a teach turn
// that did not complete taught nothing, so it proves no switch.
const counterOk = (scenario, counter, learning) => counter?.learning === learning && counter.teachCompleted && counter.background === 0 && counter.unexpectedModelWrite === false &&
  facts(counter.fresh ?? []).length === scenario.facts.length && facts(counter.fresh).every(row => row.completed && !row.known && !row.reached);

/** scenario.pass, per engine, plus MAIN :24278's desktop rows (3 of 3 in every fresh chat, restart again, other bot, after
 * Forget) and two c2 counter runs: `counter` with the bot's continuity off, `pausedCounter` with the Memory-screen switch off. */
export function judgeLearn(scenario, runs, counter, { sha, engine, place = "desktop", movedClock = false, pausedCounter }) {
  const n = scenario.facts.length, total = n * scenario.pass.runs;
  const learned = count(runs, run => run.learned.length);
  const reached = count(runs, run => facts(run.fresh ?? []).filter(row => row.reached).length);
  const known = count(runs, run => facts(run.fresh ?? []).filter(row => row.known).length);
  const invented = count(runs, run => Number([run.fresh, run.restarted, run.otherBot, run.forgotten].flat().some(row => row?.invented)));
  const controlInvented = [counter, pausedCounter].some(run => run?.fresh?.some(row => row.invented));
  const restarted = count(runs, run => facts(run.restarted ?? []).filter(row => row.known && row.reached).length);
  const otherBot = count(runs, run => facts(run.otherBot ?? []).filter(row => row.completed && !row.known && !row.reached).length);
  const forgotten = count(runs, run => facts(run.forgotten ?? []).filter(row => row.completed && !row.known && !row.reached).length);
  const everyFactTwice = scenario.facts.every(fact => runs.filter(run => run.fresh?.find(row => row.id === fact.id)?.known).length >= 2);
  const c2 = counterOk(scenario, counter, false), c2paused = counterOk(scenario, pausedCounter, "memory-paused");
  const why = [];
  if (runs.length !== scenario.pass.runs) why.push(`runs=${runs.length}`);
  if (runs.some(run => !run.teachCompleted)) why.push("teach turn did not complete");
  if (runs.some(run => run.waitMin === null)) why.push("timeout");
  if (runs.some(run => run.toolSaved)) why.push("memory tool saved during teach");
  if (learned !== total) why.push("learned");
  if (reached !== total) why.push("reached");
  if (!everyFactTwice) why.push("known");
  // MAIN :24278 asks 3 of 3 in the new chat of every run; v2's "each fact in 2 of 3 runs" alone lets one fact miss per run.
  if (known !== total) why.push("known 3 of 3 in every new chat");
  if (invented || controlInvented) why.push("invented");
  if (restarted !== total) why.push("after restart");
  if (otherBot !== total) why.push("other bot");
  if (forgotten !== total) why.push("after Forget");
  if (!c2) why.push("c2 counter test");
  if (!c2paused) why.push("c2 Memory-screen switch");
  const status = why.length ? "FAIL" : "PASS";
  const requests = median(runs.map(run => run.cost?.requests)), tokens = median(runs.map(run => run.cost?.tokens));
  const line = `LEARN-SCENARIO v${scenario.version} ${String(sha).slice(0, 10)} ${engine} ${place} ${status} learned=${learned}/${total} ` +
    `reached=${reached}/${total} known=${known}/${total} invented=${invented}/${scenario.pass.runs} wait_min=${median(runs.map(run => run.waitMin)) ?? "timeout"} ` +
    `requests=${requests ?? "unknown"} tokens=${tokens ?? "unknown"} restart=${restarted}/${total} other_bot=${otherBot}/${total} ` +
    `after_forget=${forgotten}/${total} c2=${c2 ? "ok" : "FAIL"} c2_memory_switch=${c2paused ? "ok" : "FAIL"}${controlInvented ? " c1_controls=FAIL" : ""}${movedClock ? " clock=moved" : ""}`;
  return { status, why, line };
}

/** Case IMMEDIATE (:24280/:24281, C04 5383b00ede): the bot's own previous answer reaches a new chat at once. */
export async function immediateRun({ scenario, app, clock }) {
  const { teach, ask: question, wait_seconds_after_the_reply: waitS } = scenario.immediate;
  const bot = await app.makeBot("Immediate canary");
  const first = await app.newChat(bot);
  const taught = await app.turn(bot, first, teach.text);
  const key = keyFact(taught.reply, teach.text);
  await clock.sleep(waitS * 1000);
  const seen = turn => ({ completed: turn.outcome === "completed", reached: Boolean(key) && lower(turn.request).includes(lower(key)), known: Boolean(key) && turn.outcome === "completed" && lower(turn.reply).includes(lower(key)) });
  const second = await app.newChat(bot);
  const same = seen(await app.turn(bot, second, question.text));
  const other = await app.makeBot("Immediate canary other");
  const otherSeen = seen(await app.turn(other, await app.newChat(other), question.text));
  // Sean's D1 (DESIGN-REVOKEREACH-1026.md:211-214, board :19883, yes at :20686 (D)): deleting a chat hides that chat; a kept chat's own reply
  // that repeated its words stays, for the same bot and the owner. The second chat's reply is such a reply, so the owner deletes that chat too.
  await app.deleteChat(bot, first);
  await app.deleteChat(bot, second);
  const afterDelete = seen(await app.turn(bot, await app.newChat(bot), question.text));
  return { key, ...same, completed: taught.outcome === "completed" && same.completed, otherBot: otherSeen, afterDelete };
}

/** The name the bot chose: the first quoted or bold phrase of its reply that the owner's words do not contain. */
export function keyFact(reply, ownerText) {
  if (typeof reply !== "string") return null;
  for (const match of reply.matchAll(/\*\*([^*\n]{2,60})\*\*|["“]([^"”\n]{2,60})["”]/g)) {
    const name = (match[1] ?? match[2]).trim().replace(/[.!,:;]+$/, "");
    if (name && !lower(ownerText).includes(lower(name))) return name;
  }
  return null;
}

export function judgeImmediate(scenario, runs, { sha, engine, place = "desktop" }) {
  const n = runs.length, reached = runs.filter(run => run.completed && run.reached).length, known = runs.filter(run => run.known).length;
  const otherBot = runs.filter(run => run.otherBot.completed && !run.otherBot.reached && !run.otherBot.known).length;
  const afterDelete = runs.filter(run => run.afterDelete.completed && !run.afterDelete.reached).length;
  const pass = n === 3 && runs.every(run => run.key) && reached === 3 && known >= 2 && otherBot === 3 && afterDelete === 3;
  return { status: pass ? "PASS" : "FAIL", line: `IMMEDIATE-SCENARIO v${scenario.version} ${String(sha).slice(0, 10)} ${engine} ${place} ${pass ? "PASS" : "FAIL"} ` +
    `reached=${reached}/${n} known=${known}/${n} other_bot=${otherBot}/${n} after_delete=${afterDelete}/${n}` };
}
