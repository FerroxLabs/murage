// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Fails when Murage writes a top-level data-folder name the backup does not
// classify. On the packaged 0.1.60 final draft, saving Settings > About me
// wrote DATA_DIR/about-me.md, which no backup list knew, and from then on
// every backup stopped with BACKUP_UNCLASSIFIED_COMPONENT and paused itself
// (Mac customer re-test 2, 2026-09-26). The same had already happened with
// setup.json, queued-messages.json, What's New and House Rules, one release
// at a time, because the lists were kept by hand.
//
// Two nets, because neither alone catches everything:
//  1. A static scan of every server, electron and shared source file for a
//     path joined directly under the data folder, including names held in a
//     constant and folders reached through a parameter that defaults to
//     DATA_DIR. It sees code paths no test runs.
//  2. A real server on a throwaway data folder, driven through the owner's
//     features, with every file it creates at the root recorded as it
//     happens (so a temp file that is renamed away still counts), then a
//     real backup inventory of that folder. It sees names built at runtime.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { BACKUP_RUNS_NAME } from "./cloud-home/backup-runs.ts";
import { BROWSER_EXTENSION_FILES, classifyDataDirEntry, classifyDataDirEntryForBackup, DATA_DIR_ENTRIES, DATA_DIR_PATTERNS, DATA_DIR_RESTORABLE, isRestorableDataDirName } from "./data-dir-inventory.ts";
import { withOfflineInstallation } from "./installation-database-snapshot.ts";
import { inventoryFidelity } from "./installation-fidelity-snapshot.ts";
import { stageInstallationStateWhileOwned } from "./installation-state-snapshot.ts";
import { backupFixture } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { scanDataDirWrites, unclassifiedStaticWrites } from "./testing/data-dir-guard.ts";

const ROOT = join(import.meta.dirname, "..");

