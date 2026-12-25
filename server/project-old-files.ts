// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.26 project update, step 4 and 5 (design r4 7.2, 7.3): old desk files are COPIED into <project folder>/From before the update/<Bot>/.
// Owners: this step and the groups.json keys oldFiles / filesMergedAt = q1026-proj-core; the "Connect the drive" line and General's
// "Files from before the update are in" = q1026-proj-ui; rulings = MAIN.
//
// Every destination is a fixed function of its source, so two sources never land on one path and there is no clash handling. The destination is
// reserved in groups.json before anything is made on disk; nothing is written into it before made: true. Originals are never touched.
import { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { projectSettingsFor } from "./project-records.ts";
import { database } from "./database.ts";
import type { GroupRecord, Store } from "./store.ts";
import { taskWorkspacePath } from "./workspace.ts";

export const OLD_FILES_NAME = "From before the update";
export const OLD_FILES_NOTES = "UPGRADE-NOTES.md";
const LATER_FILES_NAME = `${OLD_FILES_NAME} (later changes)`;
/** Never copied, named in the notes: anywhere in a desk, and the engine state folders at a desk root. */
const SKIP_ANYWHERE = new Set([".git", "node_modules"]);
const SKIP_AT_ROOT = new Set([".agents", ".claude", ".grok", ".murage-procedures", ".codex", ".gemini"]);
const TMP = ".murage-copy-";

const skipped = (root: string, dir: string, name: string) => SKIP_ANYWHERE.has(name) || name.startsWith(TMP) || (dir === root && SKIP_AT_ROOT.has(name));
const desksOf = (store: Store, groupId: string) =>
  store.bots.map(bot => ({ bot, tasks: (bot.tasks ?? []).filter(task => task.channelProjectDesk?.groupId === groupId) })).filter(desk => desk.tasks.length);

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

interface DeskFile { from: string; to: string; root: string; rootId: string }
interface Plan { files: DeskFile[]; skipped: string[]; sources: string[]; identities: Record<string, string>; unread: boolean }

/** What a project's desks hold: every regular file outside the skip list, by its fixed destination under the reserved folder. */
async function planFor(store: Store, groupId: string, dataDir: string): Promise<Plan> {
  const group = store.group(groupId)!;
  const plan: Plan = { files: [], skipped: [], sources: [], identities: {}, unread: false };
  const desks = desksOf(store, groupId);
  const botNames = folderNames(desks.map(desk => ({ id: desk.bot.id, name: desk.bot.name })));
  for (const desk of desks) {
    const threadNames = folderNames(desk.tasks.map(task => ({ id: task.threadId, name: task.title })));
    for (const task of desk.tasks) {
      const files: DeskFile[] = [], omitted: string[] = [];
      const prefix = desk.tasks.length > 1 ? join(botNames.get(desk.bot.id)!, threadNames.get(task.threadId)!) : botNames.get(desk.bot.id)!;
      try {
        const root = taskWorkspacePath(dataDir, desk.bot.id, task.threadId, true);
        const rootStat = await lstat(root);
        if (!rootStat.isDirectory()) { plan.unread = true; continue; }
        const rootId = `${rootStat.dev}:${rootStat.ino}`;
        const since = group.oldFiles?.deskStamps?.[task.threadId] ?? group.filesMergedAt ?? -1;
        const walk = async (dir: string, replaced: boolean) => {
          for (const name of (await readdir(dir)).sort()) {
            const path = join(dir, name), rel = relative(root, path);
            if (skipped(root, dir, name)) { omitted.push(`${prefix}/${rel}`); continue; }
            const stat = await lstat(path);
            const fresh = replaced || Math.max(stat.mtimeMs, stat.ctimeMs) > since;
            if (stat.isDirectory()) await walk(path, fresh);
            else if (stat.isFile()) { if (fresh) files.push({ from: path, to: join(prefix, rel), root, rootId }); }
            else omitted.push(`${prefix}/${rel} (link, not followed)`);
          }
        };
        const priorRoot = group.oldFiles?.sources?.[task.threadId];
        await walk(root, priorRoot !== undefined ? priorRoot !== rootId : rootStat.ctimeMs > since);
        plan.identities[task.threadId] = rootId;
        plan.sources.push(`${prefix}: ${root}`);
        for (const file of files) plan.files.push(file);
        for (const entry of omitted) plan.skipped.push(entry);
      } catch {
        plan.unread = true;
      }
    }
  }
  return plan;
}

/** A desk file made since a first pass that found none (back on 1.0.25, then this update again), by planFor's rule for a project with no copy
 * yet. Read without waiting, so its destination is saved with the others before any copy; a start with nothing new writes nothing. */
function filesSince(store: Store, groupId: string, dataDir: string, since: number): boolean {
  const walk = (root: string, dir: string, fresh: boolean): boolean => readdirSync(dir).sort().some(name => {
    if (skipped(root, dir, name)) return false;
    const path = join(dir, name), stat = lstatSync(path), newer = fresh || Math.max(stat.mtimeMs, stat.ctimeMs) > since;
    return stat.isDirectory() ? walk(root, path, newer) : stat.isFile() && newer;
  });
  return desksOf(store, groupId).some(desk => desk.tasks.some(task => {
    let root: string; try { root = taskWorkspacePath(dataDir, desk.bot.id, task.threadId, true); } catch { return false; }
    const stat = lstatSync(root, { throwIfNoEntry: false });
    return !!stat?.isDirectory() && walk(root, root, stat.ctimeMs > since);
  }));
}

/** A folder's id is 64-bit. It is read exactly, in one look, and that one reading is both checked and saved. */
const idOf = (stat: { isDirectory(): boolean; dev: bigint; ino: bigint }) => stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
const folderId = (path: string) => {
  try { return idOf(lstatSync(path, { bigint: true })); } catch { return undefined; /* unreachable */ }
};

/** The id as 1.0.26 writes and compares it: from plain numbers, rounded above 2^53 (NTFS ids pass it once a file record is reused often;
 * network drives choose their own). Exact readings are signed, plain ones are not. */
const rounded = (id: string) => id.split(":").map(part => Number(part.startsWith("-") ? BigInt.asUintN(64, BigInt(part)) : part)).join(":");
/** What is saved beside the rounded id, so 1.0.26 still finds its own: the exact id, when rounding can make two folders one. */
const exactId = (id: string) => rounded(id).split(":").some(part => Number(part) > Number.MAX_SAFE_INTEGER) ? id : undefined;
/** An exact id, once known, is the only one accepted. The rounded one counts only where 1.0.26 saved nothing else. */
const names = (id: string | undefined, saved: string | undefined, exact: string | undefined) =>
  id !== undefined && (exact !== undefined ? id === exact : rounded(id) === saved);

type Root = { root?: string; rootId?: string; rootExact?: string };

/** The exact id of a copy's project folder. 1.0.26 has no rootExact: there it is a saved id with digits a plain number cannot have, or the
 * owner's pin of that same folder, which is always exact. Undefined: only a rounded id was ever saved. */
function exactRoot(group: GroupRecord, record: Root): string | undefined {
  const pending = group.oldFilesPending?.root === record.root ? group.oldFilesPending : undefined;
  if (record.rootExact ?? pending?.rootExact) return record.rootExact ?? pending!.rootExact;
  const saved = [record.rootId, pending?.rootId].find(id => id !== undefined && rounded(id) !== id);
  if (saved) return saved;
  const pin = group.cwd === record.root ? group.folderId : undefined;
  return pin !== undefined && (record.rootId === undefined || rounded(pin) === record.rootId) ? pin : undefined;
}
const isRoot = (group: GroupRecord, record: Root, id: string | undefined) => names(id, record.rootId, exactRoot(group, record));

/** A disconnected drive can leave the same path on another volume. Never wait for a stalled drive on the project page. */
export async function oldFilesAvailable(group: GroupRecord): Promise<boolean | undefined> {
  const record = group.oldFiles ?? group.oldFilesPending;
  if (!record?.root) return undefined;
  const reading = lstat(record.root, { bigint: true }).then(stat => isRoot(group, record, idOf(stat)), () => false);
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 250); });
  return Promise.race([reading, deadline]).finally(() => clearTimeout(timer));
}

