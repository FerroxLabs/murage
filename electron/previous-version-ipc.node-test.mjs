// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Settings > About & updates step back: the REAL ipcMain.handle statement lifted out of main.mjs,
// the REAL preload line, and stubs only for the app state behind them.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import vm from "node:vm";
import ts from "typescript";
import { helpStepBacks, previousRelease, stepBackTarget } from "./previous-release.mjs";
import { voiceFinishingDialog } from "./prepare-voice-finishing.mjs";
import { downgradeWorkPendingMessage } from "./prepare-work-pending.mjs";
import { DOWNGRADE_MEMORY_CHECKPOINTS, MEMORY_CHECKPOINTS_LINE } from "../server/memory/checkpoint-schema.ts";

function handler(state) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const tree = ts.createSourceFile("main.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const node = tree.statements.find(n => ts.isExpressionStatement(n) && n.getText(tree).startsWith('ipcMain.handle("update:prepare-previous-version"'));
  assert.ok(node, "handler present");
  const handlers = new Map();
  const prepare = async (...versions) => { state.calls += 1; state.versions = versions; };
  prepare.running = state.running;
  const sandbox = vm.createContext({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    app: { isPackaged: state.packaged ?? true, getVersion: () => state.version ?? "1.0.26" },
    previousRelease,
    prepareForPreviousVersion: prepare,
  });
  vm.runInContext(`var desktopRecoveryMode=${!!state.recovery}; var desktopShutdownStarted=${!!state.shutdown};`, sandbox);
  vm.runInContext(node.getText(tree), sandbox);
  return handlers.get("update:prepare-previous-version");
}

test("starts the step back and answers only {started:true}", () => {
  const state = { calls: 0 };
  assert.equal(JSON.stringify(handler(state)({})), '{"started":true}');
  assert.equal(state.calls, 1);
  // MAIN-RULING r261 (3): the version before this one, never the 1.0.18 default of the older Help item
  assert.deepEqual(state.versions, ["1.0.25"], "SETTINGS VERSION the button asks for 1.0.25");
  const next = { calls: 0, version: "1.0.27" };
  handler(next)({});
  assert.deepEqual(next.versions, ["1.0.26"], "SETTINGS VERSION at 1.0.27 the button asks for 1.0.26");
});

