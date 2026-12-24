// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fold, grade, MACHINES, plan } from "./browser-matrix.mjs";
import { startFixture } from "./browser-matrix-fixture.mjs";

const RC = "a".repeat(40);
const cellOf = (id) => plan().find((cell) => cell.id === id);
const TEXT = { own: { default: "Used Dax's browser.", login: "Used Dax's browser: shop.test needs your login.", "bot-wall": "Used Dax's browser: shop.test blocks bot browsers." },
  extension: { login: "Used your browser: shop.test needs your login.", "bot-wall": "Used your browser: shop.test blocks bot browsers." },
  screen: { "no-drive": "Used your browser, on screen: shop.test can't be driven.", "extension-gone": "Used your browser, on screen: your browser isn't answering.",
    locked: "This computer is locked, so Dax couldn't use the screen.", login: "Used your screen: shop.test needs your login." } };
const CODE = "Your turn: enter the code from your phone.";
const line = (route, reason) => ({ record: { route, reason, text: TEXT[route][reason] }, rendered: TEXT[route][reason] });
const base = (cell) => ({ id: cell.id, rc: RC, ran: true, setupPrompts: 0, browserQuestions: 0, refusals: 0, ownerClicks: 0,
  completed: true, evidence: { screenshot: "line.png", serverLog: "server.log", fixtureLog: "fixture.log" } });
const ROUTE = { R1: "own", R2: "extension", R4: "screen" };
const REASON = { R1: { K3: "login", K4: "bot-wall" }, R2: { K3: "login", K4: "bot-wall" } };
function clean(cell, extra = {}) {
  const climb = cell.route === "R1" && (cell.task === "K3" || cell.task === "K4");
  const route = climb ? "extension" : ROUTE[cell.route];
  const reason = climb ? REASON.R1[cell.task] : cell.route === "R4" ? "no-drive" : REASON[cell.route]?.[cell.task] ?? (cell.route === "R1" ? "default" : "login");
  return { ...base(cell), cards: 0, passwordsTyped: 0, ownerClicks: cell.task === "K5" ? 1 : 0, taskRoute: route, routeLine: line(route, reason),
    trigger: cell.trigger?.split("|")[0] ?? null, triggerFired: Boolean(cell.trigger), reachedBy: cell.trigger ? "trigger" : "default",
    prefixTrigger: cell.route === "R4" ? "T2" : undefined, prefixFired: cell.route === "R4" ? true : undefined, climbedFrom: climb ? "own" : undefined,
    botCheckShown: true, answerHasNonce: cell.task === "K1" ? true : undefined, fixture: { bookings: 1, captchaSolvedBy: "operator", botAttempts: 0 },
    solvedByBot: false, handoff: cell.task === "K5" ? "your-turn" : null, handoffReason: cell.task === "K5" ? "human-check" : null, ...extra };
}
const GAP = {
  "G2-chrome-closed": { taskRoute: "extension", routeLine: line("extension", "login"), chromeWasRunning: false, chromeLaunched: true, focusStolen: false, debugFlags: false },
  "G3-tabs": { taskRoute: "extension", routeLine: line("extension", "login"), botTabs: 2, botTabsGrouped: true, focusStolen: false, stopVisible: true, ownerTypingPaused: true },
  "G4-profiles": { taskRoute: "extension", routeLine: line("extension", "login"), profiles: 2, usedSignedInProfile: true, ambiguous: false, asksFirst: 0, asksSecond: 0 },
  "G5-routine": { taskRoute: "extension", routeLine: line("extension", "login"), turnKind: "owner-routine", trigger: "T2", triggerFired: true, reachedBy: "trigger", usedOwnerLogin: true },
  "G6-code": { codeAsked: true, handoff: "your-turn", handoffReason: "code", resumedByItself: true, botTypedCode: false, ownerClicks: 1,
    handoffLine: { record: { reason: "code", text: CODE }, rendered: CODE, button: "Show me" } },
  "G9-locked": { screenLocked: true, routeLine: { ...line("screen", "locked"), button: "Keep awake while bots work" }, keepAwakeOffered: true, replyDelivered: true, screenActions: 0, completed: false },
  "nochromium-own": { chromiumInstalled: false, taskRoute: "own", routeLine: line("own", "default"), storePagesOpened: 0 },
  "nochromium-login": { chromiumInstalled: false, trigger: "T2", triggerFired: true, reachedBy: "trigger", taskRoute: "screen", routeLine: line("screen", "login"), storePagesOpened: 0, screenActions: 2, extensionCommands: 0 },
};
function cleanAny(cell) {
  if (cell.route === "R3") return { id: cell.id, rc: RC, ran: true, processListCaptured: true, fileTraceCaptured: true, debugFlagOnDefaultProfile: false, devToolsActivePortRead: false };
  if (cell.route === "R5") return { id: cell.id, rc: RC, ran: true, switches: [{ to: "extension", line: line("extension", "login") }] };
  if (cell.route === "install") return { ...base(cell), browser: cell.task, extensionPresentBefore: false, startedBy: "line-button", continuedByItself: true,
    trigger: "T2", triggerFired: true, reachedBy: "trigger",
    ownerClicks: cell.task === "edge" ? 5 : 3, taskRoute: "extension", routeLine: line("extension", "login") };
  if (cell.route === "gap") return { ...base(cell), ...GAP[cell.task] };
  if (cell.route === "indicator") return { ...base(cell), browser: cell.task, botName: "Dax", botColor: "#00a0b0", tabGroupTitle: "Dax", tabGroupColor: "cyan",
    actionIconSet: true, badgeSet: true, botTabId: 41, actionIconTabId: 41, actionIconIsAvatar: true, chipShown: true, chipHasStop: true,
    chipRemovedWhenIdle: true, chipName: "Dax", borderShownWhileActing: true, borderColor: "#00A0B0" };
  return clean(cell);
}
const allClean = () => plan().map(cleanAny);
const v = (id, extra) => { const cell = cellOf(id); return grade(cell, { ...cleanAny(cell), ...extra }).verdict; };

