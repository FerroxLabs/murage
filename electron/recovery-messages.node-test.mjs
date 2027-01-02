import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const context = {}; context.globalThis = context;
vm.runInNewContext(readFileSync(new URL("./recovery/messages.js", import.meta.url), "utf8"), context);
const { messages, captureMessages, fallback, sentence, undoRetry, restoreRetry } = context.murageRecoveryMessages;

test("backup folder permissions and invalid key locations have plain actionable copy", () => {
  for (const action of [undefined, "backup", "backup-encrypted"]) {
    assert.match(sentence("BACKUP_PATH_TOO_LONG", { action }), /too long.*shorter.*folder/i);
    assert.equal(sentence("BACKUP_FOLDER_NOT_WRITABLE", { action }), "Murage can't write a file the backup needs. Choose a backup folder you can write to, or fix the permissions on that folder and on the folder that holds Murage's data.");
    assert.equal(sentence("BACKUP_RECOVERY_KEY_LOCATION_INVALID", { action }), "That location can't be used. Choose another folder; nothing was saved.");
  }
  assert.equal(sentence("BACKUP_STATE_SAVE_FAILED"), "Murage could not save its backup state. Check available disk space and folder permissions, then choose Return to workspace again.");
});

// Every refusal code the recovery path can raise, read from the code that
// raises it, so a new one without a sentence fails here.
function raisedCodes() {
  const root = new URL("..", import.meta.url);
  const files = [
    ...readdirSync(new URL("server/", root)).filter(name => /^installation-.*\.ts$/.test(name) && !name.includes(".test.")).map(name => new URL(`server/${name}`, root)),
    ...readdirSync(new URL("electron/", root)).filter(name => /^installation-recovery-.*\.mjs$/.test(name) && !name.includes("test")).map(name => new URL(`electron/${name}`, root)),
    new URL("scripts/installation-recovery-worker.ts", root), new URL("electron/backup-mode.mjs", root),
  ];
  const codes = new Set();
  for (const file of files) for (const match of readFileSync(file, "utf8").matchAll(/(?:fail|refuse|Error)\("([A-Z][A-Z0-9]*_[A-Z0-9_]+)"|code: ?"([A-Z][A-Z0-9]*_[A-Z0-9_]+)"/g)) codes.add(match[1] ?? match[2]);
  for (const test of ["PRIVATE_CREDENTIAL_CANARY", "PRIVATE_ERROR_CANARY"]) codes.delete(test);
  return [...codes];
}

test("every recovery refusal has its own plain sentence", () => {
  const missing = raisedCodes().filter(code => !Object.hasOwn(messages, code));
  assert.deepEqual(missing, []);
});

test("no sentence shows a code, tool jargon, an em dash or safe", () => {
  assert.equal(typeof undoRetry, "string");
  assert.equal(typeof restoreRetry, "string");
  for (const text of [...Object.values(messages), ...Object.values(captureMessages), fallback, undoRetry, restoreRetry]) {
    assert.doesNotMatch(text, /[A-Z]{2,}_[A-Z_]+|age-keygen|fidelity|—|\bsaf(?:e|ely)\b/i, text);
    assert.match(text, /\.$/, text);
  }
  assert.equal(sentence("SOMETHING_NEW"), fallback);
  assert.match(sentence("AGE_PROCESS_FAILED"), /recovery key/);
});

// 1.0.6: the one name a restore refuses is its own record, never a damaged file,
// and the sentence says what to choose instead.
test("a backup holding Murage's own restore notes is named as that, not as damaged", () => {
  const text = sentence("RESERVED_RESTORE_COMPONENT", { action: "restore-encrypted-new" });
  assert.match(text, /restore notes/);
  assert.match(text, /nothing was restored/);
  assert.match(text, /Choose a backup file Murage made/);
  assert.doesNotMatch(text, /damaged or incomplete/);
});

// 0.1.60 audit A-03: making a backup from the Backup mode page can stop with
// codes the restore side uses too. It must never read as a failed restore.
test("a failed backup on the Backup mode page is never described as a restore", async () => {
  const { BACKUP_CAPTURE_CODES } = await import("../shared/backup-capture-failure.mjs");
  for (const action of ["backup", "backup-encrypted"]) for (const code of [...BACKUP_CAPTURE_CODES, "UNSAFE_SNAPSHOT_ENTRY", "NONPORTABLE_SNAPSHOT_PATH"]) {
    assert.doesNotMatch(sentence(code, { action, backupMode: true }), /nothing was restored|backup file is damaged|choose another backup|restore in one go/i, `${action}: ${code}`);
  }
  // The same codes during a restore keep the restore wording.
  assert.match(sentence("UNSAFE_ARCHIVE_PATH", { action: "restore-encrypted-new" }), /nothing was restored/);
});

test("a sentence names the item in the data folder when the refusal has one, and nothing else", () => {
  assert.match(sentence("UNSAFE_SNAPSHOT_ENTRY", { action: "backup", path: "channels/slack/odd" }), /The item is channels\/slack\/odd in Murage's data folder\.$/);
  for (const path of ["/Users/sam/.ssh/id_rsa", "C:\\Users\\sam", "../outside", "~/x", "a\nb"]) assert.doesNotMatch(sentence("UNSAFE_SNAPSHOT_ENTRY", { action: "backup", path }), /The item is/);
});

test("a refused database object is named on the recovery page, in the words of the backup notice", async () => {
  const { captureFailureSentence } = await import("../shared/backup-capture-failure.mjs");
  const object = { type: "table", name: "fixture_extra" };
  for (const action of ["backup", "backup-encrypted"]) {
    const shown = sentence("DATABASE_SCHEMA_UNSUPPORTED", { action, object });
    assert.match(shown, /couldn't back up the table fixture_extra in your conversation database\./);
    assert.ok(captureFailureSentence({ stage: "capture", code: "DATABASE_SCHEMA_UNSUPPORTED", object }).endsWith(shown));
  }
  // a restore keeps its own words, and an object that is not a plain name is never shown
  assert.doesNotMatch(sentence("DATABASE_SCHEMA_UNSUPPORTED", { action: "restore", object }), /fixture_extra/);
  assert.doesNotMatch(sentence("DATABASE_SCHEMA_UNSUPPORTED", { action: "backup", object: { type: "table", name: "a b" } }), /a b/);
});

// 0.1.60 audit IPC-L3: the retry button reads "Return to workspace" only in
// Backup mode; the ordinary recovery window calls it "Retry startup".
test("the ownership sentence names the button each window shows", () => {
  const html = readFileSync(new URL("./recovery/index.html", import.meta.url), "utf8");
  const renderer = readFileSync(new URL("./recovery/renderer.js", import.meta.url), "utf8");
  // MAIN RULING c45c8358c4: the ordinary retry button gained an id for focused recovery actions.
  assert.match(html, /data-action="retry" id="retry-startup">Retry startup</);
  // MAIN RULING 4f033c5f1d (BOOT-INDEX): one-time index recovery has its own
  // Open Murage again action; ordinary recovery still names Retry startup.
  assert.match(renderer, /\(state.context\?\.backupMode\|\|state.context\?\.updatePause\)\?"Return to workspace":state.context\?\.oneTimeStep\?"Open Murage again":"Retry startup"/);
  assert.match(sentence("RECOVERY_OWNERSHIP_REQUIRED", { backupMode: false }), /choose Retry startup\.$/);
  assert.match(sentence("RECOVERY_OWNERSHIP_REQUIRED", { backupMode: true }), /choose Return to workspace\.$/);
});

test("incomplete backup warnings keep old message identifiers off both pages", async () => {
  const { incompleteBackup } = await import("../shared/backup-skipped.mjs");
  const warnings = [incompleteBackup, context.murageRecoveryMessages.incompleteBackup];
  const skipped = path => ({ count: 1, items: [{ path, reason: "unreadable" }] });
  for (const warn of warnings) {
    const receipt = skipped("messages.db/conversation thread-one/message row-one");
    const line = warn(receipt);
    assert.match(line, /not complete.*1 message/);
    assert.doesNotMatch(line, /thread-one|row-one/);
    const incompleteReceipt = warn({ ...receipt, count: 2 });
    assert.match(incompleteReceipt, /not complete.*2 items/);
    assert.doesNotMatch(incompleteReceipt, /thread-one|row-one/);
    assert.match(warn(skipped("projects/draft.txt")), /projects\/draft\.txt/);
  }
});

// 0.1.60 audit A-01: what a backup left out is listed in the same words on
// the Backup mode page and the Backups page.
test("skipped items read the same on the Backup mode page and the Backups page", async () => {
  const { backupSkippedLines } = await import("../shared/backup-skipped.mjs");
  const samples = [
    { count: 3, items: [{ path: "workspaces/mira/site/node_modules", reason: "rebuildable" }, { path: "workspaces/mira/notes 10:30.md", reason: "unreadable" }, { path: "attachments/x", reason: "special" }], bots: { mira: "Mira" } },
    { count: 1200, items: [{ path: "workspaces/b1/photos/a.jpg", reason: "file-limit" }], bots: {} },
    { count: 1, items: [{ path: "workspaces/b1/linked", reason: "linked-folder" }] },
    { count: 2, items: [{ path: "config.json.bak-20260918-openaicompat", reason: "unrecognised" }, { path: "env copy", reason: "unrecognised" }] },
    { count: 2, items: [{ path: "messages.db", reason: "recovered-rows" }, { path: "attachments/x", reason: "special" }] },
    { count: 2, items: ["notify-origin.json", "notify-surfaces.json"].map(path => ({ path, reason: "unrecognised" })) },
    null, { count: 0, items: [] },
  ];
  for (const sample of samples.filter(sample => sample?.count)) {
    assert.equal(context.murageRecoveryMessages.skippedLines(sample).at(-1), "Backups exclude documents saved only inside a Local VM.");
  }
  for (const sample of samples) assert.deepEqual([...context.murageRecoveryMessages.skippedLines(sample)], backupSkippedLines(sample));
  assert.match(backupSkippedLines(samples[5])[0], /notify-origin.json \(notification defaults\).*notify-surfaces.json \(your notification settings\)/);
  // GitHub #50: rows SQLite recovered stay on this computer, and the owner reads exactly that.
  assert.deepEqual(backupSkippedLines(samples[4]), ["Recovered database fragments were not included. They are still on this computer.", "Skipped 1 item in Murage's data folder: attachments/x (not a regular file).", "Backups exclude documents saved only inside a Local VM."]);
  // 1.0.4: a name Murage does not recognise is left out, and the line says only that, and where it is.
  assert.deepEqual(backupSkippedLines(samples[3]), [
    "Skipped 2 items in Murage's data folder: config.json.bak-20260918-openaicompat (not recognised by Murage, so the backup leaves it out; it stays where it is, so move it somewhere you keep your files if it matters), env copy (not recognised by Murage, so the backup leaves it out; it stays where it is, so move it somewhere you keep your files if it matters).",
    "Backups exclude documents saved only inside a Local VM.",
  ]);
  for (const line of samples.flatMap(sample => backupSkippedLines(sample))) assert.doesNotMatch(line, /current file is backed up|[Kk]ept in the backup|\b(?:un)?safe(?:ty)?\b/);
  assert.deepEqual(backupSkippedLines(samples[0]), [
    "Skipped 2 items in Mira's folder: site/node_modules (installed packages or a cache, reinstall them after a restore), notes 10:30.md (couldn't be read).",
    "Skipped 1 item in Murage's data folder: attachments/x (not a regular file).",
    "Backups exclude documents saved only inside a Local VM.",
  ]);
  for (const line of samples.flatMap(sample => backupSkippedLines(sample))) assert.doesNotMatch(line, /—|[A-Z]{2,}_[A-Z_]+/);
});

// 1.0.18: DOWNGRADE_WORK_PENDING also refuses for a held or posting bot Post (296e04a04), so the sentence names messages and
// bot posts and every way out (send, post or decline), never "send or cancel" alone.
test("1.0.18: work still waiting before a step back names messages and bot posts", () => {
  assert.equal(sentence("DOWNGRADE_WORK_PENDING"), "Some messages, bot posts or other work are still waiting. Open Murage, send, post or decline what is waiting, let the rest finish, then try again.");
  assert.doesNotMatch(sentence("DOWNGRADE_WORK_PENDING"), /send or cancel/i);
});

test("1.0.12: a full disk names both drives, in a backup and in a restore, and never the recovery key", () => {
  for (const action of ["backup-encrypted", "restore-encrypted-new", "inspect-encrypted"]) {
    const text = sentence("BACKUP_DISK_FULL", { action });
    assert.equal(text, "There isn't enough free space to finish. Free up space on this computer's drive and on the drive that holds your backup folder, then try again.");
  }
});

test("T20 update gate codes use the exact recovery sentences",async()=>{
 const {updateRecoveryCopy}=await import("./update-recovery-copy.mjs");
 const context={};vm.runInNewContext(readFileSync(new URL("./recovery/messages.js",import.meta.url),"utf8"),context);
 for(const code of ["BACKUP_UPGRADE_STAGED","BACKUP_UPGRADE_REVIEW_REQUIRED","BACKUP_UPGRADE_CLEANUP_FAILED","BACKUP_UPGRADE_ACTION_UNAVAILABLE"])assert.equal(context.murageRecoveryMessages.sentence(code),updateRecoveryCopy[code]);
});

// rv-memgate1o item 4 (cl-restoreforget1): a restore refused because the installation's memory records could not be read for a moment
// (memory/ledger-read.ts) says nothing changed and to try again; any other preparation failure keeps its own sentence.
test("a restore refused on a busy memory file says nothing changed and to try again", () => {
  for (const action of ["restore", "restore-separate", "restore-encrypted-new"]) {
    const text = sentence("RESTORE_PREPARATION_FAILED", { action, path: "messages.db" });
    assert.equal(text, restoreRetry);
    assert.match(text, /nothing was restored/);
    assert.match(text, /then try again\.$/);
  }
  assert.equal(sentence("RESTORE_PREPARATION_FAILED", { action: "restore" }), messages.RESTORE_PREPARATION_FAILED);
  assert.notEqual(sentence("RESTORE_PREPARATION_FAILED", { action: "rollback", path: "messages.db" }), restoreRetry);
});

test("core carry refusals give retry guidance for a busy file and support guidance for permanent damage", () => {
  const retry = sentence("RESTORE_ROLLBACK_FAILED", { action: "rollback", path: "memcore.db" });
  assert.match(retry, /Nothing was moved.*try again/);
  for (const action of ["restore", "restore-separate", "restore-encrypted-new", "rollback"]) {
    const support = sentence("RESTORE_CORE_FORGETS_SUPPORT", { action, path: "messages.db" });
    assert.match(support, /Contact support/);
    assert.doesNotMatch(support, /try again/);
    if (action === "rollback") {
      assert.match(support, /^This installation's older memory file/);
      assert.match(support, /Keep using the restored copy/);
    } else assert.match(support, /^The backup's older memory file/);
  }
});

test("deep backups and held restore folders say how to continue", () => {
  assert.match(sentence("BACKUP_FOLDER_TOO_LONG", { action: "backup-encrypted" }), /folder.*too long.*shorter/i);
  assert.match(sentence("RESTORE_FOLDER_BUSY", { action: "restore" }), /2 seconds.*original.*try again/i);
  assert.match(sentence("RESTORE_FOLDER_BUSY_UNDO", { action: "restore" }), /2 seconds.*original.*Undo a restore/i);
  assert.match(sentence("RESTORE_FOLDER_BUSY_UNDO", { action: "rollback" }), /Undo a restore/);
  for (const action of ["restore-separate", "restore-encrypted-new"]) {
    assert.doesNotMatch(sentence("RESTORE_FOLDER_BUSY_UNDO", { action }), /Undo a restore/);
  }
});

test("large list gives an actionable contents limit and check names the free space up front",()=>{
  assert.match(sentence("BACKUP_MANIFEST_TOO_LARGE",{action:"backup-encrypted"}),/contents list.*shorten/i);
  const page=readFileSync(new URL("./recovery/index.html",import.meta.url),"utf8");
  assert.match(page.split('id="choose"')[0],/free space.*check.*restore/i);
});

test("not complete in a restore preview with the missing file and count",async()=>{
  const skipped={count:1,items:[{path:"workspaces/project/report.doc",reason:"unreadable"}]};
  const fields={};
  const page={...context,document:{documentElement:{dataset:{}},querySelectorAll:()=>[],getElementById:id=>fields[id]??={dataset:{}}},
    window:{murageRecovery:{action:async()=>({allowedActions:[],selection:{encrypted:true,skipped}})}}};
  page.globalThis=page;
  vm.runInNewContext(readFileSync(new URL("./recovery/renderer.js",import.meta.url),"utf8"),page);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(fields["backup-summary"].textContent,/not complete.*1 .*project.*report\.doc/i);
});