// The button names the release right before this app's own version (package.json, which the release preparation sets): the row goes red at a
// version bump until that release has a step back of its own and a gate that opens a folder with its shipped code.
test("asks for the release right before this app's own version, and the step back knows it", () => {
  const [major, minor, patch] = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version.split(/[.-]/).map(Number);
  const previous = `${major}.${minor}.${patch - 1}`;
  const state = { calls: 0, version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version };
  handler(state)({});
  assert.deepEqual(state.versions, [previous], "PREVIOUS VERSION the button names the release before this one");
  assert.ok(stepBackTarget(previous), "PREVIOUS VERSION prepareForPreviousVersion has its own step back for it");
  assert.equal(helpStepBacks(state.version)[0], previous, "PREVIOUS VERSION the Help menu offers it first");
  const gate = `server/downgrade-${previous.replaceAll(".", "")}-gate.test.ts`;
  assert.ok(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8").includes(`vitest.mjs run ${gate}`), `PREVIOUS VERSION CI runs ${gate}`);
});

test("is refused while recovery mode is active", () => {
  const state = { calls: 0, recovery: true };
  assert.equal(JSON.stringify(handler(state)({})), '{"started":false}');
  assert.equal(state.calls, 0);
});

test("is refused once a shutdown has started", () => {
  const state = { calls: 0, shutdown: true };
  assert.equal(JSON.stringify(handler(state)({})), '{"started":false}');
  assert.equal(state.calls, 0);
});

test("is refused while it is already running or in an unpackaged app", () => {
  for (const state of [{ calls: 0, running: true }, { calls: 0, packaged: false }]) {
    assert.equal(JSON.stringify(handler(state)({})), '{"started":false}');
    assert.equal(state.calls, 0);
  }
});

test("accepts no arguments", () => {
  const state = { calls: 0 };
  assert.throws(() => handler(state)({}, "anything"), /INVALID_REQUEST/);
  assert.throws(() => handler(state)({}, { force: true }), /INVALID_REQUEST/);
  assert.equal(state.calls, 0);
});

// 1.0.18: the REAL prepareForPreviousVersion lifted out of main.mjs. A held bot Post refuses the step back with
// DOWNGRADE_WORK_PENDING (the downgrade's own refusal, server/downgrade-102-schema.test.ts), and the dialog uses the reviewed pending-work copy.
async function prepareDialogs(refusal, ...asked) {
  const release = asked.length ? asked[0] : "1.0.18";
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const tree = ts.createSourceFile("main.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const node = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "prepareForPreviousVersion");
  assert.ok(node, "prepareForPreviousVersion present");
  // STARTUP-SILENT: the step back names its quit "automatic" before app.quit(), with the REAL noteShutdownCause lifted beside it.
  const noteCause = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "noteShutdownCause");
  assert.ok(noteCause, "noteShutdownCause present");
  const shown = []; let quit = 0; let causeAtQuit;
  let sandbox;
  sandbox = vm.createContext({
    app: { isPackaged: true, quit: () => { quit += 1; causeAtQuit = sandbox.shutdownCause; } },
    mainWindow: undefined,
    dialog: { showMessageBox: async (...args) => { const box = args.at(-1); shown.push(box); return { response: 0 }; } },
    runDesktopRecovery: typeof refusal === "function" ? refusal : async () => { throw refusal; },
    voiceFinishingDialog, downgradeWorkPendingMessage, stepBackTarget,
  });
  vm.runInContext("var desktopRecoveryMode=false; var desktopShutdownStarted=false; var desktopDataOwner=true; var desktopDataDir='/data'; var shutdownCause=null;", sandbox);
  vm.runInContext(noteCause.getText(tree), sandbox);
  // the 1.0.24 and 1.0.25 dialogs are the REAL constants beside it
  for (const n of tree.statements) if (ts.isVariableStatement(n) && /^STEP_BACK_10\d\d_/.test(n.declarationList.declarations[0].name.getText(tree))) vm.runInContext(n.getText(tree), sandbox);
  vm.runInContext(node.getText(tree), sandbox);
  await vm.runInContext(`prepareForPreviousVersion(${JSON.stringify(release)})`, sandbox);
  return { shown, quit, causeAtQuit };
}

test("a held bot Post refusing the step back shows the reviewed pending-work dialog", async () => {
  const held = Object.assign(new Error("You have 1 post from a bot still waiting for your answer. Post or decline it, then try again."), { code: "DOWNGRADE_WORK_PENDING" });
  const { shown, quit, causeAtQuit } = await prepareDialogs(held);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].message, "Murage will be ready for 1.0.18 once this is done.");
  assert.equal(shown[1].detail, "Your chats and memories are as they were. Murage can't go back to the earlier version while messages or a restore are pending. Finish or cancel the pending restore first, then send or cancel any waiting messages and try again.");
  assert.doesNotMatch(shown[1].detail, /Code:|DOWNGRADE_WORK_PENDING/);
  assert.equal(quit, 1);
  assert.equal(causeAtQuit, "automatic");
});

test("an unfinished restore refusing the step back tells the person to finish recovery in this version", async () => {
  const open = Object.assign(new Error("A restore has not finished."), { code: "DOWNGRADE_RESTORE_OPEN" });
  const { shown, quit, causeAtQuit } = await prepareDialogs(open);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].detail, "Your chats and memories are as they were. A restore has not finished. Open this version of Murage to finish recovery, then try going back to the earlier version.");
  assert.doesNotMatch(shown[1].detail, /Code:|DOWNGRADE_RESTORE_OPEN/);
  assert.equal(quit, 1);
  assert.equal(causeAtQuit, "automatic");
});

// r7: memory checkpoints an older build cannot read refuse the step back with their own code; the desktop names it in plain words (no "Code:")
test("memory checkpoints refusing the step back show the plain checkpoint line", async () => {
  const kept = Object.assign(new Error(MEMORY_CHECKPOINTS_LINE), { code: DOWNGRADE_MEMORY_CHECKPOINTS });
  const { shown, quit } = await prepareDialogs(kept);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].detail, `Your chats and memories are as they were. ${MEMORY_CHECKPOINTS_LINE}`, "DESKTOP CKPT the checkpoint refusal's line");
  assert.doesNotMatch(shown[1].detail, /Code:|DOWNGRADE_MEMORY_CHECKPOINTS/);
  // r8 (MAIN): a refusal no waiting ends never says "once this is done"; its title says plainly that it cannot go back
  assert.equal(shown[1].message, "Murage can't go back to 1.0.18.", "DESKTOP NEVER the permanent refusal's title");
  assert.match(shown[1].detail, /Help > Prepare to reinstall Murage 1\.0\.24\.$/, "DESKTOP WAYOUT the checkpoint line names the way that is left");
  assert.equal(quit, 1);
});