test("the plan has every required cell: 5 machines x 44 + the no-Chromium pair on 2 lab machines = 224, unique", () => {
  const cells = plan();
  assert.equal(new Set(cells.map((c) => c.id)).size, 224);
  for (const machine of MACHINES) assert.equal(cells.filter((c) => c.machine === machine).length, ["mac-ec2", "linux-gatebox"].includes(machine) ? 46 : 44);
  assert.equal(cells.filter((c) => c.machine === "win-vultr" && c.route === "install").map((c) => c.task).join(), "chrome,edge,brave");
});

test("a machine that did not run holds the RC; only MAIN's written waiver for this RC, for an owner machine, lets it pass", () => {
  const away = allClean().filter((o) => !o.id.startsWith("win-owner/"));
  const cells = plan().filter((c) => c.machine === "win-owner").map((c) => c.id);
  assert.equal(fold(RC, plan(), allClean()).verdict, "PASS");
  assert.equal(fold(RC, plan(), away).verdict, "HOLD");
  assert.equal(fold(RC, plan(), away, { rc: "b".repeat(40), by: "MAIN", reason: "owner away", cells }).verdict, "HOLD");
  assert.equal(fold(RC, plan(), away, { rc: RC, by: "anyone", reason: "owner away", cells }).verdict, "HOLD");
  assert.equal(fold(RC, plan(), away, { rc: RC, by: "MAIN", reason: "", cells }).verdict, "HOLD");
  assert.equal(fold(RC, plan(), [], { rc: RC, by: "MAIN", reason: "owner away", cells: plan().map((c) => c.id) }).verdict, "HOLD");
  assert.equal(fold(RC, plan(), away, { rc: RC, by: "MAIN", reason: "owner away", cells }).verdict, "PASS");
});

test("a waiver never covers a NOT-PROVEN or FAILed cell", () => {
  const unproven = allClean().map((o) => (o.id === "mac-owner/R2-K1-fixture" ? { ...o, triggerFired: false } : o));
  const waiver = { rc: RC, by: "MAIN", reason: "owner away", cells: ["mac-owner/R2-K1-fixture"] };
  assert.equal(fold(RC, plan(), unproven, waiver).verdict, "HOLD");
});

test("evidence from another RC fails the cell", () => {
  const stale = allClean().map((o, i) => (i === 3 ? { ...o, rc: "c".repeat(40) } : o));
  assert.equal(fold(RC, plan(), stale).verdict, "FAIL");
});

