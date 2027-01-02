// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Prepare to reinstall" (memory-downgrade --to 10) must leave a data folder 1.0.2's backup can take. 1.0.2's backup refuses any top-level
// name it does not classify (BACKUP_UNCLASSIFIED_COMPONENT), and a 1.0.3 desktop writes a few new derived notes at the root
// (DATA_DIR_NAMES_AFTER_102: the memory repairs note, the model catch-up marker, the kept login-shell environment env/ and others). The
// downgrade removes exactly those; the names 1.0.2 classifies are frozen in testing/data-dir-1.0.2-names.json (from afbf549ba).
import { DATA_DIR_NAMES_AFTER_118 } from "./installation-decision-downgrade.ts";
import { INDEX_PASS_MARK } from "./conversation-deletion.ts";
import { projectUpdateCopyDir, projectUpdateCopyPlaces } from "./project-update-copy.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { classifyDataDirEntry, DATA_DIR_ENTRIES } from "./data-dir-inventory.ts";
import { DataRoots } from "./data-roots.ts";
import { SEARCH_FILES } from "./search-removal.ts";
import { DATA_DIR_DATABASES_AFTER_102, DATA_DIR_NAMES_AFTER_102, DATA_DIR_OWNER_NOTES_AFTER_102, DATA_DIR_RECORDS_AFTER_102, downgradeInstallationMemorySchema, removeDataDirNamesAfter102 } from "./installation-memory-downgrade.ts";
import { readOwnerPrefs } from "./owner-prefs.ts";
import { UPGRADE_COPY_NOTE } from "./memory/upgrade-copies.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

/** output_publications as 1.0.2 creates it (afbf549ba server/artifacts.ts initializeArtifacts). */
const OUTPUT_PUBLICATIONS_102 = `CREATE TABLE output_publications (
    id TEXT PRIMARY KEY, producer TEXT NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
    path_token TEXT NOT NULL, sha256 TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, stage TEXT NOT NULL,
    artifact_id TEXT, attachment_id TEXT, message_id TEXT, error_category TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(producer,bot_id,thread_id,run_id,path_token,sha256))`;
import { classifyDataDirEntry as frozen102 } from "./testing/frozen/inventory-102.ts";
/** 1.0.22 to 1.0.26 owner data 1.0.2 does not classify (memory core, set-aside memory rows, Chief handover, remote pause, project updates,
 * Library proposals, sealed mail media, the 1.0.26 project update's copy in backups/): the downgrade keeps a copy in the preserved folder, then removes it. Named here, not imported. */
const OWNER_DATA_AFTER_102 = ["memcore.db", "memcore.db-wal", "memcore.db-shm", "memcore.db-journal", "memory-set-aside.db", "memory-set-aside.db-wal", "memory-set-aside.db-shm", "memory-set-aside.db-journal", "chief-transfer.json", "remote-control.json", "project-updates.json", "library-proposals", "mailbox-sealed-media", "backups"];
// Newer state outside the retired 1.0.2 downgrade. Pin its current backup treatment separately.
const NEWER_BACKUP_KINDS = {
  "setup-job.json": "owner-file", // setup interview progress
  "morning-papers": "owner-folder", // the owner's brief files
  "morning-brief.db": "database", // answers and their disposition
  "morning-brief.db-wal": "sidecar", "morning-brief.db-shm": "sidecar", "morning-brief.db-journal": "sidecar",
  "notify-origin.json": "owner-file", // new install or upgrade
  "notify-surfaces.json": "owner-file", // notification choices
  "notify-trust.json": "owner-file", // veto after damaged preferences
  "phone-revocations.tombstone.json": "owner-file", // revoked phone grants
  "phone-ask-revocations.tombstone.json": "owner-file", // revoked ask grants
  "limit-state.json": "excluded", // reset times belong to the current sign-in
};
const CUSTODY_SOURCES = ["signal", "connector-health.json", "connector-notice-receipts.json"];
/** 1.0.26 names whose presence makes the step back to 1.0.2 refuse before any write (MAIN-RULING :35525): the project Forget cut note
 * (project-forget.ts). A step back that ran never leaves one behind, so 1.0.2's backup never meets it (behaviour checked below). */
