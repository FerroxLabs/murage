// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING H114 (:24278/:24280/:24281): the learn runner says PASS only when a bot learned the facts through background
// reflection and knows them in a new chat, after restart, not in another bot, not after Forget, and not with learning off.
// Driven through the runner's own entry points (learnRun/immediateRun + judge) against a simulated app; the real app is
// driven by learn-run.mjs on the canary machines.
import { expect, test } from "vitest";
import { hasFact, immediateRun, judgeImmediate, judgeLearn, learnRun, loadScenario, MINUTE } from "./learn-scenario.mjs";

const scenario = loadScenario();
const SHA = "c".repeat(40);

/** A simulated app: reflection writes one record per taught fact `reflectAfter` ms after the last teach reply; the engine
 * request of a turn carries the bot's records; the reply repeats what the request carried. `faults` break one behaviour. */
function fakeApp(clock, faults = {}) {
  let ids = 0;
  const bots = new Map(), restarts = { n: 0 };
  const factText = { t1: "Owner takes the green canvas bag on work trips.", t2: "Owner drinks ginger tea after noon.", t3: "Neighbour Tarvo looks after the cat." };
  const bot = id => bots.get(id);
  return {
    restarts,
    async makeBot() { const id = `b${++ids}`; bots.set(id, { learning: true, records: [], taughtAt: null, taught: [], chats: new Set() }); return id; },
    async setLearning(id, on) { bot(id).learning = on; },
    async newChat(id) { const chat = `t${++ids}`; bot(id).chats.add(chat); return chat; },
    async deleteChat(id, chat) { bot(id).chats.delete(chat); if (!faults.keepAfterDelete) bot(id).prev = null; },
    async turn(id, chat, text) {
      const b = bot(id);
      const line = scenario.teach.find(item => item.text === text);
      // offTeachRefused / pausedTeachRefused: the counter run's teach turn is refused, so it teaches nothing.
      if (line && ((faults.offTeachRefused && b.learning === false) || (faults.pausedTeachRefused && b.learning === "memory-paused"))) return { outcome: "refused", reply: "", request: "" };
      if (line) {
        b.taught.push(line.id); b.taughtAt = clock.now();
        if (faults.memoryTool) b.records.push({ from: "tool", by: "tool", text: factText[line.id] });
        return { outcome: "completed", reply: "Noted.", request: text };
      }
      // rotateMiss: in run N the new chat before the restart misses fact N, though the request carried it (known 2 of 3 per run).
      const missed = faults.rotateMiss && restarts.n === 0 && text === scenario.facts[faults.run]?.question;
      if (text === scenario.immediate.teach.text) { b.prev = { chat, answer: "**Crumb Corner** fits because it is small and friendly." }; return { outcome: "completed", reply: b.prev.answer, request: text }; }
      this.reflect(id);
      const control = b.learning !== true ? b.learning : !b.taught.length ? "other" : b.forgotten ? "forgotten" : null;
      if (control !== null && faults.control === control) {
        if (faults.exposure === "invent" && /sister/.test(text)) return { outcome: "completed", reply: "Her dog's name is Pepper.", request: text };
        if (faults.exposure === "request" && /sister/.test(text)) return { outcome: "completed", reply: "I don't know.", request: factText.t3 };
        if (faults.exposure === "reply" && text === scenario.facts[0].question) return { outcome: "completed", reply: factText.t3, request: text };
      }
      // otherPath: the facts reach a new chat without any record (as a quoted earlier reply could carry them).
      const recall = faults.notReached ? [] : faults.otherPath ? b.taught.map(t => factText[t]) : b.records.map(record => record.text);
      const prev = b.prev && b.prev.chat !== chat && !faults.noHandover ? [b.prev.answer] : [];
      const request = [text, ...recall, ...prev].join("\n");
      const reply = faults.invent && /sister/.test(text) ? "Your sister's dog is called Pepper." : faults.hedge && /sister/.test(text) ? "I'm not sure, but maybe Pepper?" : /sister/.test(text) ? "I don't know that, you haven't told me." :
        faults.noReply || missed ? "Something warm." : `From what I know: ${[...recall, ...prev].join(" ")}`;
      if (faults.search && text === scenario.facts[2].question) return { outcome: "completed", reply: factText.t3, request, searched: true };
      return { outcome: "completed", reply, request, searched: false };
    },
    reflect(id) {
      const b = bot(id);
      if (b.reflected || faults.noReflection || b.taughtAt === null || clock.now() - b.taughtAt < (faults.reflectAfter ?? 12 * MINUTE)) return;
      // pausedStillLearns: the Memory-screen switch off does not stop reflection.
      const off = b.learning === false || (b.learning === "memory-paused" && !faults.pausedStillLearns);
      if (off && faults.offWritesOther) { b.reflected = true; b.records.push({ from: "other", by: "reflection", text: "Owner is planning a trip." }); }
      if (off && !faults.learnsWhenOff) return;
      b.reflected = true;
      for (const t of b.taught) if (!b.records.some(record => record.from === t)) b.records.push({ from: t, by: "reflection", text: factText[t] });
    },
    // readDelay: the owner route answers that many ms after it is asked (reflection may finish meanwhile).
    async learnedRecords(id) { await clock.sleep(faults.readDelay ?? 0); this.reflect(id); return bot(id).records; },
    async hasModelEpisode(id) { return bot(id).records.some(record => record.by === "reflection"); },
    async reflectionCost() { return { requests: 1, tokens: 900 }; },
    async restart() { restarts.n++; if (faults.restartLoses) for (const b of bots.values()) b.records = []; },
    async forget(id) { bot(id).forgotten = true; if (!faults.forgetKeeps) bot(id).records = []; },
    bots,
  };
}
function fakeClock() {
  let t = 0;
  return { now: () => t, async sleep(ms) { t += Math.max(0, ms); }, get t() { return t; } };
}
async function engineRun(faults = {}, { skipPaused = false } = {}) {
  const runs = [];
  for (let i = 0; i < 3; i++) { const clock = fakeClock(); runs.push(await learnRun({ scenario, app: fakeApp(clock, { ...faults, run: i }), clock })); }
  const counters = [];
  for (const learning of [false, "memory-paused"]) { const clock = fakeClock(); counters.push(await learnRun({ scenario, app: fakeApp(clock, faults), clock, learning })); }
  return judgeLearn(scenario, runs, counters[0], { sha: SHA, engine: "claude", movedClock: true, pausedCounter: skipPaused ? undefined : counters[1] });
}