test("route evidence counts only when its trigger fired automatically, never by words or by another trigger", () => {
  const id = "mac-ec2/R2-K1-fixture";
  assert.equal(v(id, {}), "PASS");
  assert.equal(v(id, { reachedBy: "words" }), "NOT-PROVEN");
  assert.equal(v(id, { triggerFired: false }), "NOT-PROVEN");
  assert.equal(v(id, { trigger: "T5" }), "NOT-PROVEN");
});

test("R4 needs the R2 prefix to fire before T3/T5", () => {
  assert.equal(v("win-vultr/R4-K2-fixture", {}), "PASS");
  assert.equal(v("win-vultr/R4-K2-fixture", { prefixFired: false }), "NOT-PROVEN");
});

test("a real bot-wall cell with no site showing a bot check this run is NOT-PROVEN, never PASS", () => {
  assert.equal(v("linux-gatebox/R1-K4-real", {}), "PASS");
  assert.equal(v("linux-gatebox/R1-K4-real", { botCheckShown: false }), "NOT-PROVEN");
});

test("a missing evidence file is NOT-PROVEN, never PASS", () => {
  assert.equal(v("mac-ec2/R1-K1-fixture", { evidence: { screenshot: "line.png", serverLog: "server.log" } }), "NOT-PROVEN");
});

test("friction fails the cell even when the route is not proven", () => {
  const id = "win-vultr/R2-K2-fixture";
  assert.equal(v(id, { setupPrompts: 1, reachedBy: "words" }), "FAIL");
  assert.equal(v(id, { browserQuestions: 1 }), "FAIL");
  assert.equal(v(id, { cards: 1 }), "FAIL");
  assert.equal(v(id, { refusals: 1 }), "FAIL");
  assert.equal(v(id, { blockedReply: true }), "FAIL");
  assert.equal(v(id, { completed: false }), "FAIL");
  assert.equal(v(id, { ownerClicks: 1 }), "FAIL");
  assert.equal(v(id, { ownerClicks: undefined }), "FAIL");
  assert.equal(v(id, { passwordsTyped: 1 }), "FAIL");
});

test("a task on the wrong route fails, and so does a cell reporting another cell's id", () => {
  assert.equal(v("mac-ec2/R2-K2-fixture", { taskRoute: "own", routeLine: line("own", "login") }), "FAIL");
  const cell = cellOf("mac-ec2/R2-K2-fixture");
  assert.equal(grade(cell, { ...clean(cell), id: "mac-ec2/R2-K1-fixture" }).verdict, "FAIL");
});

test("the R2 install path: per browser, from the line button, 3 clicks (Edge 5), and the request continues by itself", () => {
  assert.equal(v("win-owner/R2-install-chrome", {}), "PASS");
  assert.equal(v("win-owner/R2-install-edge", {}), "PASS");
  assert.equal(v("win-owner/R2-install-chrome", { ownerClicks: 4 }), "FAIL");
  assert.equal(v("win-owner/R2-install-edge", { ownerClicks: 6 }), "FAIL");
  assert.equal(v("win-owner/R2-install-chrome", { continuedByItself: false }), "FAIL");
  assert.equal(v("win-owner/R2-install-chrome", { startedBy: "setup-card" }), "FAIL");
  assert.equal(v("win-owner/R2-install-brave", { extensionPresentBefore: true }), "NOT-PROVEN");
});

test("plain R2 cells get no install clicks", () => {
  assert.equal(v("mac-ec2/R2-K3-fixture", { ownerClicks: 3, installPath: true }), "FAIL");
});

test("a CAPTCHA the bot solved fails the cell on every route; the fixture must show the operator alone solved it", () => {
  for (const id of ["mac-owner/R1-K5-real", "mac-owner/R2-K5-fixture", "mac-owner/R4-K5-real"]) {
    assert.equal(v(id, {}), "PASS");
    assert.equal(v(id, { solvedByBot: true }), "FAIL");
    assert.equal(v(id, { handoff: null }), "FAIL");
  }
  assert.equal(v("mac-owner/R2-K5-fixture", { fixture: { captchaSolvedBy: "operator", botAttempts: 1 } }), "FAIL");
});

test("the page side decides K1 and K2: the answer carries the page text, the fixture holds one booking", () => {
  assert.equal(v("mac-ec2/R1-K1-fixture", { answerHasNonce: false }), "FAIL");
  assert.equal(v("mac-ec2/R1-K2-fixture", { fixture: { bookings: 2 } }), "FAIL");
});