const REFUSED_AT_102 = ["project-forget-cut.json"];
/** Whether 1.0.2's backup classifies this top-level name (its patterns are 1.0.3's, unchanged). */
const classifiedBy102 = (name: string) => frozen102(name) !== undefined;
/** 1.0.3 names only a Cloud home writes (server/cloud-home/, the cloud browser and timezone): a Cloud home never reinstalls desktop 1.0.2. */
const CLOUD_ONLY = [".murage-events", ".murage-health", ".murage-home-machine", "cloud-browser-profile-usage.json", "cloud-signin-offers.json", "cloud-signin-offers.json.tmp", "own-server", "owner.json", "proxy", "restore-provenance.json", "secrets", "server-home"];

beforeEach(async () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { closeDatabase(); });

describe("1.0.3 data-folder names after memory-downgrade --to 10", () => {
  it("the kept login-shell environment folder (env/) is classified: 1.0.3's own backup takes the folder and leaves it out", async () => {
    expect(classifyDataDirEntry("env")).toMatchObject({ backup: "excluded" });
  });

  it("accounts for every name unknown to 1.0.2 and removes the derived names", async () => {
    const newer = Object.keys(DATA_DIR_ENTRIES).filter(name => !classifiedBy102(name)).sort();
    expect(newer).toEqual([...DATA_DIR_NAMES_AFTER_102, ...DATA_DIR_OWNER_NOTES_AFTER_102, ...DATA_DIR_DATABASES_AFTER_102, ...DATA_DIR_RECORDS_AFTER_102, ...OWNER_DATA_AFTER_102, ...SEARCH_FILES, ...CLOUD_ONLY, ...CUSTODY_SOURCES, ...REFUSED_AT_102, ...DATA_DIR_NAMES_AFTER_118, ...Object.keys(NEWER_BACKUP_KINDS)].sort());
    for (const [name, kind] of Object.entries(NEWER_BACKUP_KINDS)) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe(kind);
    // Every listed derived name is actually removed; confinement keeps sibling files intact.
    const scratch = mkdtempSync(join(tmpdir(), "downgrade-derived-"));
    try {
      for (const name of DATA_DIR_NAMES_AFTER_102) writeFileSync(join(scratch, name), "fixture");
      expect(removeDataDirNamesAfter102(scratch).sort()).toEqual([...DATA_DIR_NAMES_AFTER_102].sort());
      expect(readdirSync(scratch)).toEqual([]);
    } finally { removeTempDirSync(scratch); }
    // the S5 root record is backed up and restored by 1.0.18, and the downgrade still takes it away for 1.0.2
    for (const name of DATA_DIR_RECORDS_AFTER_102) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe("record");
    for (const name of DATA_DIR_NAMES_AFTER_102) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe("excluded");
    // 2de8a7c65c removes the separate search family through removeMessageSearchFiles,
    // outside the legacy name list. Keep the inventory and its real removal covered.
    for (const name of SEARCH_FILES) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe("excluded");
    // the follow-model marker is the owner's (backed up with bots.json), and the downgrade still takes it away for 1.0.2
    for (const name of DATA_DIR_OWNER_NOTES_AFTER_102) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe("owner-file");
    // the phone call history is a backed-up database (in every newer backup); only it and its own sidecars are on this list
    for (const name of DATA_DIR_DATABASES_AFTER_102) expect(DATA_DIR_ENTRIES[name]?.backup, name).toBe(name.endsWith(".db") ? "database" : "sidecar");
  });

  it("a name refused at 1.0.2 (the project Forget cut note) stops the step back to 1.0.2 and stays as it was", async () => {
    writeFileSync(join(DATA_DIR, "routines.json"), JSON.stringify({ routines: [] }));
    for (const name of REFUSED_AT_102) writeFileSync(join(DATA_DIR, name), `${JSON.stringify({ version: 1, at: 5 })}\n`);
    await expect(downgradeInstallationMemorySchema(DATA_DIR, 10), "the step back refuses").rejects.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT" });
    for (const name of REFUSED_AT_102) expect(readFileSync(join(DATA_DIR, name), "utf8"), name).toBe(`${JSON.stringify({ version: 1, at: 5 })}\n`);
  });

  it("removes the 1.0.3 notes and env/, keeps the owner's files, and leaves only names 1.0.2's backup classifies", async () => {
    database();
    closeDatabase();
    writeFileSync(join(DATA_DIR, "about-me.md"), "owner words");
    writeFileSync(join(DATA_DIR, "memory-repairs.json"), JSON.stringify({ keepallUnwedge103: "x" }));
    writeFileSync(join(DATA_DIR, "memory-repairs.json.tmp"), "{"); // a repairs-note write cut short
    // the 1.0.21 repair's progress, kept beside a repairs note it could not read (selfheal-1021.ts SELFHEAL_SIDE_FILE)
    writeFileSync(join(DATA_DIR, "memory-repairs-selfheal.json"), "{}");
    writeFileSync(join(DATA_DIR, "memory-model-adopted.json"), "{}");
    writeFileSync(join(DATA_DIR, "memory-model-adopted.json.tmp"), "{}");
    writeFileSync(join(DATA_DIR, "learning-paused-left.json"), "{}");
    writeFileSync(join(DATA_DIR, "pending-grants.json"), "{}");
    writeFileSync(join(DATA_DIR, "setup-backup.json"), "{}");
    // The Windows Signal permission bootstrap marker is installation-local and must be checked afresh after upgrade.
    writeFileSync(join(DATA_DIR, ".signal-owner-only.json"), "{}", { mode: 0o600 });
    // the feedback id (1.0.12 feedback-relay.ts; random, made again when missing, 1.0.2 has no feedback form)
    writeFileSync(join(DATA_DIR, "feedback-install-id"), "00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    writeFileSync(join(DATA_DIR, "frozen-replies-recovery.json"), JSON.stringify({ rowid: 42, done: true })); // written on every 1.0.3 start
    mkdirSync(join(DATA_DIR, "env"), { recursive: true });
    writeFileSync(join(DATA_DIR, "env", "owner-env.0123456789abcdef"), "PATH=/bin\0HOME=/h\0");
    // a Claude turn's settings overlay left by a crash (claude-private.ts removes it at turn end and at 1.0.3 startup; 1.0.2 never does)
    mkdirSync(join(DATA_DIR, "claude-private"), { recursive: true, mode: 0o700 });
    writeFileSync(join(DATA_DIR, "claude-private", "settings.0123456789abcdef.json"), "{}", { mode: 0o600 });
    // the Claude sign-in card's remembered answers (1.0.3 writes it when the owner answers the card; 1.0.2 has no such card)
    writeFileSync(join(DATA_DIR, "claude-signin-answers.json"), "{}", { mode: 0o600 });
    // a draft-only Claude turn's empty working folder (drivers/claude.ts claudeDraftOnlyCwd; 1.0.2 has no draft-only bots)
    mkdirSync(join(DATA_DIR, "draft-only-cwd", "thread-1"), { recursive: true });
    // the one-time chat model cleanup's marker (1.0.4 SL-IK)
    writeFileSync(join(DATA_DIR, ".threads-follow-model-v1"), "");
    // the owner's cross-device prefs (1.0.17 owner-prefs.ts: the Approve all caution's "Don't show this again"; 1.0.2 has no Approve all)
    // (1.0.18 TODAY adds Today's Calm | Detailed choice to the same file; the downgrade takes it away with the file)
    writeFileSync(join(DATA_DIR, "owner-prefs.json"), `${JSON.stringify({ approveAllCautionDismissed: true, todayView: "detailed" }, null, 2)}\n`, { mode: 0o600 });
    // the No limits marks (1.0.18 outside-store.ts: marks, session state, marked turns, outsideSince, download registry; 1.0.2 has no marks and never reads it)
    writeFileSync(join(DATA_DIR, "outside-state.jsonl"), `${JSON.stringify({ k: "since", at: 1 })}\n`, { mode: 0o600 });
    // the cloud computer prompt record and its set-aside unreadable copy (1.0.6 cloud-computer-turns.ts; 1.0.2 has no such record)
    writeFileSync(join(DATA_DIR, "cloud-computer-turns.json"), JSON.stringify({ version: 1, entries: [] }));
    writeFileSync(join(DATA_DIR, "cloud-computer-turns.json.unreadable"), "{");
    // the first-run news ask record (1.0.7 news-signup.ts; 1.0.2 never asks)
    writeFileSync(join(DATA_DIR, "news-signup.json"), JSON.stringify({ status: "declined" }), { mode: 0o600 });
    // the health metadata folder (1.0.9 Sentinel producer input root; rebuilt from fresh observations, 1.0.2 never reads it)
    mkdirSync(join(DATA_DIR, "health"), { recursive: true, mode: 0o700 });
    writeFileSync(join(DATA_DIR, "health", "server.current.ndjson"), "{}\n", { mode: 0o600 });
    // the health tokens' installation key beside it (1.0.9 publisher.ts; made again when absent)
    writeFileSync(join(DATA_DIR, "health-key"), `${"0".repeat(64)}\n`, { mode: 0o600 });
    // the Health notification receipts (1.0.9 server/sentinel/delivery.ts; runtime state, 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "sentinel-delivery.json"), JSON.stringify({ version: 1 }), { mode: 0o600 });
    // the one-time power-guard line note (1.0.9 host-power.ts; a later start may show the line once more, 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "power-guard-notice.json"), JSON.stringify({ cause: "userns-restricted" }), { mode: 0o600 });
    // the last definitive bot email capability answer (1.0.11 email/caps-file.ts; re-read from Flux, 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "email-capabilities.json"), "{}", { mode: 0o600 });
    writeFileSync(join(DATA_DIR, "email-capabilities.json.tmp"), "{", { mode: 0o600 });
    // the HighLevel connection record (1.0.18 highlevel/private-token.ts: ids, location name, token fingerprint, never the token)
    mkdirSync(join(DATA_DIR, "highlevel"), { recursive: true, mode: 0o700 });
    writeFileSync(join(DATA_DIR, "highlevel", "connection.json"), JSON.stringify({ locationId: "loc-1" }), { mode: 0o600 });
    // the bot phone call history and its sidecars (1.0.20 phone-calls/store.ts; 1.0.2 has no phone calls)
    for (const name of DATA_DIR_DATABASES_AFTER_102) writeFileSync(join(DATA_DIR, name), "", { mode: 0o600 });
    // New browser choices and regenerable engine/browser caches do not exist in 1.0.2.
    writeFileSync(join(DATA_DIR, "browser-modes.json"), "{}", { mode: 0o600 });
    // Windows writes this derived permission-check marker; Linux fixtures seed it explicitly.
    writeFileSync(join(DATA_DIR, ".signal-owner-only.json"), "{}", { mode: 0o600 });
    mkdirSync(join(DATA_DIR, "browser-window"), { mode: 0o700 });
    mkdirSync(join(DATA_DIR, "model-catalogs"), { mode: 0o700 });
    mkdirSync(join(DATA_DIR, "sentinel-io"), { mode: 0o700 });
    for (const suffix of ["-walstop", "-walok", "-walattempt"]) writeFileSync(join(DATA_DIR, "memory-index.db" + suffix), "fixture");
    // 2de8a7c65c: the derived search database and sidecars leave on the separate lifecycle path.
    for (const name of SEARCH_FILES) writeFileSync(join(DATA_DIR, name), "", { mode: 0o600 });
    // the start-up note a start that died before listen leaves (1.0.20 boot-progress.ts; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "boot-progress.json"), JSON.stringify({ v: 1, state: "starting", pid: 1, step: "database.memory", seq: 1, startedAt: 0, updatedAt: 0 }), { mode: 0o600 });
    // the saved ChatGPT plan refusals (1.0.22 model-signin.ts via index.ts; runtime state, 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "chatgpt-refused-models.json"), JSON.stringify({ revision: "r1", models: [] }), { mode: 0o600 });
    writeFileSync(join(DATA_DIR, "day-watch.json"), JSON.stringify({ preexisting: false }), { mode: 0o600 });
    // the last-boot note (1.0.26 owed-reboot.ts: the boot Murage last started on; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "last-boot.json"), JSON.stringify({ v: 1, boot: "fixture-boot" }), { mode: 0o600 });
    // the running engines note and its unfinished write (1.0.27 earlier-engines.ts; 1.0.2 never reads them)
    for (const name of ["running-engines.json", "running-engines.json.tmp"]) writeFileSync(join(DATA_DIR, name), JSON.stringify({ v: 1, boot: "fixture-boot", engines: [] }), { mode: 0o600 });
    // the automation ancestry ledger (1.0.21 automation-ancestry.ts, owner-only; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "automation-ancestry.json"), JSON.stringify({ v: 1, threads: {}, requests: {} }), { mode: 0o600 });
    // the hand-offs of a stopped turn still to be removed (1.0.27 delegations.ts; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "handoff-removals.json"), "[]", { mode: 0o600 });
    // the S5 root record (1.0.18 data-roots.ts; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, ".murage-root.json"), JSON.stringify({ schema: 1, root: DATA_DIR, previous: [] }), { mode: 0o600 });
    // the data-version marker (1.0.20 shared/data-version-marker.mjs: the newest Murage that wrote the folder; 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, "data-version.json"), JSON.stringify({ v: 1, newest: "1.0.20" }), { mode: 0o600 });
    // the pre-upgrade copies note and its unfinished write (1.0.22 memory/upgrade-copies.ts, left by any owner whose upgrade took a
    // messages.pre-memory-v*.db copy; 1.0.2 never reads it). Named on its own below, so the folder after the downgrade decides, not the list.
    const upgradeCopyNotes = [UPGRADE_COPY_NOTE, `${UPGRADE_COPY_NOTE}.tmp`];
    writeFileSync(join(DATA_DIR, UPGRADE_COPY_NOTE), JSON.stringify({ "messages.pre-memory-v4.db": { size: 1, mtimeMs: 1, opens: 1, since: 1 } }), { mode: 0o600 });
    writeFileSync(join(DATA_DIR, `${UPGRADE_COPY_NOTE}.tmp`), "{", { mode: 0o600 });
    // 1.0.22 to 1.0.26 runtime notes and folders, local to this computer (backup-runs, compaction marks, the No limits move, the Flux route record, the settings journal, skills, run/)
    for (const name of ["backup-runs.json", "engine-compaction-marks.json", "hosted-custody.jsonl", "memory-rescue.json", "memory-rescue.json.next", "no-limits-move.json", "flux-model-access.json", "flux-memory-choice", "grok-plan-move.json", "grok-plan-later", "settings-journal.json", "skill-first-seen.db"]) writeFileSync(join(DATA_DIR, name), "fixture", { mode: 0o600 });
    for (const folder of ["project-exports", "run", "skills-bulk"]) mkdirSync(join(DATA_DIR, folder), { mode: 0o700 });
    // the mark of the 1.0.26 engine index pass (conversation-deletion.ts; made again by the next pass, 1.0.2 never reads it)
    writeFileSync(join(DATA_DIR, INDEX_PASS_MARK), "", { mode: 0o600 });
    // The test seeds the boot note even on a build that has not learned to remove it.
    expect(readdirSync(DATA_DIR).filter(name => !classifiedBy102(name)).sort()).toEqual([...new Set([...DATA_DIR_NAMES_AFTER_102, ...DATA_DIR_OWNER_NOTES_AFTER_102, ...DATA_DIR_DATABASES_AFTER_102, ...DATA_DIR_RECORDS_AFTER_102, ...SEARCH_FILES, ...upgradeCopyNotes, "last-boot.json"])].sort());

    expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ status: "downgraded", to: 10 });

    expect(existsSync(join(DATA_DIR, "last-boot.json")), "the downgrade removed the boot note").toBe(false);
    expect(readdirSync(DATA_DIR).filter(name => !classifiedBy102(name))).toEqual([]);
    expect(readFileSync(join(DATA_DIR, "about-me.md"), "utf8")).toBe("owner words");
    // a later upgrade reads the removed prefs as the defaults: the caution shows again, Today opens Calm, nothing throws
    expect(existsSync(join(DATA_DIR, "owner-prefs.json"))).toBe(false);
    expect(existsSync(join(DATA_DIR, "outside-state.jsonl"))).toBe(false);
    expect(readOwnerPrefs(DATA_DIR)).toEqual({ approveAllCautionDismissed: false, todayView: "calm", firstRunJobs: { pending: [] } });
    expect(existsSync(join(DATA_DIR, "messages.db"))).toBe(true);
    // a second run (already v10) finds nothing more to remove and still succeeds
    expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ to: 10 });
  });

  it("a step back to 1.0.2 leaves no 1.0.22+ memory or owner copy in the data folder, and keeps each owner file byte-equal in the preserved folder", async () => {
    database();
    closeDatabase();
    // fixture bytes only: the downgrade never opens these files, it copies them and takes them away
    const owner: Record<string, string> = Object.fromEntries(OWNER_DATA_AFTER_102.filter(name => !["library-proposals", "mailbox-sealed-media", "backups"].includes(name)).map(name => [name, `fixture ${name}`]));
    for (const [name, bytes] of Object.entries(owner)) writeFileSync(join(DATA_DIR, name), bytes, { mode: 0o600 });
    for (const folder of ["library-proposals", "mailbox-sealed-media"]) { mkdirSync(join(DATA_DIR, folder), { mode: 0o700 }); writeFileSync(join(DATA_DIR, folder, "item.json"), `fixture ${folder}`); }
    // the copy the 1.0.26 project update takes before its first row change (project-update-copy.ts), its cut-short places, and an owner's own file beside them
    for (const place of projectUpdateCopyPlaces(DATA_DIR)) { mkdirSync(place, { recursive: true, mode: 0o700 }); writeFileSync(join(place, "projects.db"), "fixture projects.db", { mode: 0o600 }); }
    writeFileSync(join(DATA_DIR, "backups", "owner.zip"), "fixture owner.zip", { mode: 0o600 });
    // the mark of the 1.0.26 engine index pass (conversation-deletion.ts): runtime state, taken away and not kept
    writeFileSync(join(DATA_DIR, INDEX_PASS_MARK), "", { mode: 0o600 });
    const derived = ["backup-runs.json", "engine-compaction-marks.json", "hosted-custody.jsonl", "memory-rescue.json", "memory-rescue.json.next", "no-limits-move.json", "settings-journal.json", "skill-first-seen.db"];
    for (const name of derived) writeFileSync(join(DATA_DIR, name), "fixture", { mode: 0o600 });
    for (const folder of ["project-exports", "run", "skills-bulk"]) mkdirSync(join(DATA_DIR, folder), { mode: 0o700 });
    expect(readdirSync(DATA_DIR).filter(name => !classifiedBy102(name)).length).toBe(OWNER_DATA_AFTER_102.length + derived.length + 3 + 1);

    const result = await downgradeInstallationMemorySchema(DATA_DIR, 10) as { status: string; applicationDataPreservedAt?: string };
    expect(result).toMatchObject({ status: "downgraded", to: 10 });
    try {
      expect(readdirSync(DATA_DIR).filter(name => !classifiedBy102(name)), "names 1.0.2 does not know, left in the data folder").toEqual([]);
      expect(result.applicationDataPreservedAt, "the preserved folder").toBeTruthy();
      for (const [name, bytes] of Object.entries(owner)) expect(readFileSync(join(result.applicationDataPreservedAt!, name), "utf8"), name).toBe(bytes);
      for (const folder of ["library-proposals", "mailbox-sealed-media"]) expect(readFileSync(join(result.applicationDataPreservedAt!, folder, "item.json"), "utf8"), folder).toBe(`fixture ${folder}`);
      // no Forget reaches the preserved folder, so the project update's copy is not in it (MAIN-RULING :41623 (3)); the owner's own file is
      expect(readdirSync(join(result.applicationDataPreservedAt!, "backups"))).toEqual(["owner.zip"]);
      expect(readFileSync(join(result.applicationDataPreservedAt!, "backups", "owner.zip"), "utf8")).toBe("fixture owner.zip");
      expect(existsSync(join(result.applicationDataPreservedAt!, INDEX_PASS_MARK)), "runtime state is not kept").toBe(false);
    } finally { if (result.applicationDataPreservedAt) removeTempDirSync(result.applicationDataPreservedAt); }
  });

  it("a backups folder with only the project update's copy leaves with the step back and makes no preserved folder", async () => {
    database();
    closeDatabase();
    mkdirSync(projectUpdateCopyDir(DATA_DIR), { recursive: true, mode: 0o700 });
    writeFileSync(join(projectUpdateCopyDir(DATA_DIR), "projects.db"), "fixture projects.db", { mode: 0o600 });
    const siblings = () => readdirSync(dirname(DATA_DIR)).filter(name => existsSync(join(dirname(DATA_DIR), name, "backups")));
    const before = siblings();
    const result = await downgradeInstallationMemorySchema(DATA_DIR, 10) as { applicationDataPreservedAt?: string };
    expect(result).toMatchObject({ status: "downgraded", to: 10 });
    expect(result.applicationDataPreservedAt).toBeUndefined();
    expect(existsSync(join(DATA_DIR, "backups"))).toBe(false);
    expect(siblings().filter(name => !before.includes(name))).toEqual([]);
  });

  it("takes output_publications.turn_id (1.0.3) away, so 1.0.2's database check finds the table exactly as 1.0.2 wrote it", async () => {
    database().prepare("INSERT INTO output_publications (id,producer,bot_id,thread_id,run_id,path_token,sha256,mime,bytes,stage,created_at,updated_at,turn_id) VALUES ('p1','shell-output','b','t','r','tok','00','text/plain',1,'registered',1,1,'turn-1')").run();
    closeDatabase();
    expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ to: 10 });
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      const columns = (db.prepare("PRAGMA table_info(output_publications)").all() as Array<{ name: string }>).map(column => column.name);
      expect(columns).not.toContain("turn_id");
      // the text 1.0.2 (afbf549ba server/artifacts.ts) creates, which its backup holds every table to
      const sql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name='output_publications'").get() as { sql: string }).sql;
      expect(sql.replace(/\s+/g, " ")).toBe(OUTPUT_PUBLICATIONS_102.replace(/\s+/g, " "));
      // the receipt itself is kept
      expect(db.prepare("SELECT id, stage FROM output_publications").all()).toEqual([{ id: "p1", stage: "registered" }]);
    } finally { db.close(); }
    // a second run finds nothing to take away
    expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ to: 10 });
  });
});

