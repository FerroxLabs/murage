// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.26 project update, step 4 and 5 (design r4 7.2, 7.3): old desk files are COPIED into <project folder>/From before the update/<Bot>/.
// Owners: this step and the groups.json keys oldFiles / filesMergedAt = q1026-proj-core; the "Connect the drive" line and General's
// "Files from before the update are in" = q1026-proj-ui; rulings = MAIN.
//
// Every destination is a fixed function of its source, so two sources never land on one path and there is no clash handling. The destination is
// reserved in groups.json before anything is made on disk; nothing is written into it before made: true. Originals are never touched.
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { projectSettingsFor } from "./project-records.ts";
import { database } from "./database.ts";
import type { Store } from "./store.ts";
import { taskWorkspacePath } from "./workspace.ts";

export const OLD_FILES_NAME = "From before the update";
export const OLD_FILES_NOTES = "UPGRADE-NOTES.md";
/** Never copied, named in the notes: anywhere in a desk, and the engine state folders at a desk root. */
const SKIP_ANYWHERE = new Set([".git", "node_modules"]);
const SKIP_AT_ROOT = new Set([".agents", ".claude", ".grok", ".murage-procedures", ".codex", ".gemini"]);
const TMP = ".murage-copy-";

const safeName = (name: string) => name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-").trim().replace(/^\.+$/, "-") || "-";

/** One folder name per item: a safe name unique without regard to case is kept; every shared one gets " [<id start>]", 8 characters or as many
 * more as it takes to differ. A name equal to another item's bracketed form is then itself shared, until nothing changes. */
export function folderNames(items: { id: string; name: string }[]): Map<string, string> {
  const shared = new Set<string>();
  for (;;) {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(safeName(item.name).toLowerCase(), (counts.get(safeName(item.name).toLowerCase()) ?? 0) + 1);
    for (const item of items) if (counts.get(safeName(item.name).toLowerCase())! > 1) shared.add(item.id);
    const group = items.filter(item => shared.has(item.id));
    const names = new Map<string, string>();
    for (const item of group) {
      let n = 8;
      while (group.some(other => other.id !== item.id && safeName(other.name).toLowerCase() === safeName(item.name).toLowerCase() && other.id.slice(0, n) === item.id.slice(0, n)) && n < item.id.length) n++;
      names.set(item.id, `${safeName(item.name)} [${item.id.slice(0, n)}]`);
    }
    for (const item of items) if (!names.has(item.id)) names.set(item.id, safeName(item.name));
    const bracketed = new Set([...names.entries()].filter(([id]) => shared.has(id)).map(([, name]) => name.toLowerCase()));
    const more = items.filter(item => !shared.has(item.id) && bracketed.has(names.get(item.id)!.toLowerCase()));
    if (!more.length) return names;
    for (const item of more) shared.add(item.id);
  }
}

interface Plan { files: { from: string; to: string }[]; skipped: string[]; sources: string[] }

/** What a project's desks hold: every regular file outside the skip list, by its fixed destination under the reserved folder. */
async function planFor(store: Store, groupId: string, dataDir: string): Promise<Plan> {
  const plan: Plan = { files: [], skipped: [], sources: [] };
  const desks = store.bots.map(bot => ({ bot, tasks: (bot.tasks ?? []).filter(task => task.channelProjectDesk?.groupId === groupId) })).filter(desk => desk.tasks.length);
  const botNames = folderNames(desks.map(desk => ({ id: desk.bot.id, name: desk.bot.name })));
  for (const desk of desks) {
    const threadNames = folderNames(desk.tasks.map(task => ({ id: task.threadId, name: task.title })));
    for (const task of desk.tasks) {
      let root: string; try { root = taskWorkspacePath(dataDir, desk.bot.id, task.threadId); } catch { continue; }
      if (!existsSync(root)) continue;
      const prefix = desk.tasks.length > 1 ? join(botNames.get(desk.bot.id)!, threadNames.get(task.threadId)!) : botNames.get(desk.bot.id)!;
      plan.sources.push(`${prefix}: ${root}`);
      const walk = async (dir: string) => {
        for (const name of (await readdir(dir)).sort()) {
          const path = join(dir, name), rel = relative(root, path);
          if (SKIP_ANYWHERE.has(name) || name.startsWith(TMP) || (dir === root && SKIP_AT_ROOT.has(name))) { plan.skipped.push(`${prefix}/${rel}`); continue; }
          const stat = await lstat(path);
          if (stat.isDirectory()) await walk(path);
          else if (stat.isFile()) plan.files.push({ from: path, to: join(prefix, rel) });
          else plan.skipped.push(`${prefix}/${rel} (link, not followed)`);
        }
      };
      await walk(root);
    }
  }
  return plan;
}

const folderId = (path: string) => { const stat = statSync(path); if (!stat.isDirectory()) throw new Error("not a folder"); return `${stat.dev}:${stat.ino}`; };
const freeName = (root: string, after = 0) => { for (let n = after + 1; ; n++) { const name = n === 1 ? OLD_FILES_NAME : `${OLD_FILES_NAME} ${n}`; if (!existsSync(join(root, name))) return name; } };

