import { verificationReadyTimeoutMs } from "../scripts/control-murage.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { reviewInstallation, activateInstallation } from "./installation-activation.ts";
import { assertRestoreReviewed, RESTORE_REVIEW_FILE } from "../electron/restore-review.mjs";
import { RESTORED_CONNECTIONS_FILE } from "../electron/restored-connections.mjs";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
async function fixture(options: { brokenLedger?: boolean; brokenDatabase?: boolean; marks?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "murage-activation-")); roots.push(root);
  const source = join(root, "source"), target = join(root, "target"); mkdirSync(source); mkdirSync(target);
  writeFileSync(join(source, "config.json"), "{}");
  writeFileSync(join(source, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "History bot", tasks: [{ threadId: "thread", autoApprove: true, alwaysAllow: ["Bash:sh"], resumeCursors: {} }] }]));
  writeFileSync(join(source, "groups.json"), "[]");
  writeFileSync(join(target, "original.txt"), "retained-original");
  if (options.brokenLedger) {
    // The deletion ledger cannot be read, but the readable database proves
    // there are no permanent HighLevel marks to preserve (MAIN item 3).
    const db = new DatabaseSync(join(target, "messages.db"));
    try { db.exec("CREATE TABLE memory_meta (id INTEGER PRIMARY KEY)"); } finally { db.close(); }
  }
  if (options.brokenDatabase) writeFileSync(join(target, "messages.db"), "this is not a database");
  if (options.marks) {
    mkdirSync(join(source, "skill-state", "bot"), { recursive: true });
    writeFileSync(join(source, "skill-state", "every-bot.json"), JSON.stringify({ version: 1, marks: { "collection:hello": { acknowledged: "a".repeat(64), appliedTo: ["bot"] } } }));
    writeFileSync(join(source, "skill-state", "bot", "skills.json"), JSON.stringify({ hello: { enabled: true } }));
  }
  const archive = join(root, "backup.zip"), saved = await writeInstallationArchive(source, archive);
  if (!options.brokenDatabase) await restoreInstallation(target, archive, saved.sha256);
  return { root, target, archive, saved };
}
it("requires explicit hash-bound review and retains the permanent startup decision", async () => {
  const f = await fixture();
  expect(() => assertRestoreReviewed(f.target)).toThrow();
  const review = reviewInstallation(f.target);
  expect(review).toMatchObject({ engines: "disabled", schedules: "paused", activationAvailable: true });
  const result = activateInstallation(f.target, review.reviewHash);
  expect(result.status).toBe("reviewed-engines-disabled");
  expect(() => assertRestoreReviewed(f.target)).not.toThrow();
  expect(JSON.parse(readFileSync(join(f.target, RESTORE_REVIEW_FILE), "utf8")).reviewedTreeHash).toBe(review.reviewHash);
});
it.each(["autoApprove", "alwaysAllow"])("task %s authority refuses review even when bot defaults are paused", async field => {
  const f = await fixture();
  const path = join(f.target, "bots.json"), bots = JSON.parse(readFileSync(path, "utf8"));
  expect(bots[0].tasks[0]).toMatchObject({ autoApprove: false, alwaysAllow: [] });
  bots[0].tasks[0][field] = field === "autoApprove" ? true : ["Bash:sh"];
  writeFileSync(path, JSON.stringify(bots));
  expect(() => reviewInstallation(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
  expect(() => assertRestoreReviewed(f.target)).toThrow();
});
it.each([["useMyChrome", true], ["browserTransport", "extension"], ["browserExtensionProfileId", "profile_1"], ["messageAllow", { mode: "list", botIds: ["x"] }], ["imageApproval", "allow"], ["browserApproval", "full"], ["browserApproval", "step"]])("restored bot field %s refuses review", async (field, value) => {
  const f = await fixture();
  const path = join(f.target, "bots.json"), bots = JSON.parse(readFileSync(path, "utf8"));
  expect(bots[0].useMyChrome).toBe(false);
  bots[0][field] = value;
  writeFileSync(path, JSON.stringify(bots));
  expect(() => reviewInstallation(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
});
// DESIGN-JOURNEY-1024 W13: a restored root that still grants the owner's browser (or the screen beside it) is not paused; an Off is.
// RED on base at "W13 grant refused" for both grant rows. Mutant M-W13a (the paused check ignores the grant) RED at the same line.
it.each([["chrome", "on"], ["screenWithBrowser", true]] as const)("W13 restored %s=%s refuses review", async (field, value) => {
  const f = await fixture();
  const path = join(f.target, "bots.json"), bots = JSON.parse(readFileSync(path, "utf8"));
  bots[0][field] = value;
  writeFileSync(path, JSON.stringify(bots));
  expect(() => reviewInstallation(f.target), "W13 grant refused").toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
});
it("W13 restored chrome=off stays reviewable (an Off survives a restore)", async () => {
  const f = await fixture();
  const path = join(f.target, "bots.json"), bots = JSON.parse(readFileSync(path, "utf8"));
  bots[0].chrome = "off";
  writeFileSync(path, JSON.stringify(bots));
  expect(() => reviewInstallation(f.target), "W13 off reviewable").not.toThrow();
});
it("a restored browser setup card that could still continue refuses review", async () => {
  const f = await fixture();
  const path = join(f.target, "messages-thread.json");
  writeFileSync(path, JSON.stringify([{ id: "setup", at: 1, role: "bot", kind: "options", card: { title: "Use your browser for this task?", options: [], browserSetup: { requestKey: "k", botId: "bot", threadId: "thread", ownerMessageId: "m", decision: "declined", continueRequested: true } } }]));
  expect(() => reviewInstallation(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
});
it("changed data invalidates approval without unlocking startup", async () => {
  const f = await fixture(), review = reviewInstallation(f.target);
  writeFileSync(join(f.target, "new-note.txt"), "changed after review");
  expect(() => activateInstallation(f.target, review.reviewHash)).toThrowError(expect.objectContaining({ code: "REVIEW_STATE_CHANGED" }));
  expect(() => assertRestoreReviewed(f.target)).toThrow();
});
it("enabled work and a live owner refuse activation", async () => {
  const f = await fixture();
  const config = JSON.parse(readFileSync(join(f.target, "config.json"), "utf8"));
  config.instances.fuigo.enabled = true;
  writeFileSync(join(f.target, "config.json"), JSON.stringify(config));
  expect(() => reviewInstallation(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
  const lease = acquireDataDirLease(f.target);
  try { expect(() => reviewInstallation(f.target)).toThrow(); } finally { lease.release(); }
});
it.each(["config.json", RESTORED_CONNECTIONS_FILE])("missing %s after review cannot fall back to old settings", async file => {
  const f = await fixture(), review = reviewInstallation(f.target);
  activateInstallation(f.target, review.reviewHash);
  rmSync(join(f.target, file));
  expect(() => assertRestoreReviewed(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_REVIEW_REQUIRED" }));
});

it("the actual harness opens reviewed history with every engine disabled", async () => {
  const f = await fixture(), review = reviewInstallation(f.target);
  activateInstallation(f.target, review.reviewHash);
  const port = await freePortBlock([0, 1]);
  const child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], {
    windowsHide: true,
    env: { PATH: dirname(process.execPath), HOME: f.root, USERPROFILE: f.root, MURAGE_DATA_DIR: f.target, MURAGE_PORT: String(port), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = ""; child.stderr?.on("data", chunk => { stderr += String(chunk); }); child.stdout?.on("data", () => {});
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  try {
    let ready = false;
    const deadline = Date.now() + verificationReadyTimeoutMs({});
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(stderr);
      try { const response = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(500) }); ready = response.ok; } catch { /* startup */ }
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(ready, stderr).toBe(true);
    const response = await fetch("http://127.0.0.1:" + port + "/api/instances");
    const body = await response.json() as { instances: Array<{ enabled: boolean; snapshot: { state: string } }> };
    expect(body.instances.length).toBeGreaterThan(0);
    expect(body.instances.every(instance => instance.enabled === false && instance.snapshot.state === "unavailable")).toBe(true);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("owned fixture did not exit")), 10_000))]);
  }
}, 150_000);

it("refuses to review a root that contains the working directory reached through an alias", () => {
  // The same refusal installation-restore.ts makes, and the same hole: `root`
  // is a per-component realpath, so a cwd that is only resolve()d — behind a
  // symlink, or spelled in a casing the filesystem folds — never matched it
  // and a review of the user's whole home or checkout went ahead.
  const root = mkdtempSync(join(tmpdir(), "murage-activation-alias-")); roots.push(root);
  const working = join(root, "working"), alias = join(root, "alias");
  mkdirSync(working);
  writeFileSync(join(working, "keep.txt"), "untouched");
  symlinkSync(working, alias, process.platform === "win32" ? "junction" : "dir");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(alias);
  try {
    expect(() => reviewInstallation(root))
      .toThrowError(expect.objectContaining({ code: "BROAD_RESTORE_TARGET_REFUSED" }));
    expect(readFileSync(join(working, "keep.txt"), "utf8")).toBe("untouched");
  } finally { cwd.mockRestore(); }
});
// The first "Review restored installation" after a real restore failed with
// SOURCE_CHANGED and only a second click worked (packaged 0.1.60, 2026-09-26).
// The restored messages.db is in WAL mode, and the review's own read-only
// open of it creates messages.db-wal and messages.db-shm between the two
// fingerprints it compares. Restored through the real archive and restore.
it("the first review of a restored WAL-mode database succeeds", async () => {
  const { backupFixture } = await import("./testing/backup-fixture.ts");
  const f = backupFixture(); roots.push(f.parent);
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); f.db.close();
  const target = join(f.parent, "target"); mkdirSync(target);
  const archive = join(f.parent, "backup.zip"), saved = await writeInstallationArchive(f.data, archive);
  await restoreInstallation(target, archive, saved.sha256);
  // SMOOTH-FTS-MERGE R6 section 3: the restored candidate settles itself and leaves in rollback mode, so the review's read-only open
  // creates no side files at all; the review must still succeed on the first try.
  expect(readFileSync(join(target, "messages.db")).subarray(18, 20)).toEqual(Buffer.from([1, 1]));
  const review = reviewInstallation(target);
  expect(review.status).toBe("ready-for-review");
  // Approval binds to the reviewed state; the review's own sidecars are part of it.
  expect(activateInstallation(target, review.reviewHash).status).toBe("reviewed-engines-disabled");
});

// SPEC-P 15.2 (lane E1): a room request left open refuses review.
it("an open room request refuses review", async () => {
  const f = await fixture();
  const { DatabaseSync } = await import("node:sqlite");
  const { initializeMessageTables } = await import("./message-tables.ts");
  const { initializeProjectTables } = await import("./project-tables.ts");
  const { insertRoomRequest } = await import("./room-requests.ts");
  const db = new DatabaseSync(join(f.target, "messages.db"));
  try {
    initializeMessageTables(db);
    initializeProjectTables(db);
    insertRoomRequest(db, { groupId: "g", verb: "owner_send", fromKind: "owner", admissionKey: "k", lineage: { rootThreadId: "t", origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false }, now: 1 });
  } finally { db.close(); }
  expect(() => reviewInstallation(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
});

it("a restore over a deletion ledger that cannot be read says so in the review and opens only once that is confirmed (B2)", async () => {
  const f = await fixture({ brokenLedger: true });
  const review = reviewInstallation(f.target) as ReturnType<typeof reviewInstallation> & { notice?: string };
  expect(review.notice).toMatch(/forget/);
  expect(() => activateInstallation(f.target, review.reviewHash)).toThrowError(expect.objectContaining({ code: "RESTORE_NOTICE_UNACKNOWLEDGED" }));
  expect(() => assertRestoreReviewed(f.target)).toThrow();
  expect(activateInstallation(f.target, review.reviewHash, { acknowledgedNotice: true }).status).toBe("reviewed-engines-disabled");
});
it("refuses an unreadable destination database before replacement because permanent HighLevel marks cannot be preserved", async () => {
  const f = await fixture({ brokenDatabase: true });
  await expect(restoreInstallation(f.target, f.archive, f.saved.sha256)).rejects.toMatchObject({ code: "RESTORE_PREPARATION_FAILED" });
  expect(readFileSync(join(f.target, "messages.db"), "utf8")).toBe("this is not a database");
  expect(readFileSync(join(f.target, "original.txt"), "utf8")).toBe("retained-original");
  expect(existsSync(join(f.target, RESTORE_REVIEW_FILE))).toBe(false);
});
it("a restore whose deletion ledger was read carries no notice and opens as before (B2)", async () => {
  const f = await fixture();
  expect(reviewInstallation(f.target)).not.toHaveProperty("notice");
});

it("restores global marks as inert state and activates without treating the file as a bot", async () => {
  const f = await fixture({ marks: true });
  const file = join(f.target, "skill-state", "every-bot.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, marks: {} });
  expect(JSON.parse(readFileSync(join(f.target, "skill-state", "bot", "skills.json"), "utf8")).hello.enabled).toBe(false);
  const review = reviewInstallation(f.target);
  expect(activateInstallation(f.target, review.reviewHash).status).toBe("reviewed-engines-disabled");
});
it("restored enablement authority cannot be reintroduced before activation", async () => {
  const f = await fixture({ marks: true });
  const review = reviewInstallation(f.target);
  writeFileSync(join(f.target, "skill-state", "every-bot.json"), JSON.stringify({ version: 1, marks: { "library:hello": { appliedTo: [] } } }));
  expect(() => activateInstallation(f.target, review.reviewHash)).toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
});
// q1026-smallux A52 W6 (OP-ROUTINES H1 consumer gate): a restored root whose only open run sits in an unreadable routine journal is not
// proven paused, so review must not pass. The journal is replaced by a directory of the same name (EISDIR), which works as root.
it("A52 W6 an unreadable routine journal holding the only open run does not pass review", async () => {
  const f = await fixture(), dir = join(f.target, "events", "routine-runs"), journal = join(dir, "fixture.jsonl");
  writeFileSync(join(f.target, "routines.json"), JSON.stringify({ version: 1, routines: [] }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(journal, JSON.stringify({ id: "open-run", routineId: "fixture", status: "queued" }) + "\n");
  expect(() => reviewInstallation(f.target), "control: a readable open run is refused").toThrowError(expect.objectContaining({ code: "RESTORE_WORK_NOT_PAUSED" }));
  rmSync(journal); mkdirSync(journal);
  let review: unknown, caught: unknown;
  try { review = reviewInstallation(f.target); } catch (error) { caught = error; }
  expect(review, "review must not pass while a journal cannot be read").toBeUndefined();
  expect(caught).toBeTruthy();
});