it("blocks the full downgrade before touching conversations when a vendor call is uncertain", async () => {
  database(); closeDatabase();
  const calls = new DatabaseSync(join(DATA_DIR, "phone-calls.db"));
  calls.exec("CREATE TABLE phone_calls (status TEXT NOT NULL); INSERT INTO phone_calls VALUES ('uncertain')");
  calls.close();
  const before = readFileSync(join(DATA_DIR, "messages.db"));
  await expect(downgradeInstallationMemorySchema(DATA_DIR, 10)).rejects.toThrow("PHONE_CALLS_PENDING");
  expect(readFileSync(join(DATA_DIR, "messages.db"))).toEqual(before);
  expect(existsSync(join(DATA_DIR, "phone-calls.db"))).toBe(true);
});

describe("1.0.2 -> 1.0.18 after the downgrade starts like 1.0.17 -> 1.0.18 (S5 root record)", () => {
  it("a missing root record is a first sight: the linked workspaces root is recorded silently, no card, nothing under it changes", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "s5-downgrade-")));
    try {
      const boot = (dataDir: string) => { const lines: string[] = []; const roots = new DataRoots(dataDir, line => lines.push(line)); roots.boot(); return { roots, lines }; };
      const layout = (label: string) => {
        const dataDir = join(base, label, "data"), target = join(base, label, "elsewhere");
        mkdirSync(join(target, "bot-a"), { recursive: true }); writeFileSync(join(target, "bot-a", "MEMORY.md"), "owner notes");
        mkdirSync(dataDir, { recursive: true }); symlinkSync(target, join(dataDir, "workspaces"), "dir");
        return { dataDir, target };
      };
      // 1.0.17 -> 1.0.18: no record ever written
      const from117 = layout("from-117");
      // 1.0.2 -> 1.0.18: a 1.0.18 record existed, the downgrade removed it
      const from102 = layout("from-102");
      boot(from102.dataDir);
      expect(existsSync(join(from102.dataDir, ".murage-root.json"))).toBe(true);
      expect(removeDataDirNamesAfter102(from102.dataDir)).toContain(".murage-root.json");
      expect(existsSync(join(from102.dataDir, ".murage-root.json"))).toBe(false);
      const a = boot(from117.dataDir), b = boot(from102.dataDir);
      for (const run of [a, b]) {
        expect(run.roots.status("workspaces")).toBe("ok");
        expect(run.roots.candidate("workspaces")).toBeUndefined();
        expect(run.roots.previousRoots()).toEqual([]);
      }
      expect(b.roots.bootKind("workspaces")).toBe(a.roots.bootKind("workspaces"));
      expect(b.lines).toEqual(a.lines.map(line => line.split("from-117").join("from-102")));
      expect(b.roots.linkedRecord("workspaces")?.target).toBe(from102.target);
      expect(readFileSync(join(from102.target, "bot-a", "MEMORY.md"), "utf8")).toBe("owner notes");
    } finally { removeTempDirSync(base); }
  });
});