/** Placed with a temporary name, flushed, then linked in with an operation that fails if the name exists. An existing different file is kept.
 * Asynchronous, one file at a time, so the server answers owner requests while a large desk is copied (design 7.3 "Slow"). */
async function place(target: string, from: string, to: string, changed: string[], rel: string): Promise<void> {
  const bytes = await readFile(from);
  // every folder between the reserved folder and the file is a real folder made here or found as one; a link in the tree stops the pass (owed)
  let dir = target;
  for (const part of relative(target, dirname(to)).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    const stat = await lstat(dir).catch(() => null);
    if (!stat) await mkdir(dir); else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`not a real folder: ${rel}`);
  }
  const existing = await lstat(to).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error(`a link in place of ${rel}`);
  if (existing) { if (!(await readFile(to)).equals(bytes)) changed.push(rel); return; }
  const tmp = join(dirname(to), `${TMP}${process.pid}-${Date.now()}`);
  const handle = await open(tmp, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try { await link(tmp, to); } finally { await unlink(tmp); }
}
/** Left-over temporary files of an interrupted pass. Links are never followed; desk files with this prefix are never copied (planFor). */
async function removeTemps(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name), stat = await lstat(path);
    if (name.startsWith(TMP) && stat.isFile()) await unlink(path); else if (stat.isDirectory()) await removeTemps(path);
  }
}
/** The reserved folder itself, never a link put in its place: a link would aim the copy (and the temp sweep) somewhere else. */
const realFolder = (path: string) => { try { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; } };

/** Steps 4 and 5 for one project; returns true when its files are done. Owed (false) while the stored root is not the folder it was. */
async function copyProject(store: Store, groupId: string, dataDir: string, now: number): Promise<boolean> {
  const plan = await planFor(store, groupId, dataDir);
  // Nothing to copy means nothing is made, and the project folder need not be reachable.
  if (!plan.files.length) { store.patchGroupOldFiles(groupId, { filesMergedAt: now }); return true; }
  let group = store.group(groupId)!;
  if (!group.oldFiles) {
    if (!group.cwd) return false;
    let rootId: string; try { rootId = folderId(group.cwd); } catch { return false; }
    store.patchGroupOldFiles(groupId, { oldFiles: { root: group.cwd, rootId, name: freeName(group.cwd), made: false } });
    group = store.group(groupId)!;
  }
  const record = group.oldFiles!;
  // The root is fixed at the reservation: a later change of the project folder never re-aims the copy.
  try { if (folderId(record.root) !== record.rootId) return false; } catch { return false; }
  if (!record.made) {
    const target = join(record.root, record.name);
    // Missing: made. Present and empty: adopted. Present and not empty: not ours (nothing is written before made), so the next name is reserved.
    if (existsSync(target) && (!realFolder(target) || readdirSync(target).length)) {
      const n = Number(/ (\d+)$/.exec(record.name)?.[1] ?? 1);
      store.patchGroupOldFiles(groupId, { oldFiles: { ...record, name: freeName(record.root, n) } });
      return copyProject(store, groupId, dataDir, now);
    }
    mkdirSync(target, { recursive: true });
    store.patchGroupOldFiles(groupId, { oldFiles: { ...record, made: true } });
  }
  const target = join(record.root, store.group(groupId)!.oldFiles!.name);
  if (!realFolder(target)) return false; // stays owed; nothing is written through a link
  await removeTemps(target);
  const changed: string[] = [];
  for (const file of plan.files) await place(target, file.from, join(target, file.to), changed, file.to);
  if (!realFolder(target)) return false;
  writeFileAtomic(join(target, OLD_FILES_NOTES), notes(plan, changed), { mode: 0o600 });
  store.patchGroupOldFiles(groupId, { filesMergedAt: now });
  return true;
}

const notes = (plan: Plan, changed: string[]) => [
  "# Files from before the update", "",
  "Murage 1.0.26 copied each bot's old project desk files here, one folder per bot. Nothing was moved: the originals are still where they were.",
  "This folder is yours to move or delete.", "",
  "## Copied from", ...plan.sources.map(line => `- ${line}`), "",
  "## Not copied", ...(plan.skipped.length ? plan.skipped.map(line => `- ${line}`) : ["- nothing"]), "",
  ...(changed.length ? ["## Kept as you changed them (the original is still in the bot's folder)", ...changed.map(line => `- ${line}`), ""] : []),
].join("\n");

/** After boot, one project at a time; an owner message is never held for it. A project whose copy fails stays owed and is retried next start. */
export async function copyProjectOldFiles(store: Store, dataDir: string, now: number = Date.now()): Promise<void> {
  for (const group of store.groups) {
    if (group.dm || !group.channelProject || group.projectModel !== 2 || group.filesMergedAt !== undefined) continue;
    if (projectSettingsFor(database(), group.id)?.endedAt !== null) continue;
    try { await copyProject(store, group.id, dataDir, now); }
    catch (error) { console.warn(`[project-old-files] ${group.id}: old files not brought in yet (${String(error)})`); }
  }
}