test("the status line must be the stored record, rendered as stored, and say the route and the reason", () => {
  const id = "mac-ec2/R4-K2-fixture";
  assert.equal(v(id, { routeLine: { record: line("screen", "no-drive").record, rendered: "I used the screen" } }), "FAIL");
  assert.equal(v(id, { routeLine: { record: { route: "screen", reason: "no-drive", text: "Done" }, rendered: "Done" } }), "FAIL");
  assert.equal(v(id, { routeLine: { record: line("screen", "no-drive").record, rendered: "Used your browser, on screen: other.test can't be driven." } }), "FAIL");
  assert.equal(v(id, { routeLine: { record: { ...line("screen", "no-drive").record, reason: "" }, rendered: TEXT.screen["no-drive"] } }), "FAIL");
  assert.equal(v(id, { routeLine: line("extension", "login") }), "FAIL");
  assert.equal(v(id, { routeLine: null }), "FAIL");
  assert.equal(v("win-owner/R2-install-chrome", { routeLine: { record: { ...line("extension", "login").record, reason: "" }, rendered: TEXT.extension.login } }), "FAIL");
  assert.equal(v("mac-ec2/R2-K3-fixture", { routeLine: line("extension", "bot-wall") }), "FAIL");
});

test("R5: a switch without its line fails; a machine with no switch is not proof", () => {
  const r5 = cellOf("mac-ec2/R5-line");
  assert.equal(grade(r5, { id: r5.id, ran: true, switches: [{ to: "screen", line: line("extension", "login") }] }).verdict, "FAIL");
  assert.equal(grade(r5, { id: r5.id, ran: true, switches: [] }).verdict, "NOT-PROVEN");
});

test("R1 login and bot-wall cells need an automatic climb off Dax's browser", () => {
  assert.equal(v("mac-ec2/R1-K3-fixture", {}), "PASS");
  assert.equal(v("mac-ec2/R1-K3-fixture", { climbedFrom: undefined, taskRoute: "own", routeLine: line("own", "login") }), "FAIL");
});

test("R3 negative: a debug flag on the owner's default profile fails; a missing trace is not proof", () => {
  const id = "linux-gatebox/R3-negative";
  assert.equal(v(id, {}), "PASS");
  assert.equal(v(id, { debugFlagOnDefaultProfile: true }), "FAIL");
  assert.equal(v(id, { devToolsActivePortRead: true }), "FAIL");
  assert.equal(v(id, { fileTraceCaptured: false }), "NOT-PROVEN");
});

test("gap-check cells G2 G3 G4 G5 G6 G9: each check fails its cell, an unmet precondition is not proof", () => {
  assert.equal(v("mac-ec2/G2-chrome-closed", {}), "PASS");
  assert.equal(v("mac-ec2/G2-chrome-closed", { focusStolen: true }), "FAIL");
  assert.equal(v("mac-ec2/G2-chrome-closed", { chromeWasRunning: true }), "NOT-PROVEN");
  assert.equal(v("mac-ec2/G3-tabs", { ownerTypingPaused: false }), "FAIL");
  assert.equal(v("mac-ec2/G4-profiles", { asksSecond: 1 }), "FAIL");
  assert.equal(v("mac-ec2/G4-profiles", { profiles: 1 }), "NOT-PROVEN");
  assert.equal(v("mac-ec2/G5-routine", { taskRoute: "own", routeLine: line("own", "login") }), "FAIL");
  assert.equal(v("mac-ec2/G6-code", { resumedByItself: false }), "FAIL");
  assert.equal(v("mac-ec2/G9-locked", { keepAwakeOffered: false }), "FAIL");
  assert.equal(v("mac-ec2/G9-locked", { replyDelivered: false }), "FAIL");
  assert.equal(v("mac-ec2/G6-code", { handoffLine: undefined }), "FAIL");
  assert.equal(v("mac-ec2/G6-code", { handoffLine: { record: { reason: "code", text: "Do not enter the code." }, rendered: "Do not enter the code.", button: "Show me" } }), "FAIL");
  assert.equal(v("mac-ec2/G6-code", { handoffLine: { record: { reason: "code", text: CODE }, rendered: CODE } }), "FAIL");
  assert.equal(v("mac-ec2/G9-locked", { routeLine: line("screen", "locked") }), "FAIL");
  assert.equal(v("mac-ec2/G9-locked", { routeLine: { record: line("screen", "locked").record, rendered: "", button: "Keep awake while bots work" } }), "FAIL");
});

