// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SH01 restore twin (MAIN-RULING :21189 term 5): the own backup takes this build's text for an older trigger or index, a restore refuses
// unrecognized definitions. The twin feeds a shape to the REAL restore as an ARCHIVE: a real archive of the folder (writeInstallationArchive) is opened by the
// real archive inspection, the shape is written into its messages.db, the manifest's database hash and size are recomputed, and the
// production archive writer (writeInstallationStageArchive) writes a new archive file holding that database. prepareInstallationRestore
// then reads that file exactly as it reads any backup the person picks.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { inspectInstallationArchive, writeInstallationArchive, writeInstallationStageArchive } from "../installation-archive.ts";
import { prepareInstallationRestore } from "../installation-restore-preparation.ts";
import type { StateSnapshotManifest } from "../installation-state-snapshot.ts";

let twins = 0;
/** Write a real archive of `dataDir` whose messages.db carries `sql` (applied inside the archive, before the restore sees it). */
export async function archiveWithShape(dataDir: string, parent: string, sql: string, edit?: (file: string) => void): Promise<string> {
  const plain = join(parent, `restore-twin-${++twins}-plain.murage-backup.zip`);
  await writeInstallationArchive(dataDir, plain);
  const opened = await inspectInstallationArchive(plain, parent, { durable: false });
  const database = join(opened.directory, "state", "messages.db");
  const db = new DatabaseSync(database);
  try { if (sql) db.exec(sql); db.exec("PRAGMA journal_mode=DELETE"); } finally { db.close(); }
  edit?.(database);
  const sha256 = createHash("sha256").update(readFileSync(database)).digest("hex");
  const bytes = statSync(database).size;
  const manifest = { ...opened.manifest, database: { ...opened.manifest.database, sha256, bytes },
    files: opened.manifest.files.map(file => file.path === "messages.db" ? { ...file, sha256, bytes } : file) } as unknown as StateSnapshotManifest;
  const shaped = join(parent, `restore-twin-${twins}.murage-backup.zip`);
  await writeInstallationStageArchive({ directory: opened.directory, manifest }, shaped);
  return shaped;
}

/** The real restore preparation of an archive of `dataDir` whose messages.db carries `sql`: "prepared", or the refusal code and the
 *  object it names. An empty `sql` is the positive control (the same re-written archive, no shape). */
export async function restoreTwinOutcome(dataDir: string, parent: string, sql: string): Promise<{ outcome: string; object?: string }> {
  const archive = await archiveWithShape(dataDir, parent, sql);
  try {
    await prepareInstallationRestore(archive, parent);
    return { outcome: "prepared" };
  } catch (error) {
    const { code, object } = error as { code?: string; object?: { name: string } };
    return { outcome: String(code ?? (error as Error).message), ...(object ? { object: object.name } : {}) };
  }
}