const freeName = (root: string, base: string) => {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!lstatSync(join(root, name), { throwIfNoEntry: false })) return name;
  }
};

type Folder = { folder: string; id: string };
type Publish = (target: Folder, path: string, bytes: Buffer | string) => Promise<boolean>;

/** Asynchronous, one file at a time, so a large desk does not hold owner requests. */
async function place({ folder: target, id: targetId }: Folder, file: DeskFile, publish: Publish): Promise<boolean> {
  const to = join(target, file.to);
  if (!names(folderId(file.root), file.rootId, undefined) || !(await lstat(file.from)).isFile()) throw new Error("The old desk changed during the copy.");
  const bytes = await readFile(file.from);
  if (folderId(target) !== targetId) throw new Error("The reserved folder changed during the copy.");
  // every folder between the reserved folder and the file is a real folder made here or found as one; a link in the tree stops the pass (owed)
  let dir = target;
  for (const part of relative(target, dirname(to)).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    const stat = await lstat(dir).catch(() => null);
    if (!stat) await mkdir(dir); else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`not a real folder: ${file.to}`);
  }
  if (!lstatSync(to, { throwIfNoEntry: false }) && await publish({ folder: target, id: targetId }, to, bytes)) return true;
  if (!(await lstat(to)).isFile()) throw new Error(`not a real file: ${file.to}`);
  return (await readFile(to)).equals(bytes);
}