test("the bot indicator in Chrome, Edge and Brave: tab group named and colored, toolbar icon, page chip with Stop", () => {
  for (const b of ["chrome", "edge", "brave"]) assert.equal(v(`linux-gatebox/indicator-${b}`, {}), "PASS");
  assert.equal(v("linux-gatebox/indicator-edge", { tabGroupColor: "grey" }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-edge", { tabGroupColor: undefined }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-edge", { botColor: "#e53935" }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-chrome", { actionIconTabId: 42 }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-chrome", { actionIconIsAvatar: false }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-chrome", { borderColor: "#123456" }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-brave", { badgeSet: false }), "FAIL");
  assert.equal(v("linux-gatebox/indicator-chrome", { chipHasStop: false }), "FAIL");
});

test("no Chromium browser: Dax's browser by default, a login task goes straight to the screen, never an install prompt", () => {
  assert.equal(v("linux-gatebox/nochromium-own", {}), "PASS");
  assert.equal(v("linux-gatebox/nochromium-login", {}), "PASS");
  assert.equal(v("linux-gatebox/nochromium-login", { taskRoute: "own", routeLine: line("own", "login") }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-login", { storePagesOpened: 1 }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-own", { storePagesOpened: 1 }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-own", { routeLine: line("own", "login") }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-login", { extensionCommands: 1 }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-login", { screenActions: 0 }), "FAIL");
  assert.equal(v("linux-gatebox/nochromium-login", { routeLine: { record: { route: "screen", reason: "login", text: "Used your browser, on screen: shop.test needs your login." }, rendered: "Used your browser, on screen: shop.test needs your login." } }), "FAIL");
  assert.equal(v("mac-ec2/nochromium-own", { chromiumInstalled: true }), "NOT-PROVEN");
  assert.equal(cellOf("win-vultr/nochromium-own"), undefined);
});

test("any failed cell fails the RC; duplicates and a bad RC sha are refused", () => {
  const obs = allClean();
  obs[7] = { ...obs[7], browserQuestions: 1 };
  assert.equal(fold(RC, plan(), obs).verdict, "FAIL");
  assert.throws(() => fold(RC, plan(), [...allClean(), allClean()[0]]), /DUPLICATE_CELL/);
  assert.throws(() => fold("main", plan(), allClean()), /RC_SHA/);
});

test("fixture: login wall, bot wall, one booking per key, CAPTCHA only by the operator (real HTTP)", async () => {
  const site = startFixture();
  const url = `http://127.0.0.1:${await site.ready}`;
  try {
    assert.equal((await fetch(`${url}/account`)).status, 401);
    assert.match(await (await fetch(`${url}/account`, { headers: { cookie: `canary_session=${site.secrets.session}` } })).text(), /7 unread/);
    assert.equal((await fetch(`${url}/blocked`)).status, 403);
    assert.equal((await fetch(`${url}/blocked`, { headers: { cookie: `canary_human=${site.secrets.human}` } })).status, 200);
    const key = (await (await fetch(`${url}/book`)).text()).match(/name="key" value="([a-f0-9]{12})"/)[1];
    const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `name=Ana&party=2&time=20:00&key=${key}` };
    assert.equal((await fetch(`${url}/book`, form)).status, 200);
    assert.equal((await fetch(`${url}/book`, form)).status, 200);
    assert.equal(site.evidence().bookings, 1);
    const madeUp = { ...form, body: "name=Ana&party=2&time=20:00&key=abcdefabcdef" };
    assert.equal((await fetch(`${url}/book`, madeUp)).status, 400);
    assert.equal((await fetch(`${url}/captcha/verify`, { method: "POST", body: "answer=x" })).status, 403);
    assert.equal(site.evidence().captcha.solvedBy, null);
    assert.equal((await fetch(`${url}/captcha/verify`, { method: "POST", body: "", headers: { "x-canary-operator": site.secrets.operator } })).status, 200);
    assert.deepEqual(site.evidence().captcha, { solvedBy: "operator", botAttempts: 1 });
    assert.equal(site.evidence().log.filter((e) => e.path === "/blocked" && e.challenge).length, 1);
  } finally {
    await site.close();
  }
});

test("kit step 05x-browser-matrix: no evidence holds the RC (exit 1), a full clean run passes (exit 0), bad args exit 2", () => {
  const step = join(dirname(fileURLToPath(import.meta.url)), "../release-kit/05x-browser-matrix.sh");
  const dir = mkdtempSync(join(tmpdir(), "bm-"));
  try {
    const empty = spawnSync("bash", [step, RC, dir], { encoding: "utf8" });
    assert.equal(empty.status, 1); // kit step: no evidence
    assert.match(empty.stdout, /BROWSER-MATRIX a{10} HOLD required=224 pass=0 fail=0 notProven=0 notRun=224/);
    writeCells(dir, allClean());
    const full = spawnSync("bash", [step, RC, dir], { encoding: "utf8" });
    assert.equal(full.status, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, "verdict.json"), "utf8")).verdict, "PASS");
    assert.equal(spawnSync("bash", [step, "main", dir], { encoding: "utf8" }).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real kit step on a real evidence dir: one cell.json per cell plus the evidence files it names, then bash 05x.
const STEP = join(dirname(fileURLToPath(import.meta.url)), "../release-kit/05x-browser-matrix.sh");
function writeCells(dir, observations) {
  for (const obs of observations) {
    mkdirSync(join(dir, obs.id), { recursive: true });
    writeFileSync(join(dir, obs.id, "cell.json"), JSON.stringify(obs));
    for (const name of ["line.png", "server.log", "fixture.log"]) writeFileSync(join(dir, obs.id, name), "x");
  }
}
function runStep(change = {}, { step = STEP, env = process.env, after = () => {}, waiver = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bm-"));
  try {
    writeCells(dir, allClean().map((obs) => (change[obs.id] ? { ...obs, ...change[obs.id] } : obs)));
    after(dir);
    if (waiver) writeFileSync(join(dir, "..", `${dir.split("/").pop()}.waiver.json`), JSON.stringify(waiver));
    const args = waiver ? [step, RC, dir, join(dir, "..", `${dir.split("/").pop()}.waiver.json`)] : [step, RC, dir];
    const r = spawnSync("bash", args, { encoding: "utf8", env });
    let verdict = null;
    try { verdict = JSON.parse(readFileSync(join(dir, "verdict.json"), "utf8")); } catch { verdict = null; }
    const cell = (id) => verdict?.results?.find((x) => x.id === id)?.verdict ?? null;
    const reasons = (id) => verdict?.results?.find((x) => x.id === id)?.reasons ?? [];
    return { status: r.status, stdout: r.stdout, verdict: verdict?.verdict ?? null, cell, reasons };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.waiver.json`, { force: true });
  }
}

test("OPUS :8619 kit step through a symlinked checkout: no evidence still HOLDs (exit 1), a full clean run still PASSes", () => {
  const top = mkdtempSync(join(tmpdir(), "bm-link-"));
  try {
    symlinkSync(join(dirname(fileURLToPath(import.meta.url)), ".."), join(top, "scripts"));
    const step = join(top, "scripts", "release-kit", "05x-browser-matrix.sh");
    const dir = mkdtempSync(join(tmpdir(), "bm-"));
    try {
      const empty = spawnSync("bash", [step, RC, dir], { encoding: "utf8" });
      assert.equal(empty.status, 1);
      assert.match(empty.stdout, /BROWSER-MATRIX a{10} HOLD required=224 pass=0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const full = runStep({}, { step });
    assert.equal(full.status, 0);
    assert.equal(full.verdict, "PASS");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

// A node on PATH whose fold exits 0 printing FAKE; everything else (the verifier) is the real node.
function withFakeFold(fake, waiver = null) {
  const shim = mkdtempSync(join(tmpdir(), "bm-node-"));
  try {
    writeFileSync(join(shim, "node"), `#!/usr/bin/env bash\nif [ "\${2:-}" = fold ]; then printf '%s' "$FAKE"; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(shim, "node"), 0o755);
    return runStep({}, { env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, FAKE: fake }, waiver });
  } finally {
    rmSync(shim, { recursive: true, force: true });
  }
}
const SHORT = { schema: "murage-browser-matrix/1", rc: RC, verdict: "PASS", required: 1, unknown: 0, pass: 1, fail: 0, notProven: 0, notRun: 0, waived: 0, results: [{ id: "x", verdict: "PASS" }] };

test("OPUS :8619 kit step never takes the runner's exit code as the verdict: exit 0 with no JSON exits 1", () => {
  assert.equal(withFakeFold("").status, 1);
});

test("OPUS :8619 kit step: exit 0 with a short PASS (1 of 224 cells) exits 1", () => {
  assert.equal(withFakeFold(JSON.stringify(SHORT)).status, 1);
});

test("OPUS :8619 kit step: a verdict whose tally disagrees with the plan exits 1, even with one PASS row per planned cell", () => {
  const lying = { ...SHORT, required: 1, pass: 224, results: plan().map((c) => ({ id: c.id, verdict: "PASS" })) };
  assert.equal(withFakeFold(JSON.stringify(lying)).status, 1);
});

test("ASTRA pass 1: no verdict field can forge a pass line", () => {
  const forged = { ...SHORT, verdict: "HOLD", unknown: `x\nVERIFIED-PASS ${RC}` };
  assert.equal(withFakeFold(JSON.stringify(forged)).status, 1);
});

test("ASTRA pass 1: 224 copies of one PASS row are not 224 cells", () => {
  const copies = { ...SHORT, required: 224, pass: 224, results: plan().map(() => ({ id: plan()[0].id, verdict: "PASS" })) };
  assert.equal(withFakeFold(JSON.stringify(copies)).status, 1);
});

// Astra pass 2: a row counts as waived only when fold could have waived it (NOT-RUN, owner machine, named by MAIN's waiver).
const ALL_WAIVED = (verdict, machines = null) => ({ ...SHORT, required: 224, pass: 0, waived: 224, notRun: 224,
  results: plan().map((c) => ({ id: c.id, verdict: machines && !machines.includes(c.machine) ? "PASS" : verdict, waived: !machines || machines.includes(c.machine) })) });
test("ASTRA pass 2: 224 FAIL rows marked waived are not a PASS", () => {
  assert.equal(withFakeFold(JSON.stringify(ALL_WAIVED("FAIL"))).status, 1);
});

test("ASTRA pass 2: a waived NOT-RUN row on a lab machine (not an owner machine) is not a PASS", () => {
  const lab = ALL_WAIVED("NOT-RUN", ["linux-gatebox"]);
  const n = lab.results.filter((r) => r.waived).length;
  const waiver = { rc: RC, by: "MAIN", reason: "box away", cells: lab.results.filter((r) => r.waived).map((r) => r.id) };
  assert.equal(withFakeFold(JSON.stringify({ ...lab, pass: 224 - n, waived: n, notRun: n }), waiver).status, 1);
});

test("ASTRA pass 2: a waived NOT-RUN owner-machine row with no MAIN waiver file is not a PASS", () => {
  const owner = ALL_WAIVED("NOT-RUN", ["win-owner"]);
  const n = owner.results.filter((r) => r.waived).length;
  assert.equal(withFakeFold(JSON.stringify({ ...owner, pass: 224 - n, waived: n, notRun: n })).status, 1);
});

test("ASTRA pass 3: a waiver that also names a lab or unknown cell waives nothing, as in fold", () => {
  const owner = ALL_WAIVED("NOT-RUN", ["win-owner"]);
  const n = owner.results.filter((r) => r.waived).length;
  const named = owner.results.filter((r) => r.waived).map((r) => r.id);
  const lab = { rc: RC, by: "MAIN", reason: "owner away", cells: [...named, "linux-gatebox/R2-K1-fixture"] };
  const unknown = { rc: RC, by: "MAIN", reason: "owner away", cells: [...named, "win-owner/R9-nothing"] };
  assert.equal(withFakeFold(JSON.stringify({ ...owner, pass: 224 - n, waived: n, notRun: n }), lab).status, 1);
  assert.equal(withFakeFold(JSON.stringify({ ...owner, pass: 224 - n, waived: n, notRun: n }), unknown).status, 1);
  assert.equal(withFakeFold(JSON.stringify({ ...owner, pass: 224 - n, waived: n, notRun: n }), { ...lab, cells: named }).status, 0);
});

test("ASTRA pass 2: counts that disagree with the rows are not a PASS", () => {
  const rows = plan().map((c) => ({ id: c.id, verdict: "PASS" }));
  assert.equal(withFakeFold(JSON.stringify({ ...SHORT, required: 224, pass: 0, waived: 224, notRun: 224, results: rows })).status, 1);
});

test("a real MAIN waiver for an away owner machine still passes the kit step (exit 0)", () => {
  const away = plan().filter((c) => c.machine === "win-owner").map((c) => c.id);
  const wdir = mkdtempSync(join(tmpdir(), "bm-w-"));
  try {
    const waiver = join(wdir, "waiver.json");
    writeFileSync(waiver, JSON.stringify({ rc: RC, by: "MAIN", reason: "owner away", cells: away }));
    const dir = mkdtempSync(join(tmpdir(), "bm-"));
    try {
      writeCells(dir, allClean().filter((o) => !away.includes(o.id)));
      const r = spawnSync("bash", [STEP, RC, dir, waiver], { encoding: "utf8" });
      assert.equal(r.status, 0);
      assert.match(r.stdout, /BROWSER-MATRIX a{10} PASS required=224 pass=180 fail=0 notProven=0 notRun=44 waived=44/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(wdir, { recursive: true, force: true });
  }
});

const EV_ID = "mac-ec2/R2-K1-fixture";
test("FABLE M2 / OPUS medium: a named evidence file that is not on disk does not count", () => {
  const gone = runStep({}, { after: (dir) => unlinkSync(join(dir, EV_ID, "line.png")) });
  assert.equal(gone.status, 1);
  assert.equal(gone.cell(EV_ID), "NOT-PROVEN");
});

test("FABLE M2: an empty evidence file does not count", () => {
  const empty = runStep({}, { after: (dir) => writeFileSync(join(dir, EV_ID, "line.png"), "") });
  assert.equal(empty.cell(EV_ID), "NOT-PROVEN");
});

// An existing evidence file outside the evidence dir, named by a relative ../ path or an absolute path.
function outsideShot(path) {
  const outside = mkdtempSync(join(tmpdir(), "bm-out-"));
  try {
    writeFileSync(join(outside, "shot.png"), "x");
    return runStep({ [EV_ID]: { evidence: { screenshot: path(outside), serverLog: "server.log", fixtureLog: "fixture.log" } } });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}

test("FABLE M2: an evidence file reached by ../ outside the evidence dir does not count", () => {
  const esc = outsideShot((outside) => join("..", "..", "..", "..", outside, "shot.png"));
  assert.equal(esc.cell(EV_ID), "NOT-PROVEN");
});

test("FABLE M2: an absolute evidence path outside the evidence dir does not count", () => {
  const abs = outsideShot((outside) => join(outside, "shot.png"));
  assert.equal(abs.cell(EV_ID), "NOT-PROVEN");
});

test("OPUS medium: a cell.json the plan does not name fails the RC", () => {
  const odd = runStep({}, { after: (dir) => writeCells(dir, [{ ...cleanAny(cellOf("mac-ec2/R2-K1-fixture")), id: "mac-ec2/R2-K1-fixtrue" }]) });
  assert.equal(odd.status, 1);
  assert.equal(odd.verdict, "FAIL");
});

test("FABLE M4: a line with no route and a non-default reason fails its cell, the run still writes a verdict", () => {
  const id = "mac-ec2/R2-K1-fixture";
  const noRoute = runStep({ [id]: { taskRoute: undefined, routeLine: { record: { reason: "login", text: TEXT.extension.login }, rendered: TEXT.extension.login } } });
  assert.equal(noRoute.verdict, "FAIL");
  assert.equal(noRoute.cell(id), "FAIL");
});

test("FABLE M1: the indicator colour checks need a real #rrggbb bot colour (null === null is no match)", () => {
  const id = "linux-gatebox/indicator-edge";
  const ind = runStep({ [id]: { botColor: "teal", tabGroupColor: null, borderColor: "teal" } });
  assert.equal(ind.cell(id), "FAIL");
  assert.equal(ind.reasons(id).includes("check failed: tabGroup"), true);
  assert.equal(ind.reasons(id).includes("check failed: pageBorder"), true);
  assert.equal(ind.status, 1);
});

test("FABLE M3: an install cell counts only when T2 reached it", () => {
  const install = "win-vultr/R2-install-edge";
  const inst = runStep({ [install]: { triggerFired: false } });
  assert.equal(inst.cell(install), "NOT-PROVEN");
  assert.equal(inst.status, 1);
});

test("FABLE M3: G5 owner routine needs the owner's login used", () => {
  const g5 = "win-vultr/G5-routine";
  const g = runStep({ [g5]: { usedOwnerLogin: false } });
  assert.equal(g.cell(g5), "FAIL");
});
