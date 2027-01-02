// Desktop release proof. A restore counts as proven only when the owner's whole
// data came back, was compared, and was compared again after Murage opened it.
// The nightly command and the full fault matrix are in scripts/backup-proof.md.
import { createInstallationRecoveryController } from "./installation-recovery-controller.mjs";
import { runInstallationRecoveryWorker } from "./installation-recovery-runner.mjs";
import { createServerChildLifecycle } from "./server-child-lifecycle.mjs";
import { afterAll, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { testAgeKeys } from "../server/testing/backup-fixture.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { seedPreservedSettings } from "../server/testing/restored-by-meaning.ts";
import { configure, from, identity, nextStart, profile, readerOf, restore, resume, samePlace, schedule, tree, utilityGone, windowsTools, writeCopy, writerOf } from "../server/testing/backup-proof.mjs";
import { differences, ownerData } from "../server/testing/backup-proof-data.mjs";
import { afterForget, forgotten, unexplained } from "../server/testing/backup-proof-rules.mjs";
import { cases as plan, mustRestore, steps } from "../server/testing/backup-proof-plan.mjs";
import { desktopHeaders, healthOk, onStrictMount, signalServer, startServer, waitExited } from "../server/testing/strict-fs.ts";
import { insertMemoryRecord } from "../server/memory/record-write.ts";
import { freePortBlock } from "../server/testing/ports.ts";
import { installationRecoveryCommand as recover } from "../server/installation-recovery-command.ts";
import { backupWaitSentence, captureFailureSentence } from "../shared/backup-capture-failure.mjs";
import { backupStartupDispatch } from "./backup-startup.mjs";
import { backupFailureNotice } from "./backup-failure-notice.mjs";
import { backupHeadline } from "../src/components/backups-section-ui.ts";
import "./recovery/messages.js";

const worker = fileURLToPath(new URL("../server/testing/backup-proof.mjs", import.meta.url));
const preload = new URL("../server/testing/backup-proof-preload.mjs", import.meta.url).href;
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// Everything the proof writes, the compile cache too, is under this one folder.
const outside = tmpdir(), beside = new Set(fs.readdirSync(outside));
const place = fs.mkdtempSync(join(outside, "murage-proof-"));
for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = place;
const cache = join(place, "cache");
afterAll(async () => {
  const left = fs.readdirSync(place).filter(name => name.startsWith("murage-encrypted-backup-test-"));
  // A process a stopped Murage had started may still be writing its compile cache as it ends: the shared clean-up tries again.
  await removeTempDir(place, { strict: true });
  expect(left, "a row left files behind").toEqual([]);
  expect(fs.readdirSync(outside).filter(name => !beside.has(name) && /murage/i.test(name)), "files outside the proof folder").toEqual([]);
});

async function open(run, data, base, phase) {
  const forget = phase === "forget", settle = phase === "settle";
  // The original belongs to the release that kept it; only a restored copy is opened by the restoring one.
  const version = settle ? writerOf(run.row) : phase.startsWith("restored") ? readerOf(run.row) : undefined;
  const port = await freePortBlock([0, 1], 19000, 20000);
  const home = join(run.root, "home");
  fs.mkdirSync(home, { recursive: true });
  const began = performance.now();
  const server = startServer(home, port, { NODE_ENV: "test", MURAGE_DATA_DIR: data, NODE_COMPILE_CACHE: cache, TMPDIR: place, TMP: place, TEMP: place,
    ...(process.platform === "win32" ? {} : { NODE_OPTIONS: "--import=" + preload }) }, join(tree(version), "server"));
  try {
    const ready = await healthOk(port, server);
    const seconds = Math.round((performance.now() - began) / 1000);
    if (!ready) {
      const said = server.out().split("\n").filter(Boolean).slice(-6).map(line => line.replace(/[^ ]{42,}/g, "...")).join("\n");
      expect.fail(server.exited() === undefined ? `Murage was still starting after ${seconds} s\n${said}` : `Murage does not open, exit ${server.exited()} after ${seconds} s\n${said}`);
    }
    // Health can be ready between slices of the summary rebuild. Compare finished indexes.
    if (!version && (settle || phase === "restored and opened")) {
      const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      try {
        const summary = db.prepare("SELECT done FROM transcript_index_state WHERE name='thread_summary'");
        await vi.waitFor(() => expect(summary.get()?.done).toBe(1));
      } finally { db.close(); }
    }
    if (forget) {
      const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, {
        method: "POST", headers: await desktopHeaders(port),
        body: JSON.stringify({ action: "forget", kind: "record", id: "after-copy" }),
      });
      expect(response.status, "owner Forget after capture").toBe(200);
    }
  } finally {
    if (server.exited() === undefined) signalServer(server, "SIGTERM");
    expect(await waitExited(server), "server exits").toBe(true);
  }
  if (!forget && !settle) same(base, ownerData(data), phase, run);
}