it.each([
  ["run/turn-home", false],
  ["engine-compaction-marks.json", false],
  ["skills-bulk/operation.json", false],
  ["hosted-custody.jsonl", false],
  ["skill-first-seen.db", false],
  [BACKUP_RUNS_NAME, false],
  ["mailbox-sealed-media/picture.png", false],
  ["settings-journal.json", false],
  ["no-limits-move.json", false],
  ["flux-memory-choice", false],
  ["grok-plan-move.json", false],
  ["grok-plan-later", false],
  ["remote-control.json", true],
  ["chief-transfer.json", true],
])("classifies %s in application-data backup coverage and recovery bytes", async (path, recover) => {
  const { parent, data, db } = backupFixture();
  try {
    const [name, child] = path.split("/");
    if (child) mkdirSync(join(data, name));
    const contents = '{"epochBefore":1,"epochAfter":2}';
    writeFileSync(join(data, path), contents);
    await withOfflineInstallation(data, async installation => {
      const stage = await stageInstallationStateWhileOwned(installation, parent);
      const inventory = await inventoryFidelity(installation, stage, { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" });
      expect({
        recovered: stage.manifest.files.some(file => file.path === path) ? await text(stage.openFile(path)) : null,
        skipped: stage.manifest.skipped?.some(item => item.path === name) ?? false,
        coverage: inventory.coverage.components.find(item => item.path === name),
      }).toEqual({
        recovered: recover ? contents : null,
        skipped: false,
        coverage: { path: name, status: recover ? "included" : "excluded", reason: expect.stringContaining(recover ? "Application data preserved" : "Outside application-data capture") },
      });
    });
  } finally {
    db.close();
    removeTempDirSync(parent);
  }
});

it("T-BACKUP excludes Signal credentials like WhatsApp and retains channel receipt history", () => {
  const credentials = classifyDataDirEntry("whatsapp");
  expect(credentials).toMatchObject({ backup: "excluded", why: expect.stringContaining("Credential") });
  expect(classifyDataDirEntry("signal")).toEqual(credentials);
  expect(classifyDataDirEntryForBackup("signal")).toEqual(credentials);
  expect(DATA_DIR_RESTORABLE).not.toContain("signal");
  expect(isRestorableDataDirName("signal")).toBe(false);
  expect(classifyDataDirEntry("channels")).toMatchObject({ backup: "retained" });
  expect(classifyDataDirEntry("signal-other")).toBeUndefined();
  expect(classifyDataDirEntry(".signal-owner-only.json")).toMatchObject({ backup: "excluded" });
  expect(isRestorableDataDirName(".signal-owner-only.json")).toBe(false);
});

it("fence recovery notice obligations stay installation-local across backup and restore", () => {
  expect(classifyDataDirEntry("fence-notices")).toMatchObject({ backup: "excluded" });
  expect(DATA_DIR_RESTORABLE).not.toContain("fence-notices");
  expect(isRestorableDataDirName("fence-notices")).toBe(false);
});

it.each(["walstop", "walok", "walattempt"])("classifies the memory worker %s marker without restoring it", suffix => {
  const name = `memory-index.db-${suffix}`;
  expect(classifyDataDirEntry(name)).toMatchObject({ backup: "excluded" });
  expect(classifyDataDirEntryForBackup(name)).toEqual(classifyDataDirEntry(name));
  expect(DATA_DIR_RESTORABLE).not.toContain(name);
  expect(isRestorableDataDirName(name)).toBe(false);
  expect(classifyDataDirEntry(`${name}-other`)).toBeUndefined();
});

it("classifies local restore source archives without changing their existing unknown-name backup behavior", () => {
  const existing = classifyDataDirEntryForBackup("unrecognised-restore-source-fixture");
  expect(existing).toMatchObject({ backup: "excluded", skip: "unrecognised" });
  expect(classifyDataDirEntry("restore-archives")).toEqual(existing);
  expect(classifyDataDirEntryForBackup("restore-archives")).toEqual(existing);
  expect(DATA_DIR_RESTORABLE).not.toContain("restore-archives");
  expect(isRestorableDataDirName("restore-archives")).toBe(false);
  expect(classifyDataDirEntry("restore-archives-other")).toBeUndefined();
});

it("classifies the restore alert marker without changing its existing backup behavior", () => {
  const existing = classifyDataDirEntryForBackup("unrecognised-restore-marker-fixture");
  expect(existing).toMatchObject({ backup: "excluded", skip: "unrecognised" });
  expect(Object.hasOwn(DATA_DIR_ENTRIES, "restore-stuck-at")).toBe(true);
  expect(classifyDataDirEntry("restore-stuck-at")).toEqual(existing);
  expect(classifyDataDirEntryForBackup("restore-stuck-at")).toEqual(existing);
  expect(DATA_DIR_RESTORABLE).not.toContain("restore-stuck-at");
  expect(isRestorableDataDirName("restore-stuck-at")).toBe(false);
  expect(classifyDataDirEntry("restore-stuck-at-other")).toBeUndefined();
});

// ---------------------------------------------------------------------------
// 1. Static scan
// ---------------------------------------------------------------------------

/** A scan hit that is not the Murage data folder: file -> joined name -> why. */
const NOT_THE_DATA_FOLDER: Record<string, Record<string, string>> = {
  "server/memory/rescue-copies.ts": { "<<name>>": "indexQuarantineNames enumerates existing quarantines for cleanup and creates no files" },
  "server/project-copy-cleanup.ts": { "<<name>>": "only checks expired project-rows-before-prune copies from readdir, classified by PROJECT_PRUNE_COPY_NAME" },
  "server/memory/open-set-aside.ts": { "<<name>>": "the rescue copy READS each existing top-level name (readdirSync) to copy it into the sibling <data>-rescue-<ts> folder; it writes no new name inside the data folder except memory-rescue.json (classified)" },
  "server/settle-copy.ts": { "<<name>>": "deletes only the fixed SEARCH_FILES family (search.db, search.db-wal, search.db-shm), all explicitly excluded; T-INVENTORY and per-family M16 tests cover each name" },
  "server/step-detail.ts": { "<<name>>": "removes only the unreleased step-details.db and its -wal and -shm files at startup; details now stay in memory" },
  "server/memory/upgrade-copies.ts": { "<<name>>": "only the fixed UPGRADE_COPY_NAMES (messages.pre-memory-v2/v3/v4.db, all classified) and their -wal/-shm/-journal (q1022-disk)" },
  "server/data-roots.ts": { "<<name>>": "RootName is workspaces or providers, both classified top-level roots" },
  "server/cloud-home/home-volume-spec.ts": {
    "<<name>>": "The root launcher creates the fixed volume layout under /data. The application DATA_DIR is /data/home.",
    ".murage-reset": "The launcher creates /data/.murage-reset beside /data/home for private Reset staging.",
  },
  "server/setup-backup.ts": { "<<SETUP_BACKUP_FILE_NAME>>": "setup-backup.json (classified), the name shared/setup-backup-record.mjs exports" },
  "server/drivers/claude.ts": { "<<CLAUDE_SIGNIN_ANSWERS_FILE>>": "claude-signin-answers.json (classified): the sign-in card's remembered answers, the name drivers/claude-signin-answers.ts exports" },
  "server/user-chrome.ts": { DevToolsActivePort: "Chrome's own user-data folder, read only" },
  "server/backup-run-child.ts": { "<<rel>>": "the backup walk READS every existing name under the data folder (readdirSync/lstatSync) to archive it; it writes nothing there", "<<r>>": "the same walk: rel/name of an existing entry, read only", "<<name>>": "the same walk, and the job folder the owner chose for the archive (not the data folder)" },
  "server/memory/session-collector-matrix.ts": { "<<name>>": "test harness: restores the bytes of names it read from the test data folder a moment earlier (messages.db and its side files); never a production path" },
  "server/session-proof-world.ts": { "recall-view-lost": "test harness: an empty flag file holdRecall puts in the fixture's own temporary data folder and removes again; only tests import this file and the server build leaves it out, so it is never a production path" },
  "server/env-path.ts": { shims: "mise's own data folder (MISE_DATA_DIR), read for PATH only" },
  "server/engine-plan-acp.ts": {
    projects: "another engine's history folder (Qwen, Cursor)",
    storage: "another engine's history folder",
    "<<name>>": "another engine's history folder",
  },
  "server/memory/settings.ts": { "<<part>>": "path parts inside DATA_DIR/memory-model, checked by memoryModelPath" },
  "server/project-work-profile.ts": { "removed-work-folders": "nonexistent paths preserve removed work folder slots on old cards, never written" },
  "server/conversation-deletion.ts": { "<<name>>": "deletes only a deleted chat's messages-<id>.json and messages-<id>.json.imported (both classified)" },
  "server/project-migration.ts": { "<<name>>": "deletes only project-rows-before-prune-*.db.partial and its side files, and side files beside a final copy (all classified), matched by name before removal" },
  "server/installation-app-schema-downgrade.ts": { "<<LEGACY_DELEGATIONS_FILE>>": "delegations.json (classified): the 1.0.1 queue file the downgrade writes back" },
  "server/index.ts": { "<<relative>>": "relative paths inside DATA_DIR/workspaces", "<<BACKUP_RUNS_NAME>>": "Cloud-published backup-runs.json, covered by the application-data backup test above" },
  "electron/composio-admission-store.mjs": { "<<ADMISSION_FILE>>": "composio-admission.json (classified, owner-file): COMPOSIO_ADMISSION_FILE from electron/composio-release-config.mjs, pinned by the constant-resolution test below" },
  "electron/memory-upgrade-status.mjs": { "<<name>>": "deletes only memory-upgrade-status.json and its memory-upgrade-status.json.<pid>.tmp (both classified), matched by name before removal" },
  "server/memory/selfheal-1021.ts": { "<<MEMORY_REPAIRS_FILE>>": "memory-repairs.json (classified): MEMORY_REPAIRS_FILE from memory/keepall-unwedge.ts, the repairs note this repair reads and writes" },
  "server/database.ts": { "<<UPGRADE_COUNTS_FILE>>": "memory-upgrade-counts.json (classified): the upgrade screen's cached counts", "<<MEMORY_PRE_V2_SNAPSHOT>>": "messages.pre-memory-v2.db, from memory/schema.ts", "<<MEMORY_PRE_V4_SNAPSHOT>>": "messages.pre-memory-v4.db, from memory/schema.ts", "<<MEMORY_PRE_V3_SNAPSHOT>>": "messages.pre-memory-v3.db, from memory/schema.ts" },
};

describe("every top-level name Murage writes is classified for backup", () => {
  it("keeps Reset staging at the volume root outside application backups", () => {
    const file = "server/cloud-home/home-volume-spec.ts";
    const hits = scanDataDirWrites([join(ROOT, file)]).filter(hit => hit.name === ".murage-reset");
    expect(hits).toEqual([{ file, name: ".murage-reset" }]);
    expect(unclassifiedStaticWrites(hits, NOT_THE_DATA_FOLDER)).toEqual([]);
    expect(readFileSync(join(ROOT, "deploy/cloud-home/backup-excludes.txt"), "utf8").split(/\r?\n/)).toContain("/data/.murage-reset");
    expect(isRestorableDataDirName(".murage-reset")).toBe(false);
  });

  it("static scan: every name joined under the data folder in source", () => {
    const stale: string[] = [];
    const hits = scanDataDirWrites();
    expect(hits.filter(hit => hit.file === "server/project-work-profile.ts" && hit.name === "removed-work-folders")).toHaveLength(2);
    const unknown = unclassifiedStaticWrites(hits, NOT_THE_DATA_FOLDER);
    for (const [file, names] of Object.entries(NOT_THE_DATA_FOLDER)) for (const name of Object.keys(names)) {
      if (!hits.some(hit => hit.file === file && hit.name === name)) stale.push(`${file}: ${name}`);
    }
    // Add each new name to server/data-dir-inventory.ts with its backup kind.
    expect(unknown).toEqual([]);
    expect(stale).toEqual([]);
    // The scan must keep finding the writers it was built against.
    for (const name of ["about-me.md", "decisions.ndjson", "whats-new.json", "house-rules.md", "skill-collection", "telegram", "whatsapp", "browser-engine-key", "queued-messages.json", "setup.json", "engine-commands.json", "announcements.json", "restored-connections.json", "connected-apps-catalog.json", "image-reference-packs"]) {
      expect(hits.map(hit => hit.name)).toContain(name);
    }
    // stop-line-state.ts builds its folder with [dataDir, "stop-line", ...].join(sep) since 1.0.3, which the scan does not read; the name
    // stays classified here directly, so its writer can never stop a backup.
    expect(classifyDataDirEntry("stop-line")?.backup).toBe("excluded");
  });

  // 0.1.60 audit A-07: the desktop writes `${file}.${process.pid}.tmp` and
  // renames it; the static scan above cannot see a name built from a
  // variable. Every such temp name in electron/ is listed here with the file
  // it stands for, so a new one fails this test until it is classified.
  it("every desktop temp-and-rename leftover in the data folder is classified", () => {
    const DESKTOP_TEMP_FILES: Record<string, string | null> = {
      configPath: "config.json", preferenceFile: "startup-background.json",
      // In Electron's userData, not the data folder.
      // MAIN RULING INT-CONFLICT-DEFAULT 15f4ee7d133 / 0bc73861f350: credentials use the shared durable writer; the retired local temp variable is no longer emitted.
      file: null,
      // electron/cloud-home-store.mjs: sealed Cloud home records and the pending connect, in <userData>/cloud-homes
      // (electron/main.mjs), not the data folder.
      target: null, pendingFile: null,
      // electron/cua-windows-runtime.cjs: the Cua connection descriptor, <userData>/cua-connection.json, not the data folder.
      descriptorPath: null,
    };
    const main = readFileSync(join(ROOT, "electron", "main.mjs"), "utf8");
    const durable = readFileSync(join(ROOT, "electron", "durable-write.mjs"), "utf8");
    expect(main).toContain("writeFileDurable(fs, CREDENTIALS_FILE, encrypted)");
    expect(durable).toContain('const temporary = `${file}.${pid}.tmp`;');
    const found = new Set<string>();
    for (const name of readdirSync(join(ROOT, "electron"))) {
      if (!/\.(?:mjs|cjs|js)$/.test(name) || /node-test|\.test\./.test(name)) continue;
      const source = readFileSync(join(ROOT, "electron", name), "utf8");
      for (const match of source.matchAll(/`\$\{([\w$.]+)\}\.\$\{process\.pid\}\.tmp`/g)) found.add(match[1]);
    }
    expect(found.has("CREDENTIALS_FILE")).toBe(false);
    expect([...found].filter(variable => !Object.hasOwn(DESKTOP_TEMP_FILES, variable))).toEqual([]);
    for (const [variable, file] of Object.entries(DESKTOP_TEMP_FILES)) {
      expect(found.has(variable), `${variable} is no longer written; remove it here`).toBe(true);
      if (file) expect(classifyDataDirEntry(`${file}.48213.tmp`), `${file}.<pid>.tmp`).toMatchObject({ backup: "excluded" });
    }
  });

  it("keeps the connected-apps catalog cache out of every backup (0.1.61, plan 4.3)", () => {
    // Public app names and logo links, fetched again when stale: never
    // backed up, never restored, and it must not stop a backup either.
    expect(classifyDataDirEntry("connected-apps-catalog.json")).toMatchObject({ backup: "excluded" });
    expect(classifyDataDirEntry("connected-apps-catalog.json")?.why).toMatch(/not restored/);
    expect(DATA_DIR_RESTORABLE).not.toContain("connected-apps-catalog.json");
  });

  it("backs up the connected-app ledger through a consistent snapshot and restores it, so unknown outcomes keep blocking repeats", () => {
    expect(classifyDataDirEntry("connected-app-ledger.db")).toMatchObject({ backup: "database" });
    for (const sidecar of ["connected-app-ledger.db-wal", "connected-app-ledger.db-shm", "connected-app-ledger.db-journal"]) expect(classifyDataDirEntry(sidecar)).toMatchObject({ backup: "sidecar" });
    expect(DATA_DIR_RESTORABLE).toContain("connected-app-ledger.db");
  });

  it("keeps the legal acceptance record in backups and the retired bus spill folder out", () => {
    expect(classifyDataDirEntry("terms-acceptance.json")).toMatchObject({ backup: "owner-file" });
    expect(DATA_DIR_RESTORABLE).toContain("terms-acceptance.json");
    expect(classifyDataDirEntry("bus-spill")).toMatchObject({ backup: "excluded" });
  });

  it("reference-pack images are owner work the restorable stage copies", () => {
    expect(scanDataDirWrites([join(ROOT, "server", "image-library.ts")])).toContainEqual({ file: "server/image-library.ts", name: "image-reference-packs" });
    expect(classifyDataDirEntry("image-reference-packs")).toMatchObject({ backup: "owner-folder" });
    expect(DATA_DIR_RESTORABLE).toContain("image-reference-packs");
  });

  it("excludes reflection scratch while preserving its durable database", () => {
    expect(classifyDataDirEntry("pip-tmp")).toMatchObject({ backup: "excluded" });
    expect(DATA_DIR_RESTORABLE).not.toContain("pip-tmp");
    expect(classifyDataDirEntry("messages.db")).toMatchObject({ backup: "database" });
  });

  it("the scan sees a folder joined under a fallback to the data folder (deps.dataDir ?? DATA_DIR), and a name held in an exported constant", () => {
    // own-server (a Cloud home's ssh connection to the owner's server) was joined as `join(deps.dataDir ?? DATA_DIR, "own-server")`, which the
    // scan did not read; the frozen-replies cursor is joined through FROZEN_REPLIES_CURSOR and stopped every 1.0.3 backup once written.
    expect(scanDataDirWrites([join(ROOT, "server", "cloud-home", "own-server.ts")])).toContainEqual({ file: "server/cloud-home/own-server.ts", name: "own-server" });
    expect(scanDataDirWrites([join(ROOT, "server", "frozen-replies.ts")])).toContainEqual({ file: "server/frozen-replies.ts", name: "frozen-replies-recovery.json" });
    expect(classifyDataDirEntry("own-server")).toMatchObject({ backup: "excluded" });
    expect(classifyDataDirEntry("frozen-replies-recovery.json")).toMatchObject({ backup: "excluded" });
    expect(DATA_DIR_RESTORABLE).not.toContain("own-server");
  });

  it("the scan sees a name held in a constant under a DATA_DIR default parameter", () => {
    const hits = scanDataDirWrites([join(ROOT, "server", "about-me.ts")]);
    expect(hits).toContainEqual({ file: "server/about-me.ts", name: "about-me.md" });
  });

  // Murage for Chrome writes several files in one folder (plan 4.3). The
  // folder is excluded as a credential; each name inside it is listed with
  // its reason so a new extension file is looked at, not swept in unseen.
  it("every file Murage for Chrome writes in its folder is listed and left out of a backup", () => {
    expect(classifyDataDirEntry("browser-extension")).toMatchObject({ backup: "excluded", why: expect.stringContaining("Credential") });
    const found = new Set<string>();
    const index = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
    for (const match of index.matchAll(/join\(\s*DATA_DIR\s*,\s*"browser-extension"\s*,\s*"([^"]+)"/g)) found.add(match[1]);
    const integration = readFileSync(join(ROOT, "server", "browser-extension-integration.ts"), "utf8");
    expect(integration).toMatch(/const directory = join\(this\.options\.dataDir, "browser-extension"\)/);
    for (const match of integration.matchAll(/join\(\s*directory\s*,\s*"([^"]+)"/g)) found.add(match[1]);
    for (const match of integration.matchAll(/join\(\s*this\.options\.dataDir\s*,\s*"browser-extension"\s*,\s*"([^"]+)"/g)) found.add(match[1]);
    expect([...found].sort()).toEqual(Object.keys(BROWSER_EXTENSION_FILES).sort());
    for (const why of Object.values(BROWSER_EXTENSION_FILES)) expect(why.length).toBeGreaterThan(20);
  });

  it("each pattern's example is a real instance of it", () => {
    for (const { pattern, example } of DATA_DIR_PATTERNS) expect(pattern.test(example), example).toBe(true);
    for (const name of Object.keys(DATA_DIR_ENTRIES)) expect(DATA_DIR_PATTERNS.some(item => item.pattern.test(name)), name).toBe(false);
  });

  it("a quarantined handoff-budget file is classified and excluded, so backups keep working", () => {
    expect(classifyDataDirEntry("coordination-roots.json.invalid-1790000000000")).toMatchObject({ backup: "excluded" });
  });

  it("a refused name carries its stop code", () => {
    for (const [name, entry] of Object.entries(DATA_DIR_ENTRIES)) if (entry.backup === "refused") expect(entry.code, name).toMatch(/^[A-Z_]+$/);
  });

  it("the Windows recovery capture copies every restorable name", () => {
    const cpp = readFileSync(join(ROOT, "native", "recovery-snapshot", "capture.cpp"), "utf8");
    const list = cpp.match(/bool selected\(const std::wstring& name\) \{\s*static const std::array names = \{([^}]*)\}/)?.[1];
    expect(list).toBeDefined();
    const names = [...list!.matchAll(/L"([^"]+)"/g)].map(match => match[1]);
    expect(names).toEqual(expect.arrayContaining(["chief-transfer.json", "remote-control.json"]));
    expect(DATA_DIR_RESTORABLE.filter(name => !names.includes(name))).toEqual([]);
  });
});

it("keeps what a bot learned from prospects on this computer: learning-local is never in a backup",()=>{
 expect(classifyDataDirEntry("learning-local")).toMatchObject({backup:"excluded"});
 expect(DATA_DIR_RESTORABLE).not.toContain("learning-local");
 expect(DATA_DIR_ENTRIES["learning-local"]?.why).not.toMatch(/—|\b(safe|safely|safety|unsafe)\b|composio/i);
});

it("excludes the pre-v4 memory snapshot from archives",()=>{
 expect(classifyDataDirEntry("messages.pre-memory-v4.db")).toMatchObject({backup:"excluded"});
});

it("leaves the memory upgrade's note and unfinished copies out of archives",()=>{
 for(const name of["memory-upgrade-status.json","messages.pre-memory-v3.db.partial","messages.pre-memory-v4.db.partial","memory-upgrade-status.json.4242.tmp","messages.pre-memory-v3.db.partial-journal","messages.pre-memory-v3.db.partial-wal"])expect(classifyDataDirEntry(name)).toMatchObject({backup:"excluded"});
});

// 1.0.9 Sentinel (GAP-SENTINEL-109 section 3.3): the producer input root is exactly DATA_DIR/health. It is an exact row,
// classified excluded with its own reason, so a backup leaves it out intentionally rather than listing it as unrecognised.
describe("the health metadata root (1.0.9 Sentinel)", () => {
  it("health is an exact excluded row with the runtime-metadata reason, never unrecognised", () => {
    expect(DATA_DIR_ENTRIES.health).toEqual({ backup: "excluded", why: "Runtime health metadata, rebuilt from minute counters, periodic statistics and committed receipts; not backed up or restored" });
    expect(classifyDataDirEntry("health")).toBe(DATA_DIR_ENTRIES.health);
    expect(classifyDataDirEntryForBackup("health")).toBe(DATA_DIR_ENTRIES.health);
    expect(classifyDataDirEntryForBackup("health").skip).toBeUndefined();
    expect(DATA_DIR_RESTORABLE).not.toContain("health");
    expect(isRestorableDataDirName("health")).toBe(false);
    expect(DATA_DIR_ENTRIES.health?.why).not.toMatch(/\u2014|\b(safe|safely|safety|unsafe)\b/i);
  });

  it("only the exact name is classified: no sibling, temp or case variant at the root borrows the row", () => {
    for (const name of ["health.tmp", "health-1", "Health", "HEALTH", "health.json", ".health", "healthy", "health ", "health.current.ndjson"]) {
      expect(classifyDataDirEntry(name), name).toBeUndefined();
      expect(classifyDataDirEntryForBackup(name), name).toMatchObject({ backup: "excluded", skip: "unrecognised" });
    }
    // the older Cloud readiness scratch keeps its own row
    expect(classifyDataDirEntry(".murage-health")?.why).toMatch(/^Readiness check scratch directory/);
  });

  it("the unknown-name rule and every refused row are unchanged", () => {
    expect(classifyDataDirEntryForBackup("some-new-folder")).toMatchObject({ backup: "excluded", skip: "unrecognised", why: expect.stringMatching(/^Not recognised by Murage/) });
    const refused = Object.entries(DATA_DIR_ENTRIES).filter(([, entry]) => entry.backup === "refused").map(([name, entry]) => [name, entry.code]);
    // CHANGED EXPECTATION (1.0.24 q1024-s-data): vm-home and vm-homes are left out and listed, no longer refused
    expect(refused).toEqual([[".package-import-transaction", "BACKUP_UNCLASSIFIED_COMPONENT"]]);
    for (const name of ["vm-home", "vm-homes"]) expect(DATA_DIR_ENTRIES[name], name).toMatchObject({ backup: "excluded" });
  });
});

// 1.0.9 Sentinel: the delivery ledger is runtime state, excluded from backup, so a restore never replays a page.
describe("the Sentinel delivery ledger (1.0.9)", () => {
  it("is an exact excluded row and never restored", () => {
    const row = DATA_DIR_ENTRIES["sentinel-delivery.json"];
    expect(row).toMatchObject({ backup: "excluded" });
    expect(classifyDataDirEntryForBackup("sentinel-delivery.json")).toBe(row);
    expect(isRestorableDataDirName("sentinel-delivery.json")).toBe(false);
    expect(DATA_DIR_RESTORABLE).not.toContain("sentinel-delivery.json");
    expect(row?.why).not.toMatch(/—|\b(safe|safely|safety|unsafe)\b/i);
  });
});

it("D17 includes the root provenance record in restorable inventory", () => {
  expect(DATA_DIR_ENTRIES[".murage-root.json"]).toMatchObject({ backup: "record" });
  expect(DATA_DIR_RESTORABLE).toContain(".murage-root.json");
});


it("inventories every memory worker marker explanation in English", () => {
  const inventory = readFileSync(join(ROOT, "server/testing/pinned/verification/memory-worker-markers-english.md"), "utf8");
  for (const name of ["memory-index.db-walstop", "memory-index.db-walok", "memory-index.db-walattempt"]) {
    expect(inventory).toContain(name);
    expect(inventory).toContain(classifyDataDirEntry(name)!.why);
  }
});