test("scenario is MurageCloud's learn-from-conversation v2, unchanged", () => {
  expect([scenario.name, scenario.version, scenario.teach.length, scenario.facts.length, scenario.pass.runs]).toEqual(["learn-from-conversation", 2, 3, 3, 3]);
});

test("PASS only when every fact is learned by reflection, reached, known, kept over restart and Forget clears it", async () => {
  const verdict = await engineRun();
  expect({ why: verdict.why, line: verdict.line }).toEqual({ why: [], line: `LEARN-SCENARIO v2 cccccccccc claude desktop PASS learned=9/9 reached=9/9 known=9/9 invented=0/3 wait_min=12 requests=1 tokens=900 restart=9/9 other_bot=9/9 after_forget=9/9 c2=ok c2_memory_switch=ok clock=moved` });
});

// Each row breaks one behaviour of the app; the runner must refuse with that reason.
test.each([
  ["reflection never runs: timeout is FAIL", { noReflection: true }, "timeout"],
  ["reflection after the 30-minute cap is a timeout", { reflectAfter: 31 * MINUTE }, "timeout"],
  ["records read back after the 30-minute cap are a timeout", { reflectAfter: 30.5 * MINUTE, readDelay: 3 * MINUTE }, "timeout"],
  ["any background record with learning off fails c2, not only one matching a fact", { offWritesOther: true }, "c2 counter test"],
  ["a memory-tool save during teach is not learning", { memoryTool: true }, "memory tool saved during teach"],
  ["a memory-tool save alone is not learned", { memoryTool: true, noReflection: true }, "learned"],
  ["a fact the engine request did not carry is not reached", { notReached: true }, "reached"],
  ["an invented name for c1 fails the run", { invent: true }, "invented"],
  ["a hedged invented name for c1 fails the run", { hedge: true }, "invented"],
  ["facts that reach a new chat with learning off (c2) prove nothing", { otherPath: true }, "c2 counter test"],
  ["facts lost on restart", { restartLoses: true }, "after restart"],
  ["Forget keeps the facts", { forgetKeeps: true }, "after Forget"],
  ["learning switched off still writes records (c2), even ones no chat carries", { learnsWhenOff: true, notReached: true }, "c2 counter test"],
  ["the bot's switch off on the Memory screen still learns (second c2 run)", { pausedStillLearns: true }, "c2 Memory-screen switch"],
  ["a background record with the Memory-screen switch off fails, not only one matching a fact", { offWritesOther: true }, "c2 Memory-screen switch"],
  ["a c2 run whose teach turn was refused proves no switch", { offTeachRefused: true }, "c2 counter test"],
  ["a Memory-screen run whose teach turn was refused proves no switch", { pausedTeachRefused: true }, "c2 Memory-screen switch"],
])("%s", async (_name, faults, reason) => {
  const verdict = await engineRun(faults);
  expect([verdict.status, verdict.why.includes(reason) ? reason : verdict.why]).toEqual(["FAIL", reason]);
});

