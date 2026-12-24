// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as badgeSurfaces from "./badge-surfaces.mjs";
import { badgeCountFor, createBadgeSurfaces, parseMurageTask, routeMurageTask } from "./badge-surfaces.mjs";
import { notifySurfaceDefaults } from "../shared/notify-surfaces.mjs";

// MAIN r196 / design item 5: the most useful line first.
const ids = ["needs-you", "new-chief", "pause"];
const labels = ["Open Needs you", "New task for Chief", "Pause automations"];
function rig(platform, origin = "new", t) {
  let prefs = notifySurfaceDefaults(origin, platform);
  const calls = [], tasks = [], icon = { isEmpty: () => false };
  const win = { isDestroyed: () => false, setOverlayIcon: (...args) => calls.push(["overlay", ...args]) };
  const app = {
    setBadgeCount: count => calls.push(["count", count]),
    setUserTasks: value => calls.push(["tasks", value]),
    dock: { setMenu: value => calls.push(["menu", value]), setBadge: value => calls.push(["dock-badge", value]) },
  };
  const surfaces = createBadgeSurfaces({ app, Menu: { buildFromTemplate: template => template }, platform,
    prefs: () => prefs, onTask: id => tasks.push(id), t, window: () => win, overlayIcon: () => icon });
  return { surfaces, calls, tasks, icon, win, prefs, setPrefs: value => { prefs = value; } };
}

test("count modes select their own input and refuse non-finite or unknown values", () => {
  assert.equal(badgeCountFor({ mode: "unread", unread: 7.9, needsYou: 2 }), 7);
  assert.equal(badgeCountFor({ mode: "needs-you", unread: 7, needsYou: 2.9 }), 2);
  for (const value of [-5, -0, NaN, Infinity, -Infinity, undefined, null, "9", {}, 1n]) {
    for (const mode of ["unread", "needs-you"]) assert.equal(badgeCountFor({ mode, unread: value, needsYou: value }), 0);
  }
  assert.equal(badgeCountFor({ mode: "unknown", unread: 9, needsYou: 9 }), 0);
  assert.equal(badgeCountFor(), 0);
});

test("Unread stays a choice with the old badge calls, Windows descriptions and unread ceiling", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const r = rig(platform, "upgrade");
    r.prefs.badgeCount = "unread";
    for (const [unread, count] of [[0, 0], [1, 1], [8, 8], [1001, 999]]) {
      r.calls.length = 0;
      r.surfaces.apply({ unread, needsYou: 2 });
      assert.deepEqual(r.calls, platform === "win32"
        ? [["overlay", count ? r.icon : null, count ? `${count} unread conversation${count === 1 ? "" : "s"}` : "No unread conversations"]]
        : [["count", count]]);
    }
  }
});

test("r196: an upgraded install counts Needs you by default on every platform, not unread chats", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const r = rig(platform, "upgrade");
    r.surfaces.apply({ unread: 14, needsYou: 2 });
    assert.deepEqual(r.calls, platform === "win32" ? [["overlay", r.icon, "Needs you: 2"]] : [["count", 2]], platform);
  }
});

test("needs-you follows summary counts; badge off clears each platform", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const r = rig(platform);
    r.surfaces.apply({ unread: 8, needsYou: 3 });
    assert.deepEqual(r.calls, platform === "win32" ? [["overlay", r.icon, "Needs you: 3"]] : [["count", 3]]);
    r.calls.length = 0;
    r.prefs.surfaces.badge = false;
    r.surfaces.apply({ unread: 8, needsYou: 3 });
    assert.deepEqual(r.calls, platform === "win32" ? [["overlay", null, "Needs you: 0"]] : [["count", 0]]);
  }
});

test("Windows handles a missing window or empty icon; unknown prefs clear the badge", () => {
  const r = rig("win32");
  r.surfaces.apply({ needsYou: 3 }, null);
  r.win.isDestroyed = () => true;
  r.surfaces.apply({ needsYou: 3 });
  assert.deepEqual(r.calls, []);
  r.win.isDestroyed = () => false;
  r.icon.isEmpty = () => true;
  r.surfaces.apply({ needsYou: 3 });
  assert.deepEqual(r.calls, [["overlay", null, "Needs you: 3"]]);
  const linux = rig("linux");
  linux.setPrefs(null);
  linux.surfaces.apply({ unread: 8, needsYou: 3 });
  assert.deepEqual(linux.calls, [["count", 0]]);
});

