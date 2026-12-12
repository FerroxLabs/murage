// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR12 (SWEEP-bricking-1210): a crash between publishJournal's link and unlink left the restore journal with two names (nlink 2), and every
// Undo, new restore and activation refused it until the leftover `.pending` name was removed by hand. A real restore is cut by a real process
// exit after its journal is published; the leftover name is the one publishJournal's own link gives the file. Undo then finishes it.
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeInstallationArchive } from "./installation-archive.ts";
import { rollbackInstallationRestore } from "./installation-restore.ts";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

it("an Undo after a crash that left the restore journal with its temporary second name finishes and puts the original back", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-restore-journal-")); roots.push(root);
  const source = join(root, "source"), target = join(root, "target"), archive = join(root, "backup.zip");
  mkdirSync(source); mkdirSync(target);
  writeFileSync(join(source, "bots.json"), "[]");
  writeFileSync(join(source, "groups.json"), "[]");
  writeFileSync(join(target, "original.txt"), "original installation bytes");
  const { sha256 } = await writeInstallationArchive(source, archive);
  const module = new URL("./installation-restore.ts", import.meta.url).href;
  const script = `import { restoreInstallation } from ${JSON.stringify(module)};
    await restoreInstallation(${JSON.stringify(target)}, ${JSON.stringify(archive)}, ${JSON.stringify(sha256)}, { checkpoint: phase => { if (phase === "prepared") process.exit(42); } });`;
  let failure: any;
  try { execFileSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, timeout: 20_000, stdio: "pipe", env: { PATH: dirname(process.execPath), HOME: root, USERPROFILE: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } }); }
  catch (error) { failure = error; }
  expect(failure?.status, String(failure?.stderr)).toBe(42);
  const journal = `${dataDirLeasePaths(target).leasePath}.restore.json`;
  const { id } = JSON.parse(readFileSync(journal, "utf8")) as { id: string };
  // the state a crash between publishJournal's linkSync and unlinkSync leaves
  linkSync(journal, `${journal}.${id}.pending`);
  let refused = "";
  let result: ReturnType<typeof rollbackInstallationRestore> | undefined;
  try { result = rollbackInstallationRestore(target); } catch (error) { refused = String((error as { code?: string }).code ?? error); }
  expect(refused, "Undo is not refused for the leftover name").toBe("");
  expect(readFileSync(join(target, "original.txt"), "utf8")).toBe("original installation bytes");
  expect(existsSync(`${journal}.${id}.pending`)).toBe(false);
  expect(result).toBeTruthy();
});

it("a second name that is not publishJournal's own leftover still refuses", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-restore-journal-")); roots.push(root);
  const target = join(root, "target"); mkdirSync(target);
  const journal = `${dataDirLeasePaths(target).leasePath}.restore.json`;
  const id = "0b6f1f2e-6a43-4d2c-9a55-3f0c2f9d6b11";
  writeFileSync(journal, JSON.stringify({ version: 1, id, archiveSha256: "0".repeat(64), snapshotId: id, hadOriginal: false, originalIdentity: null, phase: "prepared" }));
  linkSync(journal, join(root, "elsewhere.json"));
  expect(() => rollbackInstallationRestore(target)).toThrowError(expect.objectContaining({ code: "INVALID_RESTORE_JOURNAL" }));
  expect(existsSync(journal)).toBe(true);
});