// A phone pairing cannot travel in a backup. Each new server seals its own run.
function installationState(base, after, phase, run) {
  if (phase === "refused") return base;
  const key = JSON.stringify(["phone-alarm:!run"]);
  const db = base["messages.db"], state = { ...db.transcript_index_state };
  const expected = { ...base, "messages.db": { ...db, transcript_index_state: state } };
  if (phase === "previous installation") {
    delete state[key];
  } else if (phase === "restored" || (phase === "restored and opened" && readerOf(run.row))) {
    delete state[key];
    delete expected["flux-memory-choice"];
  } else {
    const seal = after["messages.db"].transcript_index_state[key];
    expect(seal).toEqual({ name: "phone-alarm:!run", done: 1, cursor: expect.any(Number), skipped: expect.any(Number) });
    for (const n of [seal.cursor, seal.skipped]) expect(Number.isInteger(n) && n >= 0 && n < 2 ** 48).toBe(true);
    expect(seal).not.toEqual(state[key]);
    state[key] = seal;
    expected["flux-memory-choice"] = "sha256 " + createHash("sha256").update("new").digest("hex");
  }
  return expected;
}

/** Every difference that no named rule explains is a loss or an unwanted change. */
function same(base, after, phase, run) {
  base = installationState(base, after, phase, run);
  // The host's receipt key and enrollment must never travel with an installation.
  if (phase === "restored" || phase === "restored and opened") {
    const receipts = ["absence.json", "enrollment.json", "key", "snapshot.lock", "writer.lock"].map(name => "sentinel-io/" + name);
    const present = Object.keys(after).filter(name => name.startsWith("sentinel-io/")).sort();
    expect(present).toEqual(phase === "restored" || !base["sentinel-io/key"] ? [] : receipts);
    base = { ...base };
    for (const name of receipts) {
      if (phase === "restored") delete base[name];
      else if (base[name] && !name.endsWith(".lock")) {
        expect(after[name] !== base[name], name + " belongs to the new installation").toBe(true);
        base[name] = after[name];
      }
    }
  }
  const met = new Set(), left = unexplained(differences(base, after), base, after, phase, met);
  for (const gap of met) { gaps.add(gap); if (!run.gaps.includes(gap)) run.gaps.push(gap); }
  expect(left, `whole owner data, ${phase}`).toEqual([]);
}

it.each(["forgotten_mark_1026:", "follow_up_1029:"])("the restore proof catches a missing or changed %s row", name => {
  const snapshot = rows => ({ "messages.db": { transcript_index_state: rows } });
  const key = JSON.stringify([name + "fixture"]);
  const before = snapshot({ [key]: { done: 0 } });
  for (const after of [snapshot({}), snapshot({ [key]: { done: 1 } })]) {
    const changes = differences(before, after);
    expect(changes).toHaveLength(1);
    expect(unexplained(changes, before, after, "restored")).toEqual(changes);
  }
});