test("menus use exactly three allowlisted tasks on their own platform and clear when off", () => {
  for (const platform of ["win32", "darwin", "linux", "unknown"]) {
    const r = rig(platform);
    r.surfaces.refreshMenu({ needsYou: 0, paused: false });
    if (platform === "win32") {
      assert.deepEqual(r.calls, [["tasks", ids.map((id, index) => ({ program: process.execPath,
        arguments: `--murage-task=${id}`, iconPath: process.execPath, iconIndex: 0,
        title: labels[index], description: labels[index] }))]]);
    } else if (platform === "darwin") {
      assert.equal(r.calls.length, 1);
      assert.equal(r.calls[0][0], "menu");
      assert.deepEqual(r.calls[0][1].map(item => item.label), labels);
      for (const item of r.calls[0][1]) item.click();
      assert.deepEqual(r.tasks, ids);
    } else assert.deepEqual(r.calls, []);
    r.calls.length = 0;
    r.prefs.surfaces.badge = false;
    r.surfaces.refreshMenu({ needsYou: 0, paused: false });
    assert.deepEqual(r.calls, platform === "win32" ? [["tasks", []]] : platform === "darwin" ? [["menu", []]] : []);
  }
});

test("labels use injected translations with English fallbacks", () => {
  const r = rig("darwin", "new", key => key === "badgeSurfaces.newChief" ? "Neue Aufgabe für Chief" : key);
  r.surfaces.refreshMenu();
  assert.deepEqual(r.calls[0][1].map(item => item.label), [labels[0], "Neue Aufgabe für Chief", labels[2]]);
  const broken = rig("win32", "new", () => { throw new Error("missing"); });
  broken.surfaces.refreshMenu();
  assert.deepEqual(broken.calls[0][1].map(item => item.title), labels);
});

test("task argv is a first-argument strict allowlist and never evaluates text", () => {
  const table = [
    ...ids.map(id => [["murage", `--murage-task=${id}`], id]),
    [["--murage-task=nope"], null], [["--murage-task"], null],
    [["--murage-task=new-chief;rm"], null], [[`--murage-task=${"x".repeat(100000)}`], null],
    [["--murage-task=new-chief", "--murage-task=pause"], "new-chief"],
    [["--murage-task=nope", "--murage-task=pause"], null],
    [["--murage-task", "--murage-task=pause"], null],
    [["--murage-task=", "pause"], null], [["--murage-task=pause "], null],
    [["--murage-task-extra=pause"], null], [[null, 42, "--murage-task=pause"], "pause"],
    [null, null], [undefined, null], ["--murage-task=pause", null], [{}, null], [[], null],
  ];
  for (const [argv, expected] of table) assert.equal(parseMurageTask(argv), expected);
  const hostile = new Proxy([], { get() { throw new Error("bad argv"); } });
  assert.equal(parseMurageTask(hostile), null);
});

test("routing rechecks the menu preference and calls exactly one matching handler", async () => {
  const known = [...ids, "resume"];
  for (const task of [...known, "nope", "toString", null, undefined]) {
    for (const badgeMenuOn of [true, false, undefined, "true"]) {
      const calls = [];
      await routeMurageTask({ task, badgeMenuOn, open: () => calls.push("open"), resumeAutomations: () => calls.push("resume"),
        newChiefTask: () => calls.push("new-chief"), openNeedsYou: () => calls.push("needs-you"), pauseAutomations: () => calls.push("pause") });
      assert.deepEqual(calls, known.includes(task) ? [badgeMenuOn === true ? task : "open"] : []);
    }
  }
});

test("main second-instance dispatches tasks and preserves the backup-only early return", () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const body = source.slice(source.indexOf('app.on("second-instance"'), source.indexOf("// Packaged: the harness server"));
  assert.match(body, /parseMurageTask\(commandLine\)/);
  assert.match(source, /dispatchBadgeTask\(parseMurageTask\(process.argv\)\)/);
  let handler;
  const calls = [];
  vm.runInNewContext(body, {
    app: { on: (_name, callback) => { handler = callback; } },
    CLOSED_DUE_FLAG: "--backup", CLOSED_DESCRIPTOR_FLAG: "--descriptor",
    doorLinkFromCommandLine: () => null, packageUrlFromCommandLine: () => null,
    reopenUpdateRecoveryIfNeeded: () => false, parseMurageTask, dispatchBadgeTask: task => calls.push(task),
    BrowserWindow: { getAllWindows: () => [] }, activateExistingWindow: () => calls.push("activate"), deliverPackageInstall: () => {},
  });
  handler(null, ["--backup", "--murage-task=pause"]);
  assert.deepEqual(calls, []);
  handler(null, ["--murage-task=needs-you"]);
  assert.deepEqual(calls, ["needs-you"]);
  calls.length = 0;
  handler(null, ["--murage-task=nope"]);
  assert.deepEqual(calls, ["activate"]);
});

test("an upgraded profile with the badge on and the legacy menu off gets both Dock surfaces", () => {
  const r = rig("darwin", "upgrade");
  r.setPrefs({ ...r.prefs, badgeMenu: false });
  r.surfaces.apply({ unread: 81, needsYou: 12 });
  r.surfaces.refreshMenu();
  assert.deepEqual(r.calls[0], ["count", 12], "MAIN r196: Needs you for upgraded installs too");
  assert.deepEqual(r.calls[1][1].map(item => item.label), labels);
  r.setPrefs({ ...r.prefs, badgeMenu: true, surfaces: { ...r.prefs.surfaces, badge: false } });
  r.surfaces.refreshMenu();
  assert.deepEqual(r.calls.at(-1), ["menu", []]);
});

