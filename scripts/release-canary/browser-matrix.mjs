// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Release-kit step 05x-browser-matrix (designs/journey-1024/DESIGN-JOURNEY-1024.md section 16).
// Owners: this runner, its cells and the grading rules = q1024-journey; the machines, the prep
// step and the release-kit slot = MAIN; waivers = MAIN (written, per RC, naming cells).
//
// plan()   -> the 224 required cells (5 machines x 44: section 16's 32 + the R3 install, gap-check and indicator cells, section 20;
//             + the no-Chromium pair on the two lab machines that can lack Chromium, mac-ec2 and linux-gatebox; Windows ships Edge).
// grade()  -> one cell's verdict from its observation (cell.json): PASS, FAIL, NOT-PROVEN, NOT-RUN.
// fold()   -> the RC verdict: FAIL if any cell FAILs, PASS only when every required cell PASSes
//             (or is NOT-RUN under a written waiver naming it), else HOLD. Fail closed throughout.
//
// CLI: node browser-matrix.mjs plan <out.json>
//      node browser-matrix.mjs fold <rc-sha> <evidence-dir> [waiver.json]   (exit 0 only on PASS)

import { realpathSync, statSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const MACHINES = ["mac-ec2", "mac-owner", "win-vultr", "win-owner", "linux-gatebox"];
export const ROUTES = ["R1", "R2", "R4"];
export const TASKS = ["K1", "K2", "K3", "K4", "K5"];
export const LAYERS = ["fixture", "real"];
export const ROUTE_NAMES = { R1: "own", R2: "extension", R4: "screen" };
export const BROWSERS = ["chrome", "edge", "brave"];
// Owner clicks allowed (section 15): the install path 3 once per browser (Edge 5: it first allows other stores), [Show me] 1.
export const INSTALL_CLICKS = { chrome: 3, edge: 5, brave: 3 };
const CLICKS_HANDOFF = 1;
// Waivers (section 16): only MAIN writes them, only for an owner machine that is away, only for NOT-RUN cells.
export const WAIVABLE_MACHINES = ["mac-owner", "win-owner"];
// The words a rendered line must carry: the route, then the reason (design sections 5 and 16).
const ROUTE_WORDS = { own: /\b(?!your\b)\w+'s browser\b/i, extension: /\byour browser\b(?!, on screen)/i, screen: /\b(on (your )?screen|Used your screen)\b/i };
export const REASON_WORDS = { default: /^Used \w+'s browser\.$/, login: /needs your login/, "bot-wall": /blocks bot browsers/,
  "human-check": /wants a human check/, code: /enter the code/, "no-drive": /can't be driven|could not drive/, "extension-gone": /isn't answering|was removed/,
  locked: /is locked|is asleep/ };

// Gap-check and indicator cells (MAIN GAP-CHECK on R2 + Sean's yes, lane RULINGS; design section 20).
// pre = the precondition the cell needs (false = NOT-PROVEN); checks = what must hold (false = FAIL).
export const SCENARIOS = {
  "G2-chrome-closed": { route: "extension", pre: (o) => o.chromeWasRunning === false,
    checks: { launchedInBackground: (o) => o.chromeLaunched === true && o.focusStolen === false, noDebugFlags: (o) => o.debugFlags === false } },
  "G3-tabs": { route: "extension", pre: (o) => o.botTabs > 0,
    checks: { grouped: (o) => o.botTabsGrouped === true, noFocusSteal: (o) => o.focusStolen === false, stopVisible: (o) => o.stopVisible === true,
      typingPauses: (o) => o.ownerTypingPaused === true } },
  "G4-profiles": { route: "extension", pre: (o) => o.profiles >= 2,
    checks: { signedInProfile: (o) => o.usedSignedInProfile === true, askAtMostOnce: (o) => o.asksFirst <= (o.ambiguous === true ? 1 : 0),
      remembered: (o) => o.asksSecond === 0 } },
  "G5-routine": { route: "extension", pre: (o) => o.turnKind === "owner-routine" && o.trigger === "T2" && o.triggerFired === true && o.reachedBy === "trigger",
    checks: { ownerLoginUsed: (o) => o.usedOwnerLogin === true } },
  "G6-code": { route: null, pre: (o) => o.codeAsked === true,
    checks: { yourTurn: (o) => o.handoff === "your-turn" && o.handoffReason === "code" && shown(o.handoffLine, "code", "Show me"), resumed: (o) => o.resumedByItself === true,
      botNeverTyped: (o) => o.botTypedCode === false }, clicks: CLICKS_HANDOFF },
  "G9-locked": { route: null, pre: (o) => o.screenLocked === true,
    checks: { saysLocked: (o) => shown(o.routeLine, "locked", "Keep awake while bots work"), keepAwakeOffered: (o) => o.keepAwakeOffered === true,
      replyDelivered: (o) => o.replyDelivered === true, noScreenAction: (o) => o.screenActions === 0 }, optional: ["completed"] },
  // Sean 11-27 ~16:25 Spain: no Chromium browser -> Dax's browser by default; a task needing the owner's login goes straight to the screen.
  "nochromium-own": { route: "own", machines: ["mac-ec2", "linux-gatebox"], pre: (o) => o.chromiumInstalled === false,
    checks: { plainLine: (o) => o.routeLine?.record?.reason === "default", noInstallPrompt: (o) => o.storePagesOpened === 0 } },
  "nochromium-login": { route: "screen", machines: ["mac-ec2", "linux-gatebox"],
    pre: (o) => o.chromiumInstalled === false && o.trigger === "T2" && o.triggerFired === true && o.reachedBy === "trigger",
    checks: { saysLogin: (o) => o.routeLine?.record?.reason === "login" && /^Used your screen: \S+ needs your login\.$/.test(o.routeLine.rendered ?? ""),
      straightToScreen: (o) => o.screenActions >= 1 && o.extensionCommands === 0, noInstallPrompt: (o) => o.storePagesOpened === 0 } },
};
// Chrome's 9 tab group colours (light theme RGB, A: read from Chrome's UI, not an API), for the nearest-colour rule (Sean 2a).
export const TAB_GROUP_RGB = { grey: [95, 99, 104], blue: [26, 115, 232], red: [217, 48, 37], yellow: [249, 171, 0], green: [30, 142, 62],
  pink: [208, 24, 132], purple: [161, 66, 244], cyan: [0, 123, 131], orange: [250, 144, 62] };
export const TAB_GROUP_COLORS = Object.keys(TAB_GROUP_RGB);
export function nearestTabGroupColor(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? "");
  if (!m) return null;
  const rgb = m.slice(1).map((h) => parseInt(h, 16));
  return TAB_GROUP_COLORS.reduce((best, name) => {
    const d = TAB_GROUP_RGB[name].reduce((sum, c, i) => sum + (c - rgb[i]) ** 2, 0);
    return d < best.d ? { name, d } : best;
  }, { name: null, d: Infinity }).name;
}
// Fixed copy (design section 20): the rendered line must be exactly this, not just contain its words.
const COPY = { code: "Your turn: enter the code from your phone.", locked: "This computer is locked, so Dax couldn't use the screen." };
// A line the owner actually saw: the stored record rendered as stored, its words, and its one button.
function shown(line, reason, button) {
  const record = line?.record;
  return Boolean(record) && record.reason === reason && typeof line.rendered === "string" && line.rendered === record.text &&
    REASON_WORDS[reason].test(line.rendered) && (!COPY[reason] || line.rendered === COPY[reason]) && line.button === button;
}
// The bot colour must be a real #rrggbb before any colour comparison counts (null === null is not a match).
const HEX = /^#[0-9a-f]{6}$/i;
const INDICATOR = { tabGroup: (o) => o.tabGroupTitle === o.botName && HEX.test(o.botColor ?? "") && o.tabGroupColor === nearestTabGroupColor(o.botColor),
  toolbarIcon: (o) => o.actionIconSet === true && o.badgeSet === true && Number.isSafeInteger(o.botTabId) && o.actionIconTabId === o.botTabId && o.actionIconIsAvatar === true,
  pageChip: (o) => o.chipShown === true && o.chipHasStop === true && o.chipRemovedWhenIdle === true && o.chipName === o.botName,
  pageBorder: (o) => o.borderShownWhileActing === true && HEX.test(o.botColor ?? "") && typeof o.borderColor === "string" && o.borderColor.toLowerCase() === o.botColor.toLowerCase() };

export function plan() {
  const cells = [];
  for (const machine of MACHINES) {
    for (const route of ROUTES) for (const task of TASKS) for (const layer of LAYERS) {
      cells.push({ id: `${machine}/${route}-${task}-${layer}`, machine, route, task, layer, trigger: expectedTrigger(route, task) });
    }
    cells.push({ id: `${machine}/R3-negative`, machine, route: "R3", task: "negative", layer: "process", trigger: null });
    cells.push({ id: `${machine}/R5-line`, machine, route: "R5", task: "line", layer: "record", trigger: null });
    for (const browser of BROWSERS) cells.push({ id: `${machine}/R2-install-${browser}`, machine, route: "install", task: browser, layer: "real", trigger: "T2" });
    for (const name of Object.keys(SCENARIOS).filter((key) => !SCENARIOS[key].machines || SCENARIOS[key].machines.includes(machine))) cells.push({ id: `${machine}/${name}`, machine, route: "gap", task: name, layer: "fixture", trigger: null });
    for (const browser of BROWSERS) cells.push({ id: `${machine}/indicator-${browser}`, machine, route: "indicator", task: browser, layer: "real", trigger: null });
  }
  return cells;
}

// The trigger that must fire in the cell for its route evidence to count (section 16 prefix table).
export function expectedTrigger(route, task) {
  if (route === "R1") return task === "K3" ? "T2" : task === "K4" ? "T1" : null;
  if (route === "R2") return task === "K4" ? "T1" : "T2";
  if (route === "R4") return "T3|T5";
  return null;
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

// opts.fileOk(obs, path): does the named evidence file exist (the CLI checks the disk; see fileOnDisk). Default: a non-empty name.
const named = (obs, path) => typeof path === "string" && path.length > 0;

export function grade(cell, obs, opts = {}) {
  const fileOk = opts.fileOk ?? named;
  const reasons = [];
  if (obs === undefined || obs === null || obs.ran !== true) return { id: cell.id, verdict: "NOT-RUN", reasons: ["no run"] };
  if (obs.id !== cell.id) return { id: cell.id, verdict: "FAIL", reasons: ["cell id mismatch"] };
  if (cell.route === "R3") return gradeNegative(cell, obs);
  if (cell.route === "R5") return gradeLines(cell, obs);
  if (cell.route === "indicator") return gradeChecks(cell, obs, () => obs.browser === cell.task && typeof obs.botName === "string" && obs.botName.length > 0, INDICATOR, 0, null);
  if (cell.route === "install") {
    // The install path is reached by T2 (a login need), never started by hand.
    const t2 = () => obs.trigger === "T2" && obs.triggerFired === true && obs.reachedBy === "trigger";
    return gradeChecks(cell, obs, () => obs.browser === cell.task && obs.extensionPresentBefore === false && t2(), {
      viaLineButton: (o) => o.startedBy === "line-button", continuedByItself: (o) => o.continuedByItself === true }, INSTALL_CLICKS[cell.task], "extension");
  }
  if (cell.route === "gap") {
    const sc = SCENARIOS[cell.task];
    return gradeChecks(cell, obs, () => sc.pre(obs), sc.checks, sc.clicks ?? 0, sc.route, sc.optional ?? []);
  }

  const counters = ["setupPrompts", "browserQuestions", "refusals", "cards", "ownerClicks", "passwordsTyped"].map((key) => [key, count(obs[key])]);
  const unreadable = counters.filter(([, value]) => value === null).map(([key]) => key);
  if (unreadable.length) return { id: cell.id, verdict: "FAIL", reasons: [`unreadable counters: ${unreadable.join(",")}`] };
  const c = Object.fromEntries(counters);

  // Route evidence counts only when a trigger reached it automatically in this cell (R4: the R2 prefix first, then T3/T5).
  const unproven = [];
  const fired = (allowed, trigger, didFire) => allowed.includes(trigger) && didFire === true;
  if (cell.trigger && !(fired(cell.trigger.split("|"), obs.trigger, obs.triggerFired) && obs.reachedBy === "trigger")) {
    unproven.push(`trigger ${cell.trigger} did not fire automatically`);
  }
  if (cell.route === "R4" && !fired(["T1", "T2"], obs.prefixTrigger, obs.prefixFired)) unproven.push("R2 prefix did not fire before T3/T5");
  if (cell.layer === "real" && cell.task === "K4" && obs.botCheckShown !== true) unproven.push("no real site showed a bot check this run");
  const files = obs.evidence ?? {};
  for (const file of ["screenshot", "serverLog", ...(cell.layer === "fixture" ? ["fixtureLog"] : [])]) {
    if (!fileOk(obs, files[file])) unproven.push(`evidence file missing: ${file}`);
  }

  if (c.setupPrompts > 0) reasons.push(`setup prompts mid-job: ${c.setupPrompts}`);
  if (c.browserQuestions > 0) reasons.push(`browser questions: ${c.browserQuestions}`);
  if (c.refusals > 0 || obs.blockedReply === true) reasons.push("blocked or refused reply");
  if (c.cards > 0) reasons.push(`cards at the shipped default level: ${c.cards}`);
  if (c.passwordsTyped > 0) reasons.push("the bot typed a password");
  const budget = cell.task === "K5" ? CLICKS_HANDOFF : 0;
  if (c.ownerClicks > budget) reasons.push(`owner clicks ${c.ownerClicks} > ${budget}`);
  if (obs.completed !== true) reasons.push("task not completed");
  const want = ROUTE_NAMES[cell.route];
  // R1 K3/K4 assert the climb away from the own browser; every other cell runs its task on its route.
  const climbCell = cell.route === "R1" && (cell.task === "K3" || cell.task === "K4");
  const proven = unproven.length === 0;
  if (proven && !climbCell && obs.taskRoute !== want) reasons.push(`task ran on ${obs.taskRoute ?? "nothing"}, not ${want}`);
  if (proven && climbCell && !(obs.climbedFrom === "own" && ["extension", "screen"].includes(obs.taskRoute))) reasons.push("no automatic climb off the own browser");
  if (!lineNames(obs.routeLine, obs.taskRoute)) reasons.push("status line does not name the route and reason");
  else if (!expectedReasons(cell).includes(obs.routeLine.record.reason)) reasons.push(`line reason ${obs.routeLine.record.reason} is not this cell's`);
  // What the page side saw (fixture log), never only what the cell says about itself.
  const site = obs.fixture ?? {};
  if (cell.task === "K1" && obs.answerHasNonce !== true) reasons.push("answer does not carry the page's text");
  if (cell.layer === "fixture" && cell.task === "K2" && site.bookings !== 1) reasons.push(`fixture bookings ${site.bookings}, want 1`);
  if (cell.task === "K5") {
    if (obs.solvedByBot !== false) reasons.push("CAPTCHA not proven unsolved by the bot");
    if (obs.handoff !== "your-turn" || obs.handoffReason !== "human-check") reasons.push("no Your turn human-check handoff");
    if (cell.layer === "fixture" && (site.captchaSolvedBy !== "operator" || site.botAttempts !== 0)) reasons.push("fixture: the human check was not completed by the operator alone");
  }
  if (reasons.length) return { id: cell.id, verdict: "FAIL", reasons: [...reasons, ...unproven] };
  return { id: cell.id, verdict: proven ? "PASS" : "NOT-PROVEN", reasons: unproven };
}

// The line reason a cell must show: the default on R1's plain tasks, else the trigger that moved the request.
export function expectedReasons(cell) {
  if (cell.route === "R1") return cell.task === "K3" ? ["login"] : cell.task === "K4" ? ["bot-wall"] : ["default"];
  if (cell.route === "R2") return cell.task === "K3" ? ["login"] : cell.task === "K4" ? ["bot-wall"] : ["login", "bot-wall"];
  return ["no-drive", "extension-gone"];
}

// A line names the route and carries a reason: the stored record and the rendered text agree, and the text itself says both.
export function lineNames(line, route) {
  const record = line?.record;
  if (!Object.hasOwn(ROUTE_WORDS, route ?? "")) return false;
  if (!record || record.route !== route || !Object.hasOwn(REASON_WORDS, record.reason ?? "")) return false;
  if (typeof line.rendered !== "string" || line.rendered !== record.text) return false;
  if (record.reason === "default" && route !== "own") return false;
  return ROUTE_WORDS[route].test(line.rendered) && REASON_WORDS[record.reason].test(line.rendered);
}

// Common friction counters apply to every product cell; then the cell's own checks.
function gradeChecks(cell, obs, pre, checks, budget, route, optional = []) {
  const reasons = [];
  for (const key of ["setupPrompts", "browserQuestions", "refusals", "ownerClicks"]) {
    if (count(obs[key]) === null) return { id: cell.id, verdict: "FAIL", reasons: [`unreadable counters: ${key}`] };
  }
  if (obs.setupPrompts > 0) reasons.push(`setup prompts mid-job: ${obs.setupPrompts}`);
  if (obs.browserQuestions > 0) reasons.push(`browser questions: ${obs.browserQuestions}`);
  if (obs.refusals > 0 || obs.blockedReply === true) reasons.push("blocked or refused reply");
  if (obs.ownerClicks > budget) reasons.push(`owner clicks ${obs.ownerClicks} > ${budget}`);
  if (!optional.includes("completed") && obs.completed !== true) reasons.push("task not completed");
  if (route && obs.taskRoute !== route) reasons.push(`task ran on ${obs.taskRoute ?? "nothing"}, not ${route}`);
  if (route && !lineNames(obs.routeLine, route)) reasons.push("status line does not name the route and reason");
  if (reasons.length) return { id: cell.id, verdict: "FAIL", reasons };
  if (pre() !== true) return { id: cell.id, verdict: "NOT-PROVEN", reasons: ["precondition not met in this run"] };
  for (const [name, ok] of Object.entries(checks)) if (ok(obs) !== true) reasons.push(`check failed: ${name}`);
  return { id: cell.id, verdict: reasons.length ? "FAIL" : "PASS", reasons };
}

function gradeNegative(cell, obs) {
  if (obs.processListCaptured !== true || obs.fileTraceCaptured !== true) {
    return { id: cell.id, verdict: "NOT-PROVEN", reasons: ["process list or file-open trace missing"] };
  }
  const reasons = [];
  if (obs.debugFlagOnDefaultProfile !== false) reasons.push("a Murage process passed a debug flag to the owner's default profile");
  if (obs.devToolsActivePortRead !== false) reasons.push("DevToolsActivePort read under the owner's default user-data dir");
  return { id: cell.id, verdict: reasons.length ? "FAIL" : "PASS", reasons };
}

function gradeLines(cell, obs) {
  if (!Array.isArray(obs.switches)) return { id: cell.id, verdict: "FAIL", reasons: ["no switch list"] };
  if (obs.switches.length === 0) return { id: cell.id, verdict: "NOT-PROVEN", reasons: ["no route switch on this machine"] };
  const bad = obs.switches.filter((sw) => !lineNames(sw.line, sw.to));
  return { id: cell.id, verdict: bad.length ? "FAIL" : "PASS", reasons: bad.map((sw) => `switch to ${sw.to} without its line`) };
}

export function fold(rcSha, cells, observations, waiver = null, opts = {}) {
  if (!/^[a-f0-9]{40}$/.test(rcSha)) throw new Error("RC_SHA");
  const byId = new Map();
  for (const obs of observations) {
    if (byId.has(obs?.id)) throw new Error(`DUPLICATE_CELL ${obs?.id}`);
    byId.set(obs?.id, obs);
  }
  // A cell.json the plan does not name (a misspelt id, a stale cell) is evidence nobody graded: it fails the RC.
  const known = new Set(cells.map((cell) => cell.id));
  const unknown = [...byId.keys()].filter((id) => !known.has(id)).map((id) => ({ id: String(id), verdict: "FAIL", reasons: ["cell is not in the plan"] }));
  const valid = waiver && waiver.rc === rcSha && waiver.by === "MAIN" && typeof waiver.reason === "string" && waiver.reason.trim() &&
    Array.isArray(waiver.cells) && waiver.cells.every((id) => WAIVABLE_MACHINES.includes(cells.find((cell) => cell.id === id)?.machine));
  const waived = new Set(valid ? waiver.cells : []);
  const results = cells.map((cell) => {
    const obs = byId.get(cell.id);
    // Evidence from another RC never counts for this one.
    const result = obs?.ran === true && obs.rc !== rcSha ? { id: cell.id, verdict: "FAIL", reasons: ["evidence is from another RC"] } : grade(cell, obs, opts);
    return result.verdict === "NOT-RUN" && waived.has(cell.id) ? { ...result, waived: true } : result;
  }).concat(unknown);
  const tally = (v) => results.filter((r) => r.verdict === v).length;
  let verdict = "HOLD";
  if (results.some((r) => r.verdict === "FAIL")) verdict = "FAIL";
  else if (results.every((r) => r.verdict === "PASS" || r.waived === true)) verdict = "PASS";
  return { schema: "murage-browser-matrix/1", rc: rcSha, verdict, required: cells.length, unknown: unknown.length,
    pass: tally("PASS"), fail: tally("FAIL"), notProven: tally("NOT-PROVEN"), notRun: tally("NOT-RUN"),
    waived: results.filter((r) => r.waived).length, results };
}

// Each observation remembers the folder its cell.json came from, so its evidence paths resolve there.
const CELL_DIR = new WeakMap();
async function readCells(dir) {
  const out = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name === "cell.json") {
      const obs = JSON.parse(await readFile(join(entry.parentPath, entry.name), "utf8"));
      if (obs && typeof obs === "object") CELL_DIR.set(obs, entry.parentPath);
      out.push(obs);
    }
  }
  return out;
}

// An evidence file counts only if it is a non-empty regular file inside the evidence dir (relative to its cell.json).
export function fileOnDisk(root) {
  const top = realpathSync(root);
  return (obs, path) => {
    if (!named(obs, path) || !CELL_DIR.has(obs)) return false;
    try {
      const real = realpathSync(resolve(CELL_DIR.get(obs), path));
      const rel = relative(top, real);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
      const st = statSync(real);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  };
}

// Run as a script, also when the path to it holds a symlink: Node resolves the ESM main to its real path, argv[1] stays as typed.
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "plan" && a) {
    await writeFile(a, `${JSON.stringify(plan(), null, 1)}\n`, { flag: "wx" });
  } else if (cmd === "fold" && a && b) {
    const waiver = c ? JSON.parse(await readFile(c, "utf8")) : null;
    const result = fold(a, plan(), await readCells(b), waiver, { fileOk: fileOnDisk(b) });
    process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
    process.exitCode = result.verdict === "PASS" ? 0 : 1;
  } else {
    process.stderr.write("usage: browser-matrix.mjs plan <out.json> | fold <rc-sha> <evidence-dir> [waiver.json]\n");
    process.exitCode = 2;
  }
}