// r8 (MAIN): an open limit card and a reviewed change still applying each get their own line; a refusal that ends keeps its title
for (const [reason, line] of [
  ["limit-card", "A limit card is still open, or the choice made on it is still running. Answer or cancel the card in its chat, let the choice finish, then try again."],
  ["write-applying", "A reviewed change is still being applied. Let it finish and check its result in its chat, then try again."],
]) test(`a ${reason} refusal shows its own line`, async () => {
  const { shown, quit } = await prepareDialogs(Object.assign(new Error("DOWNGRADE_WORK_PENDING"), { code: "DOWNGRADE_WORK_PENDING", reason }));
  assert.equal(shown.length, 2);
  assert.deepEqual({ message: shown[1].message, detail: shown[1].detail }, { message: "Murage will be ready for 1.0.18 once this is done.", detail: `Your chats and memories are as they were. ${line}` }, `DESKTOP REASON ${reason}`);
  assert.equal(quit, 1);
});

// r9 (MAIN): a failover row is kept for good and has no card behind it: its own line, and the title that says it cannot go back
test("a limit-failover refusal shows its own line and says it cannot go back", async () => {
  const { shown, quit } = await prepareDialogs(Object.assign(new Error("DOWNGRADE_WORK_PENDING"), { code: "DOWNGRADE_WORK_PENDING", reason: "limit-failover" }));
  assert.equal(shown.length, 2);
  assert.deepEqual({ message: shown[1].message, detail: shown[1].detail }, { message: "Murage can't go back to 1.0.18.", detail: "Your chats and memories are as they were. A chat here once moved to its bot's backup when it hit a limit, and 1.0.18 and earlier can't read this version's record of that move, so Murage can't go back that far. To go back, choose Help > Prepare to reinstall Murage 1.0.24." }, "DESKTOP FAILOVER");
  assert.doesNotMatch(shown[1].detail, /card|try again/, "DESKTOP FAILOVER names no card and no wait");
  assert.equal(quit, 1);
});

// Drive the actual offline command, then pass its refusal through the real desktop dialog function.
// Each fixture starts with neither messages.db nor routines.json.
for (const phase of ["armed", "captured", "swapped", "unreadable", null]) {
  test(`missing database and routines with journal ${phase ?? "absent"}: the desktop reports the command result`, async () => {
    const data = mkdtempSync(join(tmpdir(), "murage-previous-version-"));
    try {
      const journal = phase === null ? null : phase === "unreadable" ? "{ torn" : JSON.stringify({ version: 1, id: "job-X", archiveId: "arc1", source: "local", phase, at: 1_800_000_000_000 });
      if (journal !== null) writeFileSync(join(data, "restore-job.json"), journal);
      let result;
      const { shown } = await prepareDialogs(async (operation) => {
        assert.equal(operation, "memory-downgrade");
        const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));
        const child = await promisify(execFile)(process.execPath, [cli, operation, "--data-dir", data, "--to", "10"], { timeout: 20_000 }).catch(error => error);
        assert.equal(child.code, 1);
        assert.equal(child.stdout, "");
        result = JSON.parse(child.stderr);
        throw Object.assign(new Error(result.message), { code: result.error });
      });
      assert.equal(shown.length, 2);
      assert.equal(result?.ok, false);
      assert.equal(result?.error, phase === null ? "MEMORY_DATABASE_MISSING" : "DOWNGRADE_RESTORE_OPEN");
      if (phase === null) {
        // MAIN RULING b63dd2f29e: the default rollback now targets the previous release, 1.0.18.
        assert.equal(shown[1].message, "Ready for Murage 1.0.18.");
      } else {
        assert.ok(shown.every(box => !/^Ready/.test(box.message)));
        assert.equal(shown[1].type, "warning");
        assert.equal(shown[1].detail, "Your chats and memories are as they were. A restore has not finished. Open this version of Murage to finish recovery, then try going back to the earlier version.");
        assert.equal(readFileSync(join(data, "restore-job.json"), "utf8"), journal);
      }
      assert.equal(existsSync(join(data, "messages.db")), false);
      assert.equal(existsSync(join(data, "routines.json")), false);
    } finally { removeTempDirSync(data); }
  });
}

