// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// P09 Export project (design r4 6.7 g, R10): a new folder "Export <project> <date>" in a project work folder the owner chose, holding one
// Markdown file per thread, memory.md and instructions.md. The caller reads threads and memory through the owner's own view; this file
// reads the Instructions the owner can read, writes everything under a hidden temporary name and renames it at the end, so a failure or
// a kill leaves no folder under its final name. Which hidden folder is ours is kept in our own data folder (its path and identity, never
// its name alone), so the next export of the project removes only that folder, after a restart too (MAIN :28683).
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { DATA_DIR } from "./config.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "./counted-fs.ts";
import { ProjectLifecycleError } from "./project-close.ts";
import { currentProjectBrief, currentReadableProjectBrief, LEGACY_PROJECT_TEXT_WITHHELD, projectIsClosing, projectSettingsFor } from "./project-records.ts";
import { directory } from "./project-folder-leases.ts";

export interface ExportThread { title: string; lines: Array<{ who: string; at: number; text: string }> }
export interface ExportMemoryItem { text: string; source: string | null; at: number }

const FOLDER_CHANGED = "The work folder changed. Choose it again.";

/** A name the file system takes on every desktop: no separators, reserved characters or control characters, never empty or a dot name. */
export function exportName(raw: string): string {
  const name = raw.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 80).trim();
  return name || "Untitled";
}

function day(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The temp folder an export of this project is writing, by identity, kept outside the owner's folder. */
const pendingFile = (groupId: string) => join(DATA_DIR, "project-exports", `${groupId}.json`);
function removeInterrupted(groupId: string): void {
  let pending: { path?: unknown; dev?: unknown; ino?: unknown };
  try { pending = JSON.parse(readFileSync(pendingFile(groupId), "utf8")); } catch { return; }
  try {
    const found = typeof pending.path === "string" ? lstatSync(pending.path, { bigint: true }) : null;
    if (found?.isDirectory() && found.dev.toString() === pending.dev && found.ino.toString() === pending.ino) rmSync(pending.path as string, { recursive: true, force: true });
  } catch { /* already gone */ }
  rmSync(pendingFile(groupId), { force: true });
}

function writeNew(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, text); } finally { closeSync(fd); }
}

export function exportProject(db: DatabaseSync, input: { groupId: string; name: string; workRootIndex: number; expectedRevision: number; threads: readonly ExportThread[]; memory: readonly ExportMemoryItem[]; now: number },
  hooks: { beforeRename?(): void } = {}): string {
  const settings = projectSettingsFor(db, input.groupId);
  if (!settings) throw new ProjectLifecycleError("not_allowed", "Not a project.");
  if (settings.endedAt !== null) throw new ProjectLifecycleError("not_allowed", "This is a channel now.");
  if (projectIsClosing(db, input.groupId)) throw new ProjectLifecycleError("not_allowed", "This project is closing.");
  // the folder the owner saw: read again here, after every await of the route and before anything is written (MAIN :28683)
  if (settings.revision !== input.expectedRevision) throw new ProjectLifecycleError("not_allowed", FOLDER_CHANGED);
  const root = Number.isInteger(input.workRootIndex) && input.workRootIndex >= 0 ? settings.workRoots[input.workRootIndex] : undefined;
  if (!root) throw new ProjectLifecycleError("invalid", "Choose a project work folder.");
  let held: ReturnType<typeof directory>;
  try { held = directory(root.path); } catch { throw new ProjectLifecycleError("not_allowed", FOLDER_CHANGED); }
  if (held.canonicalPath !== root.path || held.dev !== root.dev || held.ino !== root.ino) throw new ProjectLifecycleError("not_allowed", FOLDER_CHANGED);

  const brief = currentReadableProjectBrief(db, input.groupId);
  const files = new Map<string, string>();
  files.set("instructions.md", brief
    ? [`# ${brief.summary}`, "", "## Done means", brief.doneMeans, "", "## Rules", brief.rules, "", "## Where the work is", ...brief.whereWorkIs.map(note => note.text), ""].join("\n")
    : `# Instructions\n\n${currentProjectBrief(db, input.groupId) ? LEGACY_PROJECT_TEXT_WITHHELD : "No Instructions yet."}\n`);
  files.set("memory.md", ["# Memory", "", ...input.memory.map(item => `- ${item.text.replace(/\s*\n\s*/g, " ")} (${item.source ? `${item.source}, ` : ""}${day(item.at)})`), ""].join("\n"));
  for (const thread of input.threads) {
    const base = exportName(thread.title);
    let file = `${base}.md`;
    for (let n = 2; files.has(file) || file === "memory.md" || file === "instructions.md"; n++) file = `${base} ${n}.md`;
    files.set(file, [`# ${thread.title}`, "", ...thread.lines.flatMap(line => [`**${line.who}**, ${Number.isFinite(line.at) ? new Date(line.at).toISOString() : "time unknown"}`, "", line.text, ""])].join("\n"));
  }

  // Written under a hidden temporary name first; only the finished folder is given its final name. A name never proves a folder is
  // ours (MAIN :28683), so only this call's own temp is ever removed; a killed export's hidden folder stays for the owner.
  const temp = join(held.canonicalPath, `.murage-export-${randomUUID()}`);
  removeInterrupted(input.groupId);
  try {
    mkdirSync(temp, { mode: 0o700 });
    const made = lstatSync(temp, { bigint: true });
    mkdirSync(join(DATA_DIR, "project-exports"), { recursive: true, mode: 0o700 });
    const record = `${pendingFile(input.groupId)}.${randomUUID()}`;
    writeNew(record, JSON.stringify({ path: temp, dev: made.dev.toString(), ino: made.ino.toString() }));
    renameSync(record, pendingFile(input.groupId));
  } catch { rmSync(temp, { recursive: true, force: true }); throw new ProjectLifecycleError("not_allowed", FOLDER_CHANGED); }
  try {
    for (const [file, text] of files) writeNew(join(temp, file), text);
    hooks.beforeRename?.();
    const parent = lstatSync(held.canonicalPath, { bigint: true });
    if (!parent.isDirectory() || parent.dev.toString() !== held.dev || parent.ino.toString() !== held.ino) throw new ProjectLifecycleError("not_allowed", FOLDER_CHANGED);
    const base = `Export ${exportName(input.name)} ${day(input.now)}`;
    for (let n = 1; n < 100; n++) {
      const final = join(held.canonicalPath, n === 1 ? base : `${base} ${n}`);
      // Windows never renames onto an existing name, so there the rename itself is the create that fails if the name exists.
      if (process.platform === "win32") {
        try { renameSync(temp, final); } catch (error) { if (existsSync(final)) continue; throw error; }
      rmSync(pendingFile(input.groupId), { force: true });
      return final;
      }
      // Elsewhere a rename may replace an empty folder, so an exclusive create claims the name first (an existing folder or file is the
      // owner's and is never replaced); the rename then swaps the finished folder onto that claimed, empty folder of ours.
      try { mkdirSync(final, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
      try { renameSync(temp, final); } catch (error) { try { rmdirSync(final); } catch { /* already gone */ } throw error; }
      rmSync(pendingFile(input.groupId), { force: true });
      return final;
    }
    throw new ProjectLifecycleError("not_allowed", "The project could not be exported. Too many exports with this name today.");
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    rmSync(pendingFile(input.groupId), { force: true });
    if (error instanceof ProjectLifecycleError) throw error;
    throw new ProjectLifecycleError("not_allowed", "The project could not be exported. Nothing was left behind.");
  }
}
