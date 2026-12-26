// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createAdvanceTracker, createEtaGate, createMonotonePercent, etaBelievable, etaMinutes, formatDone, formatElapsed, formatTotal, memorySpan, tweenStep } from "../shared/upgrade-wait.mjs";
import { UPGRADE_TEXT, createUpgradeScreen, upgradeView } from "./upgrade-screen.mjs";
import { memoryUpgradeBlockedSentence, statusFromHealth } from "./memory-upgrade-status.mjs";
import { sampleState } from "../shared/upgrade-contract.mjs";
import { GALAXY_PATHS } from "../shared/murage-lockup.mjs";
import { SPLASH_SCRIPT, STARTUP_STAGES, STARTUP_TEXT, UPGRADE_SIZE, createStartupSplash, pageLanguage, splashPage, startupLine, upgradeSize } from "./startup-splash.mjs";

const YEAR = 365.25 * 24 * 3600 * 1000;
const BANNED = /\b(database|validate[ds]?|validation|verify|verif\w*|integrity|repair\w*|fix\w*|corrupt\w*|broken|safe\w*|unsafe|safety)\b|—|\bdo not turn off\b/i;

test("totals are two significant figures in long notation, live counts three", () => {
  assert.equal(formatTotal(1_234_567, "en-US"), "1.2 million");
  assert.equal(formatTotal(48_000, "en-US"), "48,000");
  assert.equal(formatTotal(840, "en-US"), "840");
  assert.equal(formatTotal(4300, "en-US"), "4,300");
  assert.equal(formatDone(612_345, "en-US"), "612,000");
  assert.equal(formatDone(612_999, "en-US"), "613,000");
  assert.equal(formatElapsed(14_900, "en-US"), "14s");
  assert.match(formatElapsed(65_000, "en-US"), /1m.*5s/);
});

test("years of memory come from the oldest message; short histories drop the clause", () => {
  const now = Date.UTC(2026, 9, 12);
  assert.deepEqual(memorySpan(now - 8 * YEAR, now), { kind: "years", n: 8 });
  assert.deepEqual(memorySpan(now - 1.4 * YEAR, now), { kind: "year", n: 1 });
  assert.deepEqual(memorySpan(now - 0.4 * YEAR, now), { kind: "months", n: 4 });
  assert.equal(memorySpan(now - 20 * 24 * 3600 * 1000, now), null);
  assert.equal(memorySpan(null, now), null);
  assert.equal(memorySpan(now + 1000, now), null);
});

test("the time left is never seconds: under a minute, about a minute, minutes, then fives", () => {
  assert.deepEqual([0, 30_000, 59_000].map(etaMinutes), [0, 0, 0]);
  assert.deepEqual([60_000, 89_000].map(etaMinutes), [1, 1]);
  assert.deepEqual([90_000, 149_000].map(etaMinutes), [2, 2]);
  assert.deepEqual([200_000, 360_000, 600_000].map(etaMinutes), [3, 6, 10]);
  assert.deepEqual([14 * 60_000, 17 * 60_000, 40 * 60_000].map(etaMinutes), [15, 15, 40]);
  assert.equal(etaMinutes(null), null);
  assert.equal(etaMinutes(-1), null);
});

test("the estimate is believed only when steady, a tenth done and five seconds in", () => {
  assert.equal(etaBelievable({ stable: true, fraction: 0.2, elapsedMs: 6000 }), true);
  assert.equal(etaBelievable({ stable: false, fraction: 0.2, elapsedMs: 6000 }), false);
  assert.equal(etaBelievable({ stable: true, fraction: 0.05, elapsedMs: 6000 }), false);
  assert.equal(etaBelievable({ stable: true, fraction: 0.2, elapsedMs: 4000 }), false);
});

test("ETA hysteresis: a new figure must hold for two polls, may fall, and may rise only once per phase", () => {
  const gate = createEtaGate();
  const poll = (phase, minutes) => gate.update({ phase, etaMs: minutes === null ? null : minutes * 60_000 });
  assert.equal(poll("migrating", null).minutes, null, "nothing is said before an estimate exists");
  assert.equal(poll("migrating", 6).minutes, null, "one reading is not enough");
  assert.equal(poll("migrating", 6).minutes, 6);
  assert.equal(poll("migrating", 5).minutes, 6, "a blip down for one poll does not show");
  assert.equal(poll("migrating", 6).minutes, 6);
  assert.equal(poll("migrating", 5).minutes, 6);
  assert.equal(poll("migrating", 5).minutes, 5, "a figure that holds is shown, and a fall is free");
  assert.equal(poll("migrating", 9).minutes, 5);
  const rose = poll("migrating", 9);
  assert.equal(rose.minutes, 9, "one rise per phase");
  assert.equal(rose.slow, true, "the rise flips the wording to the slow one");
  poll("migrating", 14); const second = poll("migrating", 14);
  assert.equal(second.minutes, 9, "a second rise in the same phase is not shown");
  assert.equal(poll("migrating", null).minutes, null, "UX-05: a missing estimate withdraws the one on show");
  poll("copying", 14); const next = poll("copying", 14);
  assert.equal(next.minutes, 15, "a new phase may rise once more");
});