// A Windows build without its engine addon says so when server/procs.ts loads. Callers of this command parse its whole stderr as JSON.
test("on Windows the recovery command's stderr is its one JSON error line and nothing else", async () => {
  const data = mkdtempSync(join(tmpdir(), "murage-recovery-stderr-"));
  try {
    const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));
    const windows = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`;
    const child = await promisify(execFile)(process.execPath, ["--import", windows, cli, "memory-downgrade", "--data-dir", data, "--to", "10"], { timeout: 20_000 }).catch(error => error);
    assert.equal(child.code, 1);
    const lines = child.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 1, child.stderr);
    assert.equal(JSON.parse(lines[0]).error, "MEMORY_DATABASE_MISSING");
  } finally { removeTempDirSync(data); }
});

test("a voice reply still finishing refuses the step back with the minutes left, as finishing up, not an error", async () => {
  const finishing = Object.assign(new Error("Murage is finishing a voice reply. Try again in about 4 min."), { code: "DOWNGRADE_VOICE_FINISHING_4" });
  const { shown, quit, causeAtQuit } = await prepareDialogs(finishing);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].type, "info");
  assert.equal(shown[1].message, "Murage is finishing a voice reply.");
  assert.equal(shown[1].detail, "Try again in about 4 min. Your chats and memories are as they were.");
  assert.deepEqual(shown[1].buttons, ["Quit"]);
  assert.doesNotMatch(shown[1].detail, /Code:|error/i);
  assert.equal(quit, 1);
  assert.equal(causeAtQuit, "automatic");
});

test("the preload exposes it as a call with no arguments", () => {
  const preload = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  assert.match(preload, /preparePreviousVersion: \(\) => ipcRenderer\.invoke\("update:prepare-previous-version"\)/);
});

test("the downgrade dialog names unfinished calls and the preserved phone history folder", async () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const tree = ts.createSourceFile("main.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const node = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "prepareForPreviousVersion");
  for (const failure of [undefined, "PHONE_CALLS_PENDING", "PHONE_CALLS_UNREADABLE"]) {
    const dialogs = [];
    const sandbox = vm.createContext({
      app: { isPackaged: true, quit() {} }, mainWindow: undefined,
      noteShutdownCause: () => {}, // b9 STARTUP-SILENT names the step-back quit; test 7 checks the real function
      desktopRecoveryMode: false, desktopShutdownStarted: false, desktopDataOwner: {}, desktopDataDir: "/fixture",
      dialog: { showMessageBox: async options => { dialogs.push(options); return { response: 0 }; } },
      voiceFinishingDialog, downgradeWorkPendingMessage, stepBackTarget,
      runDesktopRecovery: async () => { if (failure) throw Object.assign(new Error(failure), { code: failure }); return { phoneCallsPreservedAt: "/fixture-preserved" }; },
    });
    vm.runInContext(node.getText(tree), sandbox);
    await vm.runInContext('prepareForPreviousVersion("1.0.18")', sandbox);
    const last = dialogs.at(-1);
    if (failure) {
      assert.equal(last.type, "warning");
      assert.match(last.detail, /phone call/i);
      assert.doesNotMatch(last.message, /^Ready/);
    } else assert.match(last.detail, /\/fixture-preserved.*restore/);
  }
});

test("H283 folder Forget and pending bot creation use the approved step-back dialogs", async () => {
  for (const [reason, title, words] of [
    ["folder-forget", "Murage can't go back to 1.0.18.", "Murage keeps a record of folders it must ask you about again before it trusts them. 1.0.18 and earlier can't keep that record, so Murage can't go back that far. Nothing was changed."],
    ["bot-create-open", "Murage will be ready for 1.0.18 once this is done.", "Murage has not finished adding a bot. Reopen this version of Murage, let it finish starting, then quit and try again. Nothing was changed."],
  ]) {
    const { shown } = await prepareDialogs(Object.assign(new Error(reason), { code: "DOWNGRADE_WORK_PENDING", reason }));
    assert.equal(shown.at(-1).message, title);
    assert.ok(shown.at(-1).detail.endsWith(words), reason);
  }
});

for (const release of ["1.0.26", "1.0.27", "1.0.28"]) test(`${release} is prepared as ${release}: named in every dialog, --to 16, then Murage quits`, async () => {
  const runs = [];
  const { shown, quit } = await prepareDialogs(async (...run) => { runs.push(run); return { ok: true, operation: "memory-step-back", memoryFormat: { from: 16, to: 16 } }; }, release);
  assert.equal(JSON.stringify(runs), '[["memory-downgrade",{"to":"16"}]]');
  assert.deepEqual(shown.map(box => box.message), [`Prepare to reinstall Murage ${release}?`, `Ready for Murage ${release}.`]);
  assert.equal(shown[0].detail, `Murage will close. Your chats and memories stay as they are. After Murage closes, install ${release}.`);
  assert.equal(quit, 1);
  const card = await prepareDialogs(Object.assign(new Error("fixture"), { code: "STEP_BACK_SKILL_CARD_OPEN" }), release);
  assert.equal(card.shown[1].detail, "Your chats and memories are as they were. A bot asked to change a skill and is waiting for your answer. Reopen this version of Murage, answer its card, then try again.");
  for (const release of ["1.0.28", "1.0.27", "1.0.26", "1.0.25", "1.0.24"]) {
    const uncertain = await prepareDialogs(Object.assign(new Error("fixture"), { code: "STEP_BACK_SKILL_CHANGE_UNCONFIRMED" }), release);
    assert.deepEqual([uncertain.shown[1].message, uncertain.shown[1].detail], [`Murage can't go back to ${release}.`, `Your chats and memories are as they were. Murage couldn't confirm the skill change, so preparation stopped.`]);
    const unsaved = await prepareDialogs(Object.assign(new Error("fixture"), { code: "STEP_BACK_SKILL_RECORD_UNSAVED" }), release);
    assert.deepEqual([unsaved.shown[1].message, unsaved.shown[1].detail], [`Murage will be ready for ${release} once this is done.`, "Your chats and memories are as they were. Murage could not confirm that its record of a skill change is saved on disk. Close other programs that use Murage's data folder, then try again. Nothing was changed."]);
    const unsent = await prepareDialogs(Object.assign(new Error("fixture"), { code: "STEP_BACK_NOT_SENT" }), release);
    assert.deepEqual([unsent.shown[1].message, unsent.shown[1].detail], [`Murage will be ready for ${release} once this is done.`, `Your chats and memories are as they were. Murage could not make sure that messages shown as Not sent stay unsent in ${release}. Free up some disk space, open this version of Murage again, then try again. Nothing was changed.`]);
  }
  const stopped = await prepareDialogs(Object.assign(new Error("fixture"), { code: "MEMORY_FORGET_UNFINISHED" }), "1.0.26");
  assert.equal(stopped.shown[1].message, "Murage will be ready for 1.0.26 once this is done.");
  assert.match(stopped.shown[1].detail, /A forget is not finished yet\. Open this version of Murage again so it finishes, then try again\./);
});

test("a version with no step back is refused in one plain sentence: nothing runs, Murage stays open", async () => {
  for (const [version, name] of [["1.0.29", "1.0.29"], ["1.0.99", "1.0.99"], ["1.0.17", "1.0.17"], ["toString", "toString"], [null, "the previous version"], [undefined, "the previous version"]]) {
    const runs = [];
    const { shown, quit } = await prepareDialogs(async (...run) => { runs.push(run); return {}; }, version);
    assert.deepEqual({ runs, quit, shown: shown.map(({ type, message, detail }) => [type, message, detail]) },
      { runs: [], quit: 0, shown: [["warning", `Murage can't go back to ${name}.`, "This version of Murage can't prepare your data for it. Nothing was changed."]] }, `UNKNOWN VERSION ${version}`);
  }
});

test("the previous release comes from the app's version, and Help lists it first without repeating one", () => {
  assert.deepEqual(["1.0.26", "1.0.27", "1.0.27-beta.2", "1.0.28", "1.1.0", "", undefined].map(previousRelease), ["1.0.25", "1.0.26", "1.0.26", "1.0.27", null, null, null]);
  assert.deepEqual(helpStepBacks("1.0.26"), ["1.0.25", "1.0.24", "1.0.18", "1.0.2"]);
  assert.deepEqual(helpStepBacks("1.0.27"), ["1.0.26", "1.0.25", "1.0.24", "1.0.18", "1.0.2"]);
  assert.deepEqual(helpStepBacks("1.0.29"), ["1.0.28", "1.0.27", "1.0.26", "1.0.25", "1.0.24", "1.0.18", "1.0.2"]);
  assert.deepEqual(helpStepBacks("1.0.28"), ["1.0.27", "1.0.26", "1.0.25", "1.0.24", "1.0.18", "1.0.2"]);
});