it.each([["forget_stamp_1026:", n => JSON.stringify([`${String(n).repeat(8)}-0000-4000-8000-000000000000`])], ["waiting_reply:", n => String(n).repeat(64)]])("the restore proof lets a %s row go only for one whole new one", (name, key) => {
  const snapshot = (...rows) => ({ "messages.db": { transcript_index_state: Object.fromEntries(rows.map(row => [JSON.stringify([row.name]), row])) } });
  const row = n => ({ name: name + key(n), done: 1, cursor: 0, skipped: 0 });
  const left = after => { const before = snapshot(row(1)), found = differences(before, after); expect(found).not.toEqual([]); return unexplained(found, before, after, "restored and opened"); };
  expect(left(snapshot(row(2)))).toEqual([]);
  for (const after of [snapshot(), snapshot(row(2), row(3)), snapshot({ ...row(2), done: 0 })]) expect(left(after)).not.toEqual([]);
});

it.each(["restored and opened", "forgotten and opened", "refused and opened"])("the restore proof accepts only the new notebook writer uptime when %s", phase => {
  const name = "notebook_run:" + "a".repeat(64), key = JSON.stringify([name]);
  const row = { name, done: 0, cursor: 1200, skipped: 0 };
  const snapshot = rows => ({ "messages.db": { transcript_index_state: rows } });
  const before = snapshot({ [key]: row }), after = snapshot({ [key]: { ...row, cursor: 1400 } });
  const left = (data, phase) => unexplained(differences(before, data), before, data, phase);
  expect(left(after, phase)).toEqual([]);
  expect(left(after, "restored")).toHaveLength(1);
  expect(left(after, "refused")).toHaveLength(1);
  for (const invalid of [{}, { [key]: { ...row, done: 1 } }, { [key]: { ...row, cursor: -2 } }, { [key]: { ...row, cursor: Number.MAX_SAFE_INTEGER } }]) {
    expect(left(snapshot(invalid), phase)).toHaveLength(1);
  }
});

it("attributes pending cleanup only to the forgotten record and its job", () => {
  const snapshot = id => ({ "messages.db": {
    memory_scope_bindings: { '["memory-revocation:job"]': { subject_id: "memory-revocation", intent: JSON.stringify({ id: "job", record: { id } }) } },
    memory_revocation_targets: {},
  } });
  for (const [kind, rev] of [["r", -1], ["terms", 1]]) {
    const before = snapshot("forgotten"), after = snapshot("forgotten");
    after["messages.db"].memory_revocation_targets[JSON.stringify(["job", kind, "forgotten", rev])] = { job_id: "job", kind, id: "forgotten", rev };
    const [line] = differences(before, after);
    expect(forgotten("forgotten", before, after, line)).toBe(true);
    expect(forgotten("other", before, after, line)).toBe(false);
    after["messages.db"].memory_scope_bindings = snapshot("other")["messages.db"].memory_scope_bindings;
    expect(forgotten("forgotten", before, after, line)).toBe(false);
  }
});

const gaps = new Set();

// Ballast consumes the whole dedicated mount. The Windows resolver is process-wide.
const cases = plan(process.env);
const testRow = cases.some(([, fault]) => fault === "full") || process.platform === "win32" ? it : it.concurrent;
const record = line => process.env.BACKUP_PROOF_RESULTS && fs.appendFileSync(process.env.BACKUP_PROOF_RESULTS, JSON.stringify(line) + "\n");
for (const [row, fault, step] of cases) record({ row, fault, step, outcome: "planned" });
testRow.each(cases)("%s / %s / %s", { timeout: 120000 }, async (row, fault, step) => {
  const began = performance.now(), verdict = {};
  try {
    await proveRow(row, fault, step, verdict);
    expect(verdict.outcome, "every row ends in one outcome").toMatch(/^(restored|restored without a file|refused)$/);
    console.info("PROOF", row, fault, step, verdict.outcome, verdict.failure ?? "-", verdict.note ?? "");
    record({ row, fault, step, ...verdict, seconds: Math.round((performance.now() - began) / 1000) });
  } catch (error) {
    const reason = String(error.message).split("\n").slice(0, 12).join("\n") + (error.actual instanceof Array ? "\n" + error.actual.slice(0, 20).join("\n") : "");
    record({ row, fault, step, ...verdict, outcome: /NOT REACHED|fault reached/.test(reason) ? "not reached" : verdict.outcome ?? "failed", red: true, reason, seconds: Math.round((performance.now() - began) / 1000) });
    throw error;
  }
});