test("UX-05: the two readings that must agree are consecutive; a gap in between starts the count again", () => {
  const gate = createEtaGate();
  const poll = (minutes) => gate.update({ phase: "migrating", etaMs: minutes === null ? null : minutes * 60_000 });
  assert.equal(poll(6).minutes, null);
  assert.equal(poll(null).minutes, null);
  assert.equal(poll(6).minutes, null, "valid, none, valid is not two in a row");
  assert.equal(poll(6).minutes, 6);
  gate.reset();
  assert.equal(gate.shown(), null, "a wake or a new launch forgets what was shown");
  assert.equal(gate.slow(), false);
  assert.equal(poll(6).minutes, null);
});

test("UX-06: work counts as moving only while its figures change; a heartbeat alone does not", () => {
  const tracker = createAdvanceTracker(60_000);
  assert.equal(tracker.advancing(0), false);
  tracker.observe(["migrating", 1, 5, 0.2], 0);
  assert.equal(tracker.advancing(30_000), true);
  tracker.observe(["migrating", 1, 5, 0.2], 50_000);
  assert.equal(tracker.advancing(61_000), false, "the same figures again are a heartbeat, not progress");
  tracker.observe(["migrating", 2, 5, 0.4], 62_000);
  assert.equal(tracker.advancing(70_000), true);
});

test("the percent never goes backwards and is 100 only when the work is over", () => {
  const percent = createMonotonePercent();
  assert.deepEqual([0.1, 0.4, 0.3, 0.9, 0.2, 1].map(f => percent(f)), [10, 40, 40, 90, 90, 99]);
  assert.equal(percent(0.2, true), 100);
  assert.equal(percent(Number.NaN), 100);
});

test("a counter glides to the real value and never past it", () => {
  assert.equal(tweenStep(0, 1000, 0, 600), 0);
  assert.equal(tweenStep(0, 1000, 300, 600), 500);
  assert.equal(tweenStep(0, 1000, 600, 600), 1000);
  assert.equal(tweenStep(0, 1000, 5000, 600), 1000);
  assert.equal(tweenStep(900, 800, 100, 600), 800, "a lower real value is shown as it is");
});

const L1 = "a".repeat(64);
let seq = 0;
/** One reading of the note: the contract's state, parsed (what readMemoryUpgradeStatus gives the screen). */
const reading = (over = {}, extra = {}) => ({
  state: "upgrading", phase: "migrating", ...extra,
  upgrade: { ok: true, state: sampleState({ launch: L1, seq: ++seq, stage: "starting", phase: "migrating", overall: 0.2, complete: false, held: "unknown", capture: "unknown", recall: "unknown",
    counts: { exact: true, messages: 1_234_567, conversations: 48_123, memoryRecords: 5, firstMessageAt: Date.now() - 8.2 * YEAR }, step: { awakeElapsedMs: 9000, unit: "none" }, eta: { stable: false }, keepOpen: true, ...over }) },
});

// UPDATESCREEN-1027 (Sean, 24 Dec 2026, "I like A with progress"): one big sentence, one bar with the step and the percent, one quiet line. The
// sentence about how much the owner has, the message and byte counters, the seconds and "Do not disconnect" are gone from the window.
const QUIT = "Nothing is removed. If you quit, Murage continues next time.";
const QUIT_INDEX = "Nothing is removed. If you quit, this step starts over next time.";
/** What the owner reads: the big sentence, the step, the percent, the quiet line. */
const said = (v) => [v.title, v.line, v.percent, v.controls.quitNote];
const eta = (minutes, over = {}) => ({ eta: { stable: true, ms: minutes * 60_000 }, ...over });
/** The same reading twice: an estimate is shown once it has held for two. */
const twice = (screen, over, extra) => { screen.update(reading(over, extra)); return screen.update(reading(over, extra)); };

test("no honest time yet: the big sentence is the title, with the step, the percent and the quit line", () => {
  const view = createUpgradeScreen({ language: "en-US" }).update(reading());
  assert.equal(view.mode, "blocking");
  assert.deepEqual(said(view), ["Updating your memory", "Setting up the new memory format", 20, QUIT]);
  assert.equal(view.keepOpen, true);
  assert.equal(view.controls.minimize, "Minimize");
  assert.equal(view.controls.quit, "Quit Murage");
  assert.equal(view.aria, "20 percent done. Updating your memory.");
});

test("an honest time: it is the big sentence, and the step is named beside the percent", () => {
  const screen = createUpgradeScreen({ language: "en-US" });
  const view = twice(screen, eta(2, { overall: 0.62 }));
  assert.deepEqual(said(view), ["About 2 minutes left", "Updating your memory", 62, QUIT]);
  assert.equal(view.aria, "62 percent done. About 2 minutes left.");
  assert.deepEqual(said(twice(screen, eta(1, { overall: 0.8 }))).slice(0, 1), ["About a minute left"]);
  assert.deepEqual(said(twice(screen, eta(0.4, { overall: 0.91 }), { step: "committing" })), ["Under a minute left", "Writing the change", 91, QUIT]);
  assert.deepEqual(said(twice(createUpgradeScreen({ language: "en-US" }), eta(15, { phase: "copying", overall: 0.08 }))), ["About 15 minutes left", "Making a copy first", 8, QUIT]);
});

test("no honest percent: there is none in the view, and what is spoken has no number", () => {
  const view = createUpgradeScreen({ language: "en-US" }).update(reading({ overall: "unknown", phase: "checking" }));
  assert.deepEqual(said(view), ["Updating your memory", "Looking at what you have", null, QUIT]);
  assert.equal(view.aria, "Updating your memory. Looking at what you have.");
});