type OldFiles = NonNullable<GroupRecord["oldFiles"]>;

const payloadIdentity = (stat: { dev: number; ino: number; birthtimeMs: number }) =>
  `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;

function stagedPayloadId(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? payloadIdentity(stat) : undefined;
}

function unlinkStagedPayload(dir: Folder, payloadId: string | undefined): void {
  if (!payloadId || folderId(dir.folder) !== dir.id) return;
  const path = join(dir.folder, "payload");
  if (stagedPayloadId(path) === payloadId) unlinkSync(path);
}

/** Only this reserved private directory has a payload slot owned by the copy. */
function clearStaging(first: Folder, staging: NonNullable<OldFiles["staging"]>): void {
  if (!/^\.murage-copy-[A-Za-z0-9]{6}$/.test(staging.name)) return;
  const dir = join(first.folder, staging.name), id = folderId(dir);
  if (folderId(first.folder) !== first.id || !names(id, staging.id, undefined)) return;
  unlinkStagedPayload({ folder: dir, id: id! }, staging.payloadId);
  try { rmdirSync(dir); }
  catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
type Slot = { name: string; made: boolean; targetId?: string; targetExact?: string };

/** Save the chosen folder before making it and pin its identity before writing in it. */
function reserve(root: string, slot: Slot, base: string, save: (slot: Slot) => void): { folder: string; id: string } | null {
  if (slot.name !== base && (!slot.name.startsWith(base + " ") || !/^\d+$/.test(slot.name.slice(base.length + 1)))) return null;
  let folder = join(root, slot.name);
  if (!slot.made) {
    if (lstatSync(folder, { throwIfNoEntry: false }) && (!folderId(folder) || readdirSync(folder).length)) {
      slot = { name: freeName(root, base), made: false };
      save(slot);
      folder = join(root, slot.name);
    }
    mkdirSync(folder, { recursive: true });
  }
  const id = folderId(folder);
  if (!id || (slot.targetId !== undefined && !names(id, slot.targetId, slot.targetExact))) return null;
  const targetExact = exactId(id);
  if (!slot.made || !slot.targetId || slot.targetExact !== targetExact) save({ ...slot, made: true, targetId: rounded(id), targetExact });
  return { folder, id };
}

/** A checkpoint advances only after the normal copy and all later byte versions are safe. */
async function copyProject(store: Store, groupId: string, dataDir: string, now: number, pending: NonNullable<GroupRecord["oldFilesPending"]>): Promise<boolean> {
  const plan = await planFor(store, groupId, dataDir);
  const group = store.group(groupId)!;
  if (!plan.files.length && !group.oldFiles?.later && !group.oldFiles?.deskStamps) {
    if (plan.unread) {
      if (!group.oldFilesPending) store.patchGroupOldFiles(groupId, { oldFilesPending: pending });
      return false;
    }
    if (group.oldFilesPending && group.filesMergedAt !== undefined) {
      // Owed only for desk files found since an empty first pass (:273) that are gone again, with every desk read: nothing is owed. The stamp
      // stays, so a desk file made later is still found. A copy already begun (oldFiles) keeps its debt (W-P10F).
      if (group.oldFiles) return false;
      store.patchGroupOldFiles(groupId, { oldFilesPending: undefined });
    }
    if (group.filesMergedAt === undefined) store.patchGroupOldFiles(groupId, { filesMergedAt: now });
    return true;
  }
  const owed = group.oldFilesPending;
  if (!owed) store.patchGroupOldFiles(groupId, { oldFilesPending: pending });
  const firstPass = group.filesMergedAt === undefined || !group.oldFiles;
  let record = group.oldFiles;
  if (!record) {
    const root = pending.root, id = root && folderId(root);
    if (!root || !id || !((!owed && !pending.rootId) || isRoot(group, pending, id))) return false;
    record = { root, rootId: rounded(id), rootExact: exactId(id), name: freeName(root, OLD_FILES_NAME), made: false };
    store.patchGroupOldFiles(groupId, { oldFiles: record });
  }
  const save = (patch: Partial<NonNullable<typeof record>>) => {
    record = { ...record!, ...patch };
    store.patchGroupOldFiles(groupId, { oldFiles: record });
  };
  const rootNow = folderId(record.root);
  if (!rootNow || !isRoot(group, record, rootNow)) return false;
  // 1.0.26 began this copy with a rounded id: from here on this folder alone is accepted
  if (record.rootExact !== exactId(rootNow)) save({ rootExact: rootNow });
  const first = reserve(record.root, record, OLD_FILES_NAME, next => save(next));
  if (!first) return false;
  if (record.staging) {
    clearStaging(first, record.staging);
    save({ staging: undefined });
  }
  let stage: Folder | undefined;
  const publish: Publish = async (target, path, bytes) => {
    if (folderId(first.folder) !== first.id) throw new Error("The reserved folder changed during the copy.");
    if (!stage) {
      const folder = mkdtempSync(join(first.folder, TMP));
      const id = folderId(folder);
      if (!id) throw new Error("The copy staging folder changed.");
      save({ staging: { name: basename(folder), id: rounded(id) } });
      stage = { folder, id };
    }
    if (folderId(stage.folder) !== stage.id) throw new Error("The copy staging folder changed.");
    const tmp = join(stage.folder, "payload");
    const handle = await open(tmp, "wx", 0o600);
    let payloadId: string | undefined;
    try {
      try {
        const payload = await handle.stat();
        payloadId = payloadIdentity(payload);
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
      save({ staging: { name: basename(stage.folder), id: rounded(stage.id), payloadId } });
      if (folderId(target.folder) !== target.id || folderId(stage.folder) !== stage.id || stagedPayloadId(tmp) !== payloadId) throw new Error("The reserved copy path changed.");
      await link(tmp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      unlinkStagedPayload(stage, payloadId);
    }
  };
  const conflicts: DeskFile[] = [];
  for (const file of plan.files) if (!await place(first, file, publish)) conflicts.push(file);

  if (folderId(first.folder) !== first.id) return false;
  const mainNotes = join(first.folder, OLD_FILES_NOTES);
  const madeNotes = firstPass && !plan.unread && !lstatSync(mainNotes, { throwIfNoEntry: false })
    && await publish(first, mainNotes, notes(plan, conflicts.map(file => file.to)));
  if (conflicts.length || record.later) {
    const root = record.root;
    let slot = record.later;
    if (!slot || slot.made && (!slot.targetId || !names(folderId(join(root, slot.name)), slot.targetId, slot.targetExact))) {
      slot = { name: freeName(root, LATER_FILES_NAME), made: false };
      save({ later: slot });
    }
    const later = reserve(root, slot, LATER_FILES_NAME, next => save({ later: next }));
    if (!later) return false;
    const changed: string[] = [];
    for (const file of conflicts) if (!await place(later, file, publish)) changed.push(file.to);
    if (folderId(later.folder) !== later.id) return false;
    const date = new Date(now).toISOString().slice(0, 10);
    const datedNotes = join(later.folder, OLD_FILES_NOTES);
    if (!lstatSync(datedNotes, { throwIfNoEntry: false })) await publish(later, datedNotes, notes(plan, changed, date));
    if (!firstPass || madeNotes) await appendLaterNotes(first, mainNotes, record.later!.name, date);
    if (changed.length) {
      if (record.staging) clearStaging(first, record.staging);
      save({ later: undefined, staging: undefined });
      return false;
    }
  }
  if (record.staging) clearStaging(first, record.staging);
  const copied = { ...record, later: undefined, staging: undefined, sources: { ...record.sources, ...plan.identities } };
  if (plan.unread) {
    const deskStamps = { ...record.deskStamps, ...Object.fromEntries(Object.keys(plan.identities).map(id => [id, now])) };
    store.patchGroupOldFiles(groupId, { oldFiles: { ...copied, deskStamps } });
    return false;
  }
  store.patchGroupOldFiles(groupId, { oldFiles: { ...copied, deskStamps: undefined }, filesMergedAt: now });
  return true;
}

async function appendLaterNotes(first: Folder, path: string, name: string, date: string): Promise<void> {
  const expected = lstatSync(path, { throwIfNoEntry: false });
  if (!expected?.isFile()) return;
  const handle = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || folderId(first.folder) !== first.id) return;
    const heading = `## Later changes (${name})`;
    if (!(await handle.readFile("utf8")).includes(heading)) {
      await handle.writeFile(`\n${heading}\n\n${date}. See the notes in that folder.\n`);
      await handle.sync();
    }
  } finally { await handle.close(); }
}