// One red for a fault every row meets, instead of hiding it or painting every row with it.
it("no known gap is left in a restore", () => expect([...gaps]).toEqual([]));

async function proveRow(row, fault, step, verdict) {
  let failure;
  if (fault === "full") expect(onStrictMount, "NOT REACHED: dedicated small disk").toBe(true);
  const switching = !["first", "daily", "closed", "update"].includes(row);
  const { backupFixture } = await from(writerOf(row), "server/testing/backup-fixture.ts");
  const { parent: root, data: source, db } = backupFixture();
  const volume = fault === "full" ? fs.mkdtempSync("/strict/run-") : root;
  // The backup folder is the owner's choice and can be deep: 300 characters, past the old Windows limit wherever the test runs.
  const deep = Math.max(20, 300 - volume.length - "/archives".length - 2) / 2;
  const folder = fault === "long" ? join(volume, "a".repeat(Math.ceil(deep)), "b".repeat(Math.floor(deep)), "archives") : join(volume, "archives");
  const area = join(volume, "destination");
  const data = row === "same" ? join(area, "restored") : source;
  try {
    const versions = [undefined, writerOf(row), readerOf(row)].filter((value, at) => at === 0 || value);
    const age = process.platform === "win32" ? await windowsTools(root, versions) : testAgeKeys().ageExecutable;
    const run = { root, data, folder, area, row, fault, step, age, gaps: verdict.gaps = [] };
    seedPreservedSettings(source, db);
    const config = json(join(source, "config.json"));
    config.engineDiscovery = "explicit";
    // The archival fixture includes keys the live config reader does not have.
    delete config.newBots.engine;
    delete config.appearance;
    fs.writeFileSync(join(source, "config.json"), JSON.stringify(config));
    db.exec("INSERT INTO memory_scopes VALUES('scope','bot','bot','[]',0); INSERT INTO memory_scope_bindings VALUES('binding','scope','bot','bot',0,'granted','{}')");
    insertMemoryRecord(db, { id: "kept", version: 1, scopeId: "scope", kind: "fact", text: "The desk is oak.",
      assertion: "owner-statement", state: "active", validFrom: 1, createdAt: 1 });
    if (switching) insertMemoryRecord(db, { id: "after-copy", version: 1, scopeId: "scope", kind: "fact", text: "The desk was blue.",
      assertion: "owner-statement", state: "active", validFrom: 1, createdAt: 1 });
    db.close();
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(area, { recursive: true });
    if (row === "same") fs.cpSync(source, data, { recursive: true });
    const routines = ["one", "two"].map(id => ({ id, name: id, prompt: "Check " + id, botId: "bot", target: "bot",
      runOn: "ember", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1, 2] },
      durationMinutes: 30, nextRunAt: Date.now() + 86400000, createdAt: 1, updatedAt: 1 }));
    fs.writeFileSync(join(data, "routines.json"), JSON.stringify({ version: 1, routines, runs: [{ id: "run", routineId: "one", routineName: "one", prompt: "Check one",
      target: "bot", botId: "bot", runOn: "ember", scheduledFor: 1, createdAt: 1, startedAt: 1, finishedAt: 2, status: "completed", output: "All checked", seen: true }] }));
    fs.mkdirSync(join(data, "workspaces", "bot", "plans"), { recursive: true });
    fs.writeFileSync(join(data, "workspaces", "bot", "plans", "desk plan.md"), "# Plan\n");
    // An owner has used Murage before the first copy, with the release that writes it.
    await open(run, data, undefined, "settle");
    // The owner snoozed one item: a choice beside the search data made from the chats.
    const inbox = new DatabaseSync(join(data, "messages.db"));
    try { inbox.exec("INSERT INTO inbox_item_state(source_key, read_version, read_at, snoozed_until) VALUES('owner-choice', 'v', 1, 4102444800000)"); } finally { inbox.close(); }
    await configure(run);
    run.older = join(folder, row === "same" ? "older.zip" : "older.age");
    const previous = await writeCopy(run, run.older);
    expect(sha(run.older)).toBe(previous.sha256);
    fs.writeFileSync(join(data, "workspaces", "new.txt"), randomUUID());
    const saved = ownerData(data);
    expect(Object.keys(saved["routine runs"]), "the seeded run is in the history").toEqual(["run"]);
    // What a restore must give, and what a refusal must leave.
    let expected = saved, live = saved;
    if (switching) {
      run.archive = join(folder, row === "same" ? "current.zip" : "current.age");
      run.sha256 = (await writeCopy(run, run.archive)).sha256;
      expect(sha(run.archive)).toBe(run.sha256);
      await open(run, data, saved, "forget");
      fs.writeFileSync(join(data, "workspaces", "new.txt"), "after backup");
      live = ownerData(data);
      const reopened = installationState(saved, live, "forgotten and opened", run);
      const touched = unexplained(differences(reopened, live), reopened, live, "forgotten and opened").filter(line => !forgotten("after-copy", saved, live, line) && !line.startsWith("changed workspaces/new.txt"));
      expect(touched, "Forget changed only what the owner forgot").toEqual([]);
      expected = afterForget(saved, live);
      expect(JSON.stringify(live["messages.db"].memory_records), "the owner's Forget took the words away").not.toContain("The desk was blue.");
    }
    const edit = join(data, "workspaces", "report.md"), words = fs.readFileSync(edit);
    const request = join(root, "request");
    fs.writeFileSync(request, JSON.stringify(run));
    const killed = ["kill", "power"].includes(fault);
    const observeCrash = switching && killed && step === "open";
    let diagnostic = "", close, sentence;
    function launch() {
      const child = spawn(process.execPath, [worker, "trial", request], { windowsHide: true, stdio: ["ignore", observeCrash ? "pipe" : "ignore", "pipe"] });
      child.stderr.on("data", chunk => { diagnostic += chunk; });
      close = once(child, "close");
      return child;
    }
    if (observeCrash) sentence = await interruptedRestore(run, launch);
    else launch();
    await close;
    await utilityGone(root);
    const answered = fs.existsSync(join(root, "result"));
    // A crash of the utility process leaves the desktop to answer. A power cut, or a crash of a backup, answers nothing.
    expect(answered, "recovery worker answered " + diagnostic.slice(-600)).toBe(!(killed && (!switching || fault === "power")) || !fs.existsSync(join(root, "hit")));
    const trial = answered ? json(join(root, "result")) : {};
    verdict.failure = [trial.failure, trial.about].filter(Boolean).join(": ") || undefined;
    if (trial.refusedMoves?.length) verdict.moves = trial.refusedMoves;
    expect(trial.injection, "NOT REACHED: the fault could not be made").toBeUndefined();
    if (step !== "whole") expect(fs.existsSync(join(root, "hit")) && fs.readFileSync(join(root, "hit"), "utf8"), "fault reached").toBe(step);
    const drive = switching ? area : folder;
    if (fault === "gone" && fs.existsSync(drive + "-away")) {
      if (row === "same" && fs.existsSync(join(data, "restore-review.json"))) {
        // A replacement appeared while the original disk was away. Check both without overwriting either.
        await open(run, join(drive + "-away", "restored"), live, "refused and opened");
      } else {
        fs.rmSync(drive, { recursive: true, force: true });
        fs.renameSync(drive + "-away", drive);
      }
    }
    if (fault === "readonly") fs.chmodSync(drive, 0o700);
    if (fault === "full") fs.rmSync(join(drive, "ballast"), { force: true });
    if (fault === "power" && !answered) {
      const previousCopy = row === "same" && fs.readdirSync(area).find(name => name.endsWith(".previous"));
      const file = previousCopy ? join(area, previousCopy, "workspaces", "report.md") : edit;
      expect(fs.readFileSync(file).equals(Buffer.concat([words, Buffer.from("pending")]))).toBe(true);
      fs.truncateSync(file, words.length);
    }
    // The fault itself edits this one file; every other byte stays accounted for.
    const edited = !switching && fault === "change" || fault === "power" ? "workspaces/report.md" : undefined;
    expect(sha(run.older), "older backup untouched").toBe(previous.sha256);
    let restored = trial.result;
    if (!switching) {
      // The fault wrote exactly this word. After a power cut the test took its unflushed edit back.
      if (edited) live = { ...live, [edited]: "sha256 " + createHash("sha256").update(fault === "change" ? Buffer.concat([words, Buffer.from("changed")]) : words).digest("hex") };
      const { host, coordinator } = schedule(run);
      const decision = backupStartupDispatch({ host });
      expect(decision.blocked, "backup state readable at startup").toBe(false);
      if (decision.route === "offline") await host.resumeOffline();
      if (row !== "update") host.completeReturn();
      const status = await host.status(), state = coordinator.status(), receipt = state.lastVerified;
      const headline = backupHeadline(status, run.now ?? Date.parse("2026-09-13T09:01:00Z"));
      if (headline.verified || headline.title.startsWith("Backed up ")) expect(receipt, "no unverified success").toBeTruthy();
      if (row === "update") {
        const resumed = await resume(run, host).catch(() => null);
        if (receipt) expect(resumed?.status, "update resumed after proof").toBe("install-requested");
        const installs = join(root, "installs");
        expect(fs.existsSync(installs) ? fs.readFileSync(installs, "utf8") : "", "installer gate").toBe(receipt ? "1" : "");
      }
      if (receipt) {
        expect(receipt.jobId).toBe(state.job.id);
        expect(status.file).toBe("there");
        run.archive = join(folder, receipt.jobId + ".age");
        run.sha256 = receipt.sha256;
        expect(sha(run.archive), "verified bytes").toBe(receipt.sha256);
        const again = { ...run, fault: "clean", step: "whole" };
        restored = await restore(again).catch(error => { verdict.moves = again.observed?.refusedMoves; throw error; });
        expect(restored.snapshotId).toBe(receipt.snapshotId);
        const omitted = status.lastSkipped;
        if (fault === "lock" && !fs.existsSync(join(await nextStart(run), "workspaces", "report.md"))) {
          expect(omitted?.items?.map(item => item.path) ?? [], "the backup left out workspaces/report.md and does not name it").toContain("workspaces/report.md");
          verdict.note = "left out and named: workspaces/report.md";
          expected = { ...expected }; delete expected["workspaces/report.md"];
        } else expect(omitted?.count ?? 0, "nothing left out").toBe(0);
      } else {
        const notice = backupFailureNotice(state).body;
        sentence = status.waiting ? backupWaitSentence(status.waiting) : notice.action === "report" && captureFailureSentence(notice);
      }
    } else if (!restored) {
      if (row === "same" && fs.readdirSync(area).some(name => name.endsWith(".restore.json"))) {
        const refusal = await recover(["review", "--data-dir", data]).catch(error => error.code);
        expect(refusal).toBe("INTERRUPTED_RESTORE_REQUIRES_ROLLBACK");
        sentence = globalThis.murageRecoveryMessages.sentence(refusal);
        await recover(["rollback", "--data-dir", data]);
      }
      // The power went after the switch was complete: the paused restore is there, waiting for its review.
      if (row === "same" && fs.existsSync(join(data, "restore-review.json"))) restored = { status: "restored-review-required" };
      sentence ||= globalThis.murageRecoveryMessages.sentence(trial.failure ?? "INVALID_RECOVERY_RESULT");
    }
    const target = await nextStart(run);
    if (fault === "clean" && (restored || !switching)) expect(trial.seen, "all steps exercised").toEqual(steps(row));
    if (["change", "swap"].includes(fault) && switching && step === "open") expect(Boolean(restored), "an archive changed after its number was written was restored").toBe(false);
    if (fault === "race") {
      expect(typeof trial.second, "second start reached").toBe("boolean");
      expect(trial.second && Boolean(trial.result), "duplicate restore").toBe(false);
      if (!switching) expect(trial.second, "duplicate backup").toBe(false);
    }
    if (restored) {
      expect(restored.status).toBe("restored-review-required");
      if (row !== "same") expect(target, "the next start opens the restored copy").toSatisfy(place => !samePlace(place, data));
      if (edited && !switching) {
        const back = ownerData(target)[edited];
        expect([saved[edited], live[edited]], "the edited file is one of its two whole versions").toContain(back);
        expected = { ...expected, [edited]: back };
      }
      same(expected, ownerData(target), "restored", run);
      const original = row === "same" ? fs.readdirSync(area).filter(name => name.endsWith(".previous")).map(name => join(area, name)) : [data];
      expect(original, "the original is kept beside the restored copy").toHaveLength(1);
      // A separate restore invalidates the original pairing before Undo can select it.
      same(live, ownerData(original[0]), row === "same" || readerOf(row) ? "refused" : "previous installation", run);
      const { installationRecoveryCommand: command } = await from(readerOf(row), "server/installation-recovery-command.ts");
      const review = await command(["review", "--data-dir", target]);
      await command(["activate", "--data-dir", target, "--review-hash", review.reviewHash, "--acknowledge-notice", "yes"]);
      await open(run, target, expected, "restored and opened");
      verdict.outcome = verdict.note ? "restored without a file" : "restored";
      return;
    }
    expect(sentence || "", "owner sees the failure").toMatch(/[a-z]+ [a-z]+.*[.!?]/i);
    if (row !== "same") expect(fs.realpathSync(target), "the next start opens the original").toBe(fs.realpathSync(data));
    same(live, ownerData(data), "refused", run);
    await open(run, data, live, "refused and opened");
    verdict.outcome = "refused";
    if (mustRestore(row, fault, step)) expect.fail(`a restore that had to work was refused, the original is whole: ${verdict.failure} ${(trial.refusedMoves ?? []).join(", ")}`);
  } catch (error) {
    throw failure = error;
  } finally {
    if (db.isOpen) db.close();
    for (const dir of [area, folder]) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
    try {
      if (volume !== root) fs.rmSync(volume, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) { if (!failure) throw error; }
  }
}