test("the one-time index: its quit line says it starts over, in every language, and no other step's does", () => {
  for (const language of Object.keys(UPGRADE_TEXT)) {
    const text = UPGRADE_TEXT[language];
    const screen = createUpgradeScreen({ language });
    assert.equal(screen.update(reading()).controls.quitNote, text["quit.note"], language);
    const index = screen.update(reading({ phase: "indexing", overall: "unknown" }));
    assert.equal(index.controls.quitNote, text["quit.note.indexing"], language);
    assert.equal(index.line, text["line.indexing"], language);
    assert.notEqual(text["quit.note"], text["quit.note.indexing"], language);
  }
  assert.equal(UPGRADE_TEXT.en["quit.note.indexing"], QUIT_INDEX);
});

test("a stalled one-time index keeps its own quit line", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  let view;
  for (; clock <= 90_000; clock += 10_000) view = screen.update(reading({ phase: "indexing", overall: "unknown" }));
  assert.deepEqual(said(view), ["Murage is still working", "Finishing a one-time step", null, QUIT_INDEX]);
});

test("a slow step: the time stays the big sentence and the step line says it takes longer; with no time the title is back", () => {
  const slow = { mode: "slow", percent: 62, indeterminate: false, keepOpen: true, phaseId: "migrating", slow: true, late: false, neutral: false };
  assert.deepEqual(said(upgradeView(UPGRADE_TEXT.en, "en", { ...slow, etaMinutes: 6 })), ["About 6 minutes left", "This step is taking a little longer", 62, QUIT]);
  assert.deepEqual(said(upgradeView(UPGRADE_TEXT.en, "en", { ...slow, etaMinutes: null })), ["Updating your memory", "This step is taking a little longer", 62, QUIT]);
});

test("UX-02: how much the owner has is not on this window, whether or not the counts are exact, and the 503 body is held to the same rule", () => {
  for (const over of [{}, { counts: { exact: false } }, { phase: "message-index", step: { awakeElapsedMs: 1, unit: "messages", done: 612_345, total: 1_234_567 } }]) {
    const view = createUpgradeScreen({ language: "en-US" }).update(reading(over));
    assert.doesNotMatch(JSON.stringify(view), /million|1\.2|48,|612/);
  }
  const fed = statusFromHealth({ upgrading: true, upgrade: { ...reading().upgrade.state, counts: { messages: 7, conversations: 1 } } });
  assert.equal(fed.upgrade.ok, false, "counts without exact:true are malformed, never carried");
});

test("nothing known yet: the counting state, with no percent", () => {
  const counting = createUpgradeScreen({ language: "en-US" }).update(reading({ counts: { exact: false }, phase: "unknown", overall: "unknown" }));
  assert.equal(counting.mode, "counting");
  assert.deepEqual(said(counting), ["Getting Murage ready", "Looking at what you have", null, QUIT]);
});

test("the percent in the view never goes back, even if a later reading is lower", () => {
  const screen = createUpgradeScreen({ language: "en-US" });
  const seen = [0.3, 0.5, 0.2, 0.9, 0.1].map(f => screen.update(reading({ overall: f }), null).percent);
  assert.deepEqual(seen, [30, 50, 50, 90, 90]);
});

test("a server that predates the contract, or sends junk, shows activity only and keeps the window open", () => {
  const screen = createUpgradeScreen({ language: "de-DE" });
  const view = screen.update({ state: "upgrading", phase: "migrating", upgrade: { ok: false, reason: "legacy" } }, 40);
  assert.equal(view.percent, null, "UX-03: no upgrade progress yet, so no percent");
  assert.equal(view.indeterminate, true);
  assert.equal(view.keepOpen, true);
  assert.equal(view.title, "Murage wird vorbereitet");
  const missing = createUpgradeScreen({ language: "en-US" });
  missing.update(reading({ overall: 0.5 }), null);
  const later = missing.update({ state: "upgrading", upgrade: { ok: false, reason: "missing:keepOpen" } }, null);
  assert.equal(later.percent, 50, "a reading that does not parse changes no figure");
  assert.equal(later.keepOpen, true);
});

test("r2-5: a missing keepOpen does not withdraw the minimize and taskbar state while blocking", () => {
  const screen = createUpgradeScreen({ language: "en-US" });
  assert.equal(screen.update(reading({ keepOpen: "unknown" }), null).keepOpen, true);
  assert.equal(createUpgradeScreen({ language: "en-US" }).update(reading({ keepOpen: false }), null).keepOpen, false, "false only on an explicit false");
});

test("the measured estimate replaces the stated one only when believable, and does not jump", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  const at = (ms, etaMin, awake, over = {}) => { clock = ms; return screen.update(reading({ overall: 0.3, eta: etaMin === null ? { stable: false } : { stable: true, ms: etaMin * 60_000 }, step: { awakeElapsedMs: awake, unit: "none" }, ...over }), null); };
  assert.equal(at(1000, 4, 1000).title, "Updating your memory", "too early to believe");
  assert.equal(at(7000, 4, 7000).title, "Updating your memory", "one reading");
  assert.equal(at(8000, 4, 8000).title, "About 4 minutes left");
  assert.equal(at(9000, 3, 9000).title, "About 4 minutes left", "a single lower reading is not shown");
  assert.equal(at(9500, null, 9500).title, "Updating your memory", "no estimate now: the one on show is withdrawn");
});