const notes = (plan: Plan, changed: string[], date?: string) => [
  date ? `# Files changed after the update (${date})` : "# Files from before the update", "",
  "Murage 1.0.26 copied each bot's old project desk files here, one folder per bot. Nothing was moved: the originals are still where they were.",
  "This folder is yours to move or delete.", "",
  "## Copied from", ...plan.sources.map(line => `- ${line}`), "",
  "## Not copied", ...(plan.skipped.length ? plan.skipped.map(line => `- ${line}`) : ["- nothing"]), "",
  ...(changed.length ? ["## Kept as you changed them (the original is still in the bot's folder)", ...changed.map(line => `- ${line}`), ""] : []),
].join("\n");

/** Boot checks all desks for changes. Opening a project only retries its unfinished pass. */
export async function copyProjectOldFiles(store: Store, dataDir: string, retryId?: string): Promise<void> {
  const now = Date.now();
  const projects = store.groups.filter(group => !group.dm && group.channelProject && group.projectModel === 2
    && projectSettingsFor(database(), group.id)?.endedAt === null).map(group => ({ group, pending: group.oldFilesPending?.root ? group.oldFilesPending : {
    // A record saved with no folder (a 1.0.25 project with only work roots) still owes the copy; it waits for the folder the owner sets (arb-p04-r2).
    root: group.oldFiles?.root ?? group.cwd, rootId: group.oldFiles?.rootId ?? group.folderId,
    rootExact: group.oldFiles ? group.oldFiles.rootExact : group.folderId && exactId(group.folderId),
  } }));
  // Save every first destination, with the drive found there now, before any asynchronous scan: a folder change and a restart while an earlier
  // project copies must not re-aim a later one. A first pass that finds no files clears it (copyProject).
  for (const { group, pending } of projects) {
    if (group.oldFilesPending || group.oldFiles || !pending.root) continue;
    try {
      // A first pass that found nothing owes a copy only for desk files made since (arb-p04-r2 High 2).
      if (group.filesMergedAt !== undefined && !filesSince(store, group.id, dataDir, group.filesMergedAt)) continue;
      if (!pending.rootId) {
        const id = folderId(pending.root);
        if (id) { pending.rootId = rounded(id); pending.rootExact = exactId(id); }
      }
      store.patchGroupOldFiles(group.id, { oldFilesPending: pending });
    } catch (error) { console.warn(`[project-old-files] ${group.id}: ${String(error)}`); }
  }
  for (const { group, pending } of projects) {
    if (retryId !== undefined && (group.id !== retryId || !group.oldFilesPending)) continue;
    // Ended while an earlier project copied: it is a channel again, so no copy.
    if (projectSettingsFor(database(), group.id)?.endedAt !== null) continue;
    try { await copyProject(store, group.id, dataDir, now, pending); }
    catch (error) {
      console.warn(`[project-old-files] ${group.id}: old files not brought in yet (${String(error)})`);
      if (!group.oldFilesPending) {
        try { store.patchGroupOldFiles(group.id, { oldFilesPending: pending }); }
        catch (saveError) { console.warn(`[project-old-files] ${group.id}: ${String(saveError)}`); }
      }
    }
  }
}