// The parent survives a utility process crash. Check the message rendered by the recovery page.
async function interruptedRestore(run, launch) {
  const { JSDOM } = await import("jsdom");
  const encrypted = run.row !== "same";
  const action = encrypted ? "restore-encrypted-new" : "restore";
  const choose = () => ({ path: run.archive, name: "current" });
  const readIdentity = async () => identity(run).identity;
  const dispatch = () => runInstallationRecoveryWorker({
    fork: launch, args: [action], track: createServerChildLifecycle,
  });
  const controller = createInstallationRecoveryController({
    isTrustedSender: () => true, isAvailable: () => true, encryptedAvailable: () => true, confirm: () => true,
    chooseBackup: choose, chooseEncryptedBackup: choose, chooseRecoveryIdentity: () => ({ readIdentity }),
    planSeparate: () => ({ dataDirectory: join(profile(run), "restored") }), runEncryptedSeparate: dispatch,
    run: operation => operation === action ? dispatch() : recover([operation, "--archive", run.archive,
      ...(encrypted ? ["--age-tool", run.age] : [])], { readIdentity }),
  });
  const { selection } = await controller.handle(null, { action: encrypted ? "choose-encrypted-backup" : "choose-backup" });
  expect(selection?.sha256, "desktop preview").toBe(run.sha256);
  const state = await controller.handle(null, { action, selectionId: selection.id });
  expect(state.errorAction).toBe(action);
  expect(state.error).toBe("INVALID_RECOVERY_RESULT");
  const read = name => fs.readFileSync(new URL("./recovery/" + name, import.meta.url), "utf8");
  const dom = new JSDOM(read("index.html"), { runScripts: "outside-only" });
  const { window } = dom;
  try {
    window.murageRecovery = { action: name => controller.handle(null, { action: name }) };
    runInContext(read("messages.js"), dom.getInternalVMContext());
    runInContext(read("renderer.js"), dom.getInternalVMContext());
    await new Promise(resolve => setImmediate(resolve));
    const error = window.document.getElementById("error");
    expect(error.hidden).toBe(false);
    expect(error.dataset.code).toBe(state.error);
    return error.textContent;
  } finally { window.close(); }
}