test("slow wording needs an expectation the work fell behind (r8, Fable r7 #6): minutes of moving work with no estimate shown are not 'longer than expected'; 'still working' when nothing moves", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  const step = (t, over) => { clock = t; return screen.update(reading({ overall: 0.5, ...over }), null); };
  step(0, {});
  // eleven minutes of readings every ten seconds with a changing figure: the work is moving and nothing was promised, so nothing is late
  let view;
  for (let t = 10_000; t <= 11 * 60_000; t += 10_000) view = step(t, { overall: 0.5 + t / 1e9 });
  assert.equal(view.mode, "blocking");
  assert.equal(view.title, "Updating your memory");
  assert.doesNotMatch(said(view).join(" "), /longer|stuck|slow computer|most/i, "UX-06: no comparison, and no expectation that was never stated");
  assert.doesNotMatch(said(view).join(" "), /will finish|it will/i, "UX-06: no promise to finish");
  // the same figures for over a minute: not the slow wording
  const still = createUpgradeScreen({ language: "en-US", now: () => clock });
  clock = 0; still.update(reading({ overall: 0.3 }), null);
  let held;
  for (let t = 10_000; t <= 5 * 60_000; t += 10_000) { clock = t; held = still.update(reading({ overall: 0.3, step: { awakeElapsedMs: t, unit: "none" } }), null); }
  assert.equal(held.mode, "blocking", "same figures for minutes: not the slow wording");
  assert.deepEqual(said(held), ["Murage is still working", "Setting up the new memory format", 30, QUIT]);
});

test("UX-06: sleeping does not count as waiting", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  screen.update(reading({ overall: 0.2 }), null);
  clock = 60_000; screen.suspend();
  clock = 60_000 + 3 * 3600_000; screen.wake();
  clock += 1000;
  const view = screen.update(reading({ overall: 0.25 }), null);
  assert.equal(view.mode, "blocking", "three hours asleep is not three hours of slowness");
});

test("r2-4: the elapsed clock is the producer's awake time, and a failed read after a long gap withdraws the time left", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  const eta = { stable: true, ms: 240_000 };
  for (let t = 0; t <= 12_000; t += 2000) { clock = t; screen.update(reading({ overall: 0.3, eta, step: { awakeElapsedMs: t + 6000, unit: "none" } }), null); }
  assert.match(screen.update(reading({ overall: 0.3, eta, step: { awakeElapsedMs: 18_000, unit: "none" } }), null).title, /^About 4 minutes left$/);
  clock += 10 * 60_000;
  const failed = screen.failed();
  assert.deepEqual(said(failed), ["Murage is still working", "Setting up the new memory format", null, QUIT]);
  assert.equal(failed.percent, null, "after ten minutes without a reading the line is neutral");
});

test("UX-06: the timeout and failure sentences are true after earlier stages finished, in every language", () => {
  for (const language of ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"]) {
    const timeout = memoryUpgradeBlockedSentence({ code: "MEMORY_MIGRATION_TIMEOUT" }, language, { logPath: "/x/server.log" });
    const failed = memoryUpgradeBlockedSentence({ code: "MEMORY_MIGRATION_FAILED" }, language);
    assert.match(timeout, /server\.log/);
    assert.doesNotMatch(timeout + failed, /as it was|starts over|von vorn|Nothing has been changed|nichts verändert|recommence|desde cero|从头|最初から|do zero|पहले जैसा|Alles ist so|Everything is as/i, language);
  }
  assert.match(memoryUpgradeBlockedSentence({ code: "MEMORY_MIGRATION_TIMEOUT" }, "en", { logPath: "/l" }), /carries on from the last step it finished/);
});

test("a copy whose file keeps growing is moving work, never 'still working'; one that stops growing is", () => {
  let clock = 0;
  const screen = createUpgradeScreen({ language: "en-US", now: () => clock });
  const copying = (copiedBytes) => { clock += 10_000; return screen.update(reading({ phase: "copying", overall: 0.08 }, { phase: "copying", copyBytes: 9e9 }), null, { copiedBytes }); };
  for (let n = 1; n <= 12; n++) assert.deepEqual(said(copying(n * 1e8)).slice(0, 2), ["Updating your memory", "Making a copy first"], `${n * 10} s`);
  let stopped;
  for (let n = 0; n < 8; n++) stopped = copying(12e8);
  assert.equal(stopped.title, "Murage is still working");
});

test("the last step of the migration says the change is being written", () => {
  const screen = createUpgradeScreen({ language: "en-US" });
  assert.equal(screen.update(reading({}, { step: "committing" }), null).line, "Writing the change");
  assert.equal(screen.update(reading({}, { step: "tables" }), null).line, "Setting up the new memory format");
});

test("finishing: the same window says Murage is opening, the bar reaches the end only when ready", () => {
  const screen = createUpgradeScreen({ language: "en-US" });
  screen.update(reading({ overall: 0.97 }), null);
  const listening = screen.finishing();
  assert.equal(listening.mode, "finishing");
  assert.equal(listening.title, "Opening Murage");
  assert.equal(listening.line, "Murage opens in a moment");
  assert.equal(listening.aria, "97 percent done. Opening Murage.");
  assert.equal(listening.percent, 97);
  assert.equal(listening.keepOpen, false);
  assert.equal(screen.finishing({ ready: true }).percent, 100);
  const unknown = createUpgradeScreen({ language: "en-US" });
  unknown.update(reading({ overall: "unknown" }));
  assert.equal(unknown.finishing().percent, null, "no figure was ever known: none is made up at the end");
});