test("the Windows overlay is a transparent red dot at both native scales", () => {
  const representations = [];
  const icon = { addRepresentation: value => representations.push(value) };
  const nativeImage = { createEmpty: () => icon };
  assert.equal(badgeSurfaces.createUnreadBadgeIcon?.(nativeImage), icon);
  assert.deepEqual(representations.map(({ scaleFactor }) => scaleFactor), [1, 2]);
  for (const { buffer, width, height, scaleFactor } of representations) {
    assert.equal(width, 16 * scaleFactor);
    assert.equal(height, width);
    assert.deepEqual([...buffer.subarray(0, 4)], [0, 0, 0, 0]);
    const center = (height / 2 * width + width / 2) * 4;
    assert.deepEqual([...buffer.subarray(center, center + 4)], [50, 50, 220, 255]);
  }
});

// MAIN r196 / design item 5: the Dock menu says what waits ("N need you", disabled) and flips Pause to Resume while paused;
// the Windows jump list carries the same task lines (a jump list has no header).
test("r196: the Dock menu header says how many need you, and Pause flips to Resume while paused", () => {
  const r = rig("darwin");
  r.surfaces.refreshMenu({ needsYou: 2, paused: false });
  const menu = r.calls.at(-1)[1];
  assert.deepEqual(menu[0], { label: "2 need you", enabled: false }, "a disabled header with the Needs you count");
  assert.deepEqual(menu.slice(1).map(item => item.label), labels);
  r.surfaces.refreshMenu({ needsYou: 1, paused: false });
  assert.equal(r.calls.at(-1)[1][0].label, "1 needs you");
  r.surfaces.refreshMenu({ needsYou: 0, paused: false });
  assert.deepEqual(r.calls.at(-1)[1].map(item => item.label), labels, "nothing waiting: no header");
  r.surfaces.refreshMenu({ needsYou: 3, paused: true });
  const paused = r.calls.at(-1)[1];
  assert.deepEqual(paused.map(item => item.label), ["Automations paused", "Resume automations", "New task for Chief"]);
  assert.equal(paused[0].enabled, false);
  paused[1].click();
  assert.deepEqual(r.tasks, ["resume"], "the Resume line resumes, it never pauses again");
  const calls = r.calls.length;
  r.surfaces.refreshMenu({ needsYou: 3, paused: true });
  assert.equal(r.calls.length, calls, "unchanged lines are not rebuilt on every beat");
  r.surfaces.refreshMenu({ needsYou: 3, paused: null });
  assert.deepEqual(r.calls.at(-1)[1].map(item => item.label), ["3 need you", ...labels], "an unknown pause state keeps the Pause line");
});

test("r196: the Windows jump list flips Pause to Resume with the resume task id", () => {
  const r = rig("win32");
  r.surfaces.refreshMenu({ needsYou: 2, paused: true });
  assert.deepEqual(r.calls.at(-1)[1].map(task => [task.arguments, task.title]),
    [["--murage-task=resume", "Resume automations"], ["--murage-task=new-chief", "New task for Chief"]]);
  assert.equal(parseMurageTask(["--murage-task=resume"]), "resume");
});

test("r196: the Windows overlay carries the number, one image per shown number, 99+ above 99", () => {
  const r = rig("win32");
  const asked = [];
  const surfaces = createBadgeSurfaces({ app: {}, Menu: {}, platform: "win32", prefs: () => r.prefs, t: undefined, window: () => r.win,
    overlayIcon: count => { asked.push(count); return r.icon; } });
  surfaces.apply({ needsYou: 7 });
  surfaces.apply({ needsYou: 0 });
  assert.deepEqual(asked, [7], "the overlay is asked for the number; zero shows no overlay");
  const draw = count => {
    const representations = [];
    badgeSurfaces.createUnreadBadgeIcon({ createEmpty: () => ({ addRepresentation: value => representations.push(value) }) }, count);
    return representations;
  };
  const white = ({ buffer }) => { let n = 0; for (let i = 0; i < buffer.length; i += 4) if (buffer.readUInt32LE(i) === 0xffffffff) n++; return n; };
  for (const [scale, image] of draw(2).entries()) assert.ok(white(image) > 0, `the number is drawn at scale ${scale + 1}`);
  const two = draw(2)[0], three = draw(3)[0], many = draw(250)[0];
  assert.notDeepEqual(two.buffer, three.buffer, "2 and 3 are different images");
  assert.deepEqual(many.buffer, draw(100)[0].buffer, "every count over 99 shows 99+");
  assert.notDeepEqual(many.buffer, draw(99)[0].buffer);
  assert.equal(badgeSurfaces.overlayLabel(250), "99+");
  assert.equal(badgeSurfaces.overlayLabel(42), "42");
});