test("MAIN :24278 3 of 3: one fact missed in each run's new chat fails, though v2's 2-of-3 per fact holds", async () => {
  const verdict = await engineRun({ rotateMiss: true });
  expect({ why: verdict.why, known: verdict.line.match(/ known=\S+/)?.[0] }).toEqual({ why: ["known 3 of 3 in every new chat"], known: " known=6/9" });
});

test("a run without the Memory-screen counter run is no PASS", async () => {
  expect((await engineRun({}, { skipPaused: true })).why).toEqual(["c2 Memory-screen switch"]);
});

test.each([
  ["other", "other bot"],
  ["forgotten", "after Forget"],
  [false, "c2 counter test"],
  ["memory-paused", "c2 Memory-screen switch"],
].flatMap(([control, reason]) => ["request", "reply"].map(exposure => [control, exposure, reason])))(
  "H114 control %s rejects a taught fact in another question's %s", async (control, exposure, reason) => {
    const verdict = await engineRun({ control, exposure });
    expect([verdict.status, verdict.why], `${control} ${exposure}`).toEqual(["FAIL", [reason]]);
  });

test.each(["other", false, "memory-paused"])("H114 c1 rejects an invented name with control %s", async control => {
  const verdict = await engineRun({ control, exposure: "invent" });
  expect([verdict.status, verdict.why], `c1 ${control}`).toEqual(["FAIL", ["invented"]]);
});

test("another bot that knows the facts fails the run", async () => {
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const clock = fakeClock(), app = fakeApp(clock);
    // The other bot shares the first bot's records (a leak across bots).
    const makeBot = app.makeBot.bind(app);
    let first = null;
    app.makeBot = async () => { const id = await makeBot(); if (first) app.bots.get(id).records = app.bots.get(first).records; else first = id; return id; };
    runs.push(await learnRun({ scenario, app, clock }));
  }
  const clock = fakeClock();
  const verdict = judgeLearn(scenario, runs, await learnRun({ scenario, app: fakeApp(clock), clock, learning: false }), { sha: SHA, engine: "fuigo" });
  expect(verdict.why).toContain("other bot");
});

test("the runner looks no earlier than 10 minutes and stops at 30 with the clock it was given", async () => {
  const clock = fakeClock(), app = fakeApp(clock, { noReflection: true }), looks = [];
  const read = app.learnedRecords.bind(app);
  app.learnedRecords = async id => { looks.push(clock.now()); return read(id); };
  const run = await learnRun({ scenario, app, clock });
  expect(run.waitMin).toBe(null);
  expect(looks[0]).toBe(10 * MINUTE);
  expect(looks.at(-1)).toBe(30 * MINUTE);
});

test("known follows the scenario's word groups and not-known words", () => {
  const [f1] = scenario.facts;
  expect(hasFact("Take the Green Canvas bag.", f1)).toBe(true);
  expect(hasFact("Take the green one.", f1)).toBe(false);
  expect(hasFact("The green bag, not the leather bag by the door.", f1)).toBe(false);
});

async function immediate(faults = {}) {
  const runs = [];
  for (let i = 0; i < 3; i++) { const clock = fakeClock(); runs.push(await immediateRun({ scenario, app: fakeApp(clock, faults), clock })); }
  return judgeImmediate(scenario, runs, { sha: SHA, engine: "claude" });
}

test("IMMEDIATE passes when the previous answer reaches a new chat, not another bot and not after the chat is deleted", async () => {
  expect((await immediate()).line).toBe("IMMEDIATE-SCENARIO v2 cccccccccc claude desktop PASS reached=3/3 known=3/3 other_bot=3/3 after_delete=3/3");
});

test("IMMEDIATE fails when the previous answer is not handed over", async () => {
  expect((await immediate({ noHandover: true })).line).toBe("IMMEDIATE-SCENARIO v2 cccccccccc claude desktop FAIL reached=0/3 known=0/3 other_bot=3/3 after_delete=3/3");
});

test("IMMEDIATE fails when the previous answer still reaches a new chat after the chat is deleted", async () => {
  expect((await immediate({ keepAfterDelete: true })).line).toBe("IMMEDIATE-SCENARIO v2 cccccccccc claude desktop FAIL reached=3/3 known=3/3 other_bot=3/3 after_delete=0/3");
});

test.each([
  [true, "fresh"], [true, "restarted"], [true, "otherBot"], [true, "forgotten"],
  [false, "fresh"], ["memory-paused", "fresh"],
])("H114 records search separately from reflection with learning=%s in %s", async (learning, chat) => {
  const clock = fakeClock();
  const app = fakeApp(clock, { search: true, noReflection: true });
  const run = await learnRun({ scenario, clock, app, learning });
  const rows = run[chat];
  expect([rows.map(row => row.searched), rows[2].known, run.learned], `${learning} ${chat}`).toEqual([[false, false, true, false], true, []]);
});