test("no screen string, in any language, uses a banned word, an em dash, a price or an internal code", () => {
  const tables = Object.entries(UPGRADE_TEXT);
  assert.deepEqual(tables.map(([code]) => code), ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"]);
  const english = Object.keys(UPGRADE_TEXT.en).sort();
  for (const [code, table] of tables) {
    assert.deepEqual(Object.keys(table).sort(), english, `${code} has every key`);
    for (const [key, value] of Object.entries(table)) {
      assert.doesNotMatch(value, BANNED, `${code}.${key}`);
      assert.doesNotMatch(value, /composio|\$|price|MEMORY_|upgrade\.phase|\.db\b|output-index|schema/i, `${code}.${key}`);
      const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
      assert.deepEqual(names(value), names(UPGRADE_TEXT.en[key]), `${code}.${key} placeholders`);
    }
  }
  for (const language of ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"]) {
    for (const code of ["MEMORY_MIGRATION_DISK_SPACE", "MEMORY_SCHEMA_NEWER", "MEMORY_MIGRATION_FAILED", "MEMORY_MIGRATION_TIMEOUT"]) {
      assert.doesNotMatch(memoryUpgradeBlockedSentence({ code, shortBytes: 1048576 }, language, { logPath: "/x/server.log" }), /—|\bsafe|safely|safety|unsafe|composio|\$|price/i, `${language} ${code}`);
    }
  }
});

test("every view that can be produced passes the word ban, in every language", () => {
  for (const language of ["en-US", "de", "es", "fr", "hi", "ja", "pt-BR", "zh"]) {
    let clock = 0;
    const screen = createUpgradeScreen({ language, now: () => clock });
    const views = [];
    for (const [phase, extra] of [["checking", {}], ["copying", {}], ["migrating", {}], ["message-index", { step: { awakeElapsedMs: 1, unit: "messages", done: 5, total: 10 } }]]) {
      for (const t of [0, 9 * 60_000, 11 * 60_000]) { clock = t; views.push(screen.update(reading({ phase, eta: { stable: true, ms: 360_000 }, ...extra }, { phase }), null, { copiedBytes: 1e9 })); }
    }
    views.push(screen.failed(), screen.finishing(), screen.finishing({ ready: true }));
    for (const view of views) {
      if (!view) continue;
      assert.doesNotMatch([view.title, view.heading, view.line, view.aria, ...Object.values(view.controls)].join("\n"), BANNED, language);
    }
  }
});

// ---- the page the splash window runs
function fakePage({ reduced = false } = {}) {
  const els = new Map();
  const get = (id) => els.get(id) ?? (els.set(id, { id, textContent: "", style: {}, attrs: {}, cls: new Set(), handlers: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, addEventListener(name, fn) { this.handlers[name] = fn; }, click() { this.handlers.click?.(); }, classList: { toggle: (name, on) => { on ? els.get(id).cls.add(name) : els.get(id).cls.delete(name); } } }), els.get(id));
  let time = 0; const frames = []; const timers = []; let timeouts = [];
  const context = {
    document: { getElementById: get, body: { dataset: {} }, documentElement: { lang: "" }, title: "Murage" },
    window: { matchMedia: () => ({ matches: reduced }) }, matchMedia: () => ({ matches: reduced }),
    performance: { now: () => time }, requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval() {}, Intl,
    setTimeout: (fn, ms) => { timeouts.push({ fn, at: time + ms }); return timeouts.length; }, clearTimeout: () => { timeouts = []; },
  };
  context.window.__set = undefined;
  vm.runInNewContext(SPLASH_SCRIPT, context);
  return { get, set: (state) => context.window.__set(state), advance(ms) { time += ms; const todo = frames.splice(0); for (const fn of todo) fn(time); for (const fn of timers) fn(); }, due() { const now = timeouts.filter((t) => t.at <= time); timeouts = timeouts.filter((t) => t.at > time); for (const t of now) t.fn(); }, frames, timers, context };
}
const view = (extra = {}) => ({ kind: "upgrade", mode: "blocking", locale: "en-US", title: "About 2 minutes left", heading: "Updating your memory", line: "Checking", percent: 30, indeterminate: false, aria: "30 percent done.", ...extra });

test("the page: the big sentence, the step and the percent are written, and nothing counts or ticks", () => {
  for (const reduced of [false, true]) {
    const page = fakePage({ reduced });
    page.set(view({ elapsedMs: 14_000, counter: { kind: "text", text: "3 GB of 9 GB" }, lead: "You have 5 messages.", footer: "F" }));
    assert.equal(page.get("t").textContent, "About 2 minutes left");
    assert.equal(page.get("p").textContent, "Checking");
    assert.equal(page.get("pc").textContent, "30%");
    assert.equal(page.get("bar").style.width, "30%");
    page.advance(3000);
    for (const id of ["c", "e", "l", "f"]) assert.equal(page.get(id).textContent, "", `#${id} says nothing`);
    assert.equal(page.frames.length + page.timers.length, 0);
  }
});

test("the page: the percent is written the owner's way", () => {
  const written = (locale) => { const page = fakePage(); page.set(view({ locale, percent: 62 })); return page.get("pc").textContent.replace(/\s/g, " "); };
  assert.deepEqual(["en-US", "de-DE", "fr-FR", "hi-IN", "ja"].map(written), ["62%", "62 %", "62 %", "62%", "62%"]);
});

test("the page: with no percent the bar moves and no number is shown; with one that movement is gone", () => {
  const page = fakePage();
  page.set(view({ percent: null, indeterminate: true }));
  assert.equal(page.get("pc").textContent, "");
  assert.ok(page.get("pb").cls.has("act"));
  page.set(view({ percent: 30, indeterminate: true }));
  assert.equal(page.get("pc").textContent, "30%");
  assert.ok(!page.get("pb").cls.has("act"));
  page.set(view({ percent: null }));
  assert.equal(page.get("pc").textContent, "", "the figure is withdrawn");
  assert.equal(page.get("pb").attrs["aria-valuenow"], undefined, "for a screen reader too");
  assert.equal(page.get("bar").style.width, "30%", "what was reached is not taken back");
  assert.ok(page.get("pb").cls.has("act"));
});

test("the page: while a number stands something quiet moves over the bar, until the end; with reduced motion nothing does", () => {
  const page = fakePage();
  page.set(view({ percent: 42 }));
  assert.ok(page.get("pb").cls.has("on"), "a long step with a standing number still shows life");
  assert.ok(!page.get("pb").cls.has("act"), "and the bar is not dimmed: the number holds");
  page.set(view({ percent: null }));
  assert.ok(!page.get("pb").cls.has("on"), "with no number the other movement is there");
  page.set({ kind: "bar", pct: 100 });
  assert.ok(!page.get("pb").cls.has("on"), "nothing is left to wait for");
  for (const dark of [true, false]) {
    const css = html({ dark, mode: "update", language: "en" });
    assert.match(css, /body\[data-layout=upgrade\] \.bar\.on::after\{[^}]*animation:s /);
    assert.match(css.slice(css.indexOf("@media (prefers-reduced-motion:reduce)")), /body\[data-layout=upgrade\] \.bar\.on::after\{display:none\}/);
  }
});

test("the page: a figure below what the bar has reached is not written beside it; the number returns once it is passed", () => {
  const page = fakePage();
  page.set(view({ percent: 80 })); page.set(view({ percent: 20 }));
  assert.equal(page.get("bar").style.width, "80%");
  assert.equal(page.get("pc").textContent, "");
  assert.ok(page.get("pb").cls.has("act"));
  page.set(view({ percent: 85 }));
  assert.equal(page.get("pc").textContent, "85%");
  assert.ok(!page.get("pb").cls.has("act"));
});

test("the page: a copy that takes over the step line takes the old time and percent away", () => {
  const page = fakePage();
  page.set(view({ percent: 62 }));
  page.set({ kind: "stage", pct: null, line: "Making a copy first (42%)" });
  assert.equal(page.get("t").textContent, "Updating your memory");
  assert.equal(page.get("p").textContent, "Making a copy first (42%)");
  assert.equal(page.get("pc").textContent, "", "one number, not two that disagree");
});

test("the page: the mark is the shipped one, large and only on the upgrade window, and reduced motion moves nothing", () => {
  for (const dark of [true, false]) for (const mode of ["update", "tip", "first", undefined]) {
    const page = html({ dark, mode, language: "en" });
    const mark = /<svg class="big"[^>]*>.*?<\/svg>/.exec(page)?.[0] ?? "";
    for (const d of GALAXY_PATHS) assert.ok(mark.includes(d), "every line of the shipped mark");
    assert.match(mark, /aria-hidden="true"/);
    assert.match(page, /\.ctl,\.q,\.big\{display:none\}/, "hidden until an upgrade view is up");
    assert.match(page, /@media \(prefers-reduced-motion:reduce\)\{i,\.bar\.act::after\{animation:none\}\.bar b\{transition:none\}/);
    assert.match(page, /\.ctl button:focus-visible\{outline:2px solid/);
    assert.ok(page.indexOf('id="q"') < page.indexOf('id="min"') && page.indexOf('id="min"') < page.indexOf('id="quit"'), "what quitting does is read before the buttons");
  }
});

test("the upgrade window never asks for more room than its screen has", () => {
  assert.deepEqual(upgradeSize({ width: 1440, height: 875 }), { ...UPGRADE_SIZE });
  assert.deepEqual(upgradeSize({ width: 800, height: 432.6 }), { width: 480, height: 432 });
  assert.deepEqual(upgradeSize({ width: 400, height: 330 }), { width: 400, height: 330 });
  for (const unknown of [undefined, null, {}, { width: 0, height: Number.NaN }]) assert.deepEqual(upgradeSize(unknown), { ...UPGRADE_SIZE });
  const sizes = [];
  const BW = class {
    constructor() { this.webContents = { setWindowOpenHandler() {}, on() {}, executeJavaScript: () => Promise.resolve() }; }
    on() {} loadURL() { return Promise.resolve(); } setSize(...size) { sizes.push(size); } isDestroyed() { return false; } destroy() {}
  };
  for (const workArea of [() => ({ width: 800, height: 432 }), () => { throw new Error("no screen"); }]) {
    const splash = createStartupSplash({ BrowserWindow: BW, workArea });
    splash.set({ mode: "blocking", keepOpen: true });
    splash.close();
  }
  assert.deepEqual(sizes, [[480, 432], [480, 470]]);
});

test("the page: the spoken sentence changes at most every ten seconds, the bar text carries it", () => {
  const page = fakePage();
  page.set(view({ aria: "first" }));
  assert.equal(page.get("s").textContent, "first");
  page.advance(2000); page.set(view({ aria: "second" }));
  assert.equal(page.get("s").textContent, "first");
  page.advance(9000); page.set(view({ aria: "third" }));
  assert.equal(page.get("s").textContent, "third");
  assert.equal(page.get("pb").attrs["aria-valuetext"], "third");
  assert.equal(page.get("pb").attrs["aria-valuenow"], "30");
  page.set(view({ aria: "opening", mode: "finishing" }));
  assert.equal(page.get("s").textContent, "opening", "a change of state is spoken at once");
});

test("the page: a sentence that came too soon is spoken when the ten seconds are up, and the bar carries the new one at once", () => {
  const page = fakePage();
  const screen = createUpgradeScreen({ language: "en-US" });
  const show = (v) => page.set({ ...v, kind: "upgrade" });
  show(screen.update(reading())); page.advance(11_000);
  show(twice(screen, eta(2, { overall: 0.58 })));
  assert.equal(page.get("s").textContent, "58 percent done. About 2 minutes left.");
  page.advance(5000);
  show(screen.update(reading({ phase: "indexing", overall: "unknown" })));
  assert.equal(page.get("t").textContent, "Updating your memory");
  assert.equal(page.get("pb").attrs["aria-valuetext"], "58 percent done. Updating your memory.", "no old time on the bar");
  page.advance(4000); page.due();
  assert.equal(page.get("s").textContent, "58 percent done. About 2 minutes left.", "not before the ten seconds are up");
  page.advance(1500); page.due();
  assert.equal(page.get("s").textContent, "58 percent done. Updating your memory.", "the old time is not left standing, though no other view is sent");
});

test("the page: a number that is not shown is not spoken either", () => {
  const page = fakePage();
  const at = (overall) => ({ ...createUpgradeScreen({ language: "en-US" }).update(reading({ overall })), kind: "upgrade" });
  page.set(at(0.8));
  page.set(at(0.2));
  assert.equal(page.get("pc").textContent, "");
  assert.equal(page.get("pb").attrs["aria-valuetext"], "Updating your memory. Setting up the new memory format.");
  page.set({ kind: "stage", pct: null, line: "Making a copy first (42%)" });
  assert.equal(page.get("pb").attrs["aria-valuetext"], "Updating your memory. Making a copy first (42%).");
});

test("UX-03: start-up milestones are activity only; the bar then follows one high-water mark and never steps back", () => {
  const page = fakePage();
  page.set({ kind: "stage", pct: null, line: "Opening your conversations" });
  assert.equal(page.get("bar").style.width, "0%", "a milestone fills nothing");
  assert.ok(page.get("pb").cls.has("act"));
  assert.equal(page.get("pb").attrs["aria-valuenow"], undefined);
  assert.equal(page.get("p").textContent, "Opening your conversations");
  page.set(view({ percent: null, indeterminate: true }));
  assert.equal(page.get("bar").style.width, "0%", "upgrade has no progress yet: still no percent");
  page.set(view({ percent: 5 })); assert.equal(page.get("bar").style.width, "5%");
  page.set(view({ percent: 40 })); page.set(view({ percent: 12 }));
  assert.equal(page.get("bar").style.width, "40%");
  page.set({ kind: "bar", pct: 100 });
  assert.equal(page.get("bar").style.width, "100%");
  assert.ok(!page.get("pb").cls.has("act"));
});

test("UX-09: the window document takes the language of the words on it", () => {
  const page = fakePage();
  page.set(view({ locale: "ja-JP" }));
  assert.equal(page.context.document.documentElement.lang, "ja-JP");
});

test("UX-07: the page has visible Minimize and Quit controls and says what quitting does before it can be pressed", () => {
  const page = fakePage();
  page.set(view({ controls: { minimize: "Minimize", quit: "Quit Murage", quitNote: QUIT } }));
  assert.equal(page.get("min").textContent, "Minimize");
  assert.equal(page.get("quit").textContent, "Quit Murage");
  assert.equal(page.get("q").textContent, QUIT);
  page.get("min").click();
  assert.match(page.context.document.title, /^murage-splash:minimize:\d+$/);
  page.get("quit").click();
  assert.match(page.context.document.title, /^murage-splash:quit:\d+$/);
});

test("the page: stage and bar messages move the bar without touching the upgrade text", () => {
  const page = fakePage();
  page.set(view());
  page.set({ kind: "bar", pct: 100 });
  assert.equal(page.get("bar").style.width, "100%");
  assert.equal(page.get("pc").textContent, "100%");
  assert.equal(page.get("t").textContent, "About 2 minutes left");
});

test("the window: one window for the start and the upgrade; it grows, becomes minimizable, quits when closed and ignores stage text while upgrading", () => {
  const log = { js: [], urls: [], calls: [] };
  let onClose;
  const BW = class {
    constructor() { this.webContents = { setWindowOpenHandler() {}, on() {}, executeJavaScript: (code) => { log.js.push(code); return Promise.resolve(); } }; }
    on(name, fn) { if (name === "close") onClose = fn; }
    loadURL(url) { log.urls.push(url); return Promise.resolve(); }
    setSize(w, h) { log.calls.push(["size", w, h]); } center() { log.calls.push(["center"]); }
    setMinimizable(v) { log.calls.push(["minimizable", v]); } setSkipTaskbar(v) { log.calls.push(["skipTaskbar", v]); }
    isDestroyed() { return false; } destroy() {}
  };
  let quit = 0;
  const splash = createStartupSplash({ BrowserWindow: BW, onUserClose: () => { quit++; } });
  onClose(); assert.equal(quit, 0, "closing the plain splash is not a quit");
  splash.set({ mode: "blocking", keepOpen: true, title: "x" });
  assert.deepEqual(log.calls.filter(c => c[0] === "size"), [["size", 480, 470]]);
  assert.deepEqual(log.calls.filter(c => c[0] === "minimizable").at(-1), ["minimizable", true]);
  assert.deepEqual(log.calls.filter(c => c[0] === "skipTaskbar").at(-1), ["skipTaskbar", false]);
  assert.equal(splash.stage("module.loaded"), true);
  assert.doesNotMatch(log.js.at(-1), /"kind":"stage"/, "the stage message does not overwrite the upgrade text");
  splash.stage("ready");
  assert.match(log.js.at(-1), /"kind":"bar","pct":100/);
  onClose(); assert.equal(quit, 1, "closing the window while the upgrade is up quits");
  assert.equal(log.urls.length, 1, "the page is loaded once");
  splash.close();
});

test("UX-07: the page's controls reach the shell through the title: minimize minimizes, quit quits, anything else is ignored", () => {
  const titles = {};
  let minimized = 0, quit = 0;
  const BW = class {
    constructor() { this.webContents = { setWindowOpenHandler() {}, on: (name, fn) => { titles[name] = fn; }, executeJavaScript: () => Promise.resolve() }; }
    on() {} loadURL() { return Promise.resolve(); } setSize() {} center() {} setMinimizable() {} setSkipTaskbar() {}
    minimize() { minimized++; } isDestroyed() { return false; } destroy() {}
  };
  const splash = createStartupSplash({ BrowserWindow: BW, onUserClose: () => { quit++; } });
  let prevented = 0; const event = { preventDefault() { prevented++; } };
  titles["page-title-updated"](event, "murage-splash:quit:1");
  assert.equal(quit, 0, "before the upgrade view is up there is nothing to quit from");
  splash.set({ mode: "blocking", keepOpen: true });
  titles["page-title-updated"](event, "murage-splash:minimize:2");
  assert.equal(minimized, 1);
  titles["page-title-updated"](event, "murage-splash:quit:3");
  assert.equal(quit, 1);
  titles["page-title-updated"](event, "Something else");
  titles["page-title-updated"](event, "murage-splash:format:4");
  assert.deepEqual([minimized, quit], [1, 1]);
  assert.equal(prevented, 3, "the window title never really changes");
});

// ---- r2 #8 / UX-08: the first paint speaks the owner's language
const html = (options) => decodeURIComponent(splashPage(options).split(",").slice(1).join(","));
test("r2-8: the first paint of every language has the note and the first line in that language, and the page lang is set", () => {
  const english = new Set([STARTUP_TEXT.en.first, STARTUP_TEXT.en.note, ...STARTUP_TEXT.en.lines]);
  for (const [language, code] of [["en-US", "en"], ["de-DE", "de"], ["es", "es"], ["fr-FR", "fr"], ["hi-IN", "hi"], ["ja", "ja"], ["pt-BR", "pt"], ["zh-CN", "zh"]]) {
    const page = html({ language, note: true });
    assert.match(page, new RegExp(`<html lang="${language}"`), language);
    assert.ok(page.includes(STARTUP_TEXT[code].note), `${language} note`);
    assert.ok(page.includes(STARTUP_TEXT[code].first), `${language} first line`);
    if (code !== "en") for (const text of english) assert.ok(!page.includes(`>${text}<`), `${language} has no English "${text}"`);
    for (const stage of Object.values(STARTUP_STAGES)) assert.ok(STARTUP_TEXT[code].lines.includes(startupLine(language, stage.line)), `${language} ${stage.line}`);
  }
  assert.equal(pageLanguage("sv-SE"), "sv-SE");
  assert.equal(pageLanguage("<script>"), "en", "a malformed tag never reaches the page");
});

test("r2-8: the startup text tables are complete, plain, and say nothing the copy rules ban", () => {
  assert.deepEqual(Object.keys(STARTUP_TEXT), ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"]);
  for (const [code, table] of Object.entries(STARTUP_TEXT)) {
    assert.equal(table.lines.length, 4, code);
    for (const text of [table.first, table.note, ...table.lines]) assert.doesNotMatch(text, BANNED, `${code}: ${text}`);
  }
});

test("r2-8: with no note requested the page has none, and an upgrade view replaces a note that was there", () => {
  assert.doesNotMatch(html({ language: "de", note: false }), /Der erste Start/);
  const page = fakePage();
  page.get("n").textContent = "First start after an update takes a little longer";
  page.set(view({ locale: "de-DE" }));
  assert.equal(page.get("n").textContent, "", "the note is replaced by the upgrade's own words");
  assert.equal(page.context.document.documentElement.lang, "de-DE");
});
