// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Drops and uploads into a project (D7/D8): what was dropped, as files with their paths inside any dropped
// folder, and the copy of each into the project through PUT /project/files (never overwrites).
import { api } from "@/state/store";

export interface DroppedFile { path: string; file: File }
export interface DroppedFolder { name: string; path: string }
type Entry = { isFile: boolean; isDirectory: boolean; name: string; file?(done: (file: File) => void, fail: (error: unknown) => void): void; createReader?(): { readEntries(done: (entries: Entry[]) => void, fail: (error: unknown) => void): void } };

async function walk(entry: Entry, prefix: string, out: DroppedFile[]): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) { out.push({ path, file: await new Promise<File>((done, fail) => entry.file!(done, fail)) }); return; }
  if (!entry.isDirectory || !entry.createReader) return;
  const reader = entry.createReader();
  // readEntries answers in batches until an empty one.
  for (;;) {
    const batch = await new Promise<Entry[]>((done, fail) => reader.readEntries(done, fail));
    if (!batch.length) return;
    for (const child of batch) await walk(child, path, out);
  }
}

/** Everything a drop carries. A dropped folder that has a path on this computer (desktop app) is also named in
 * `folders`, so a Sources drop can add it where it is; its files are listed either way. */
export async function droppedItems(transfer: DataTransfer | null): Promise<{ files: DroppedFile[]; folders: DroppedFolder[] }> {
  const files: DroppedFile[] = [], folders: DroppedFolder[] = [];
  if (!transfer) return { files, folders };
  const items = [...(transfer.items ?? [])].filter(item => item.kind === "file");
  if (!items.length) { for (const file of [...(transfer.files ?? [])]) files.push({ path: file.name, file }); return { files, folders }; }
  // Entries and files are read before any await: the browser empties the drop once the handler yields.
  const taken = items.map(item => ({ entry: item.webkitGetAsEntry?.() as Entry | null, file: item.getAsFile() }));
  for (const { entry, file } of taken) {
    if (entry?.isDirectory) {
      const path = file ? window.muragebox?.getPathForFile?.(file) : undefined;
      if (path) folders.push({ name: entry.name, path });
      await walk(entry, "", files);
    } else if (file) files.push({ path: file.name, file });
  }
  return { files, folders };
}

/** The dropped folders that have a path on this computer (desktop app), read at once and not walked: the chat adds
 * them where they are (design r4 6.5). Read before any await, as the browser empties the drop once the handler yields. */
export function droppedFolders(transfer: DataTransfer | null): DroppedFolder[] {
  return [...(transfer?.items ?? [])].flatMap((item) => {
    const entry = item.kind === "file" ? item.webkitGetAsEntry?.() : null;
    const file = entry?.isDirectory ? item.getAsFile() : null;
    const path = file ? window.muragebox?.getPathForFile?.(file) : undefined;
    return entry && path ? [{ name: entry.name, path }] : [];
  });
}

/** Each PUT answers with the name already in the folder. Stop at the first refusal and name the rest. */
export async function copyIntoProject(groupId: string, files: readonly DroppedFile[], how: { sources?: true } = {}) {
  const copied: string[] = [];
  let drop: string | null = null;
  for (const [index, { path, file }] of files.entries()) {
    try {
      const answer = await api(`/api/groups/${encodeURIComponent(groupId)}/project/files?path=${encodeURIComponent(path)}&drop=${drop ?? "new"}&left=${files.length - index - 1}${how.sources ? "&sources=1" : ""}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: file }) as { path: string; drop: string; error?: string };
      if (!answer.path || !answer.drop) throw new Error("Murage couldn’t confirm the copy. Check the project folder.");
      copied.push(answer.path);
      drop = answer.drop;
      if (answer.error) return { copied, drop, error: answer.error };
    } catch (cause) {
      const names = files.slice(index).map(file => file.path).join(", ");
      if ((cause as { body?: { code?: string } })?.body?.code === "drop_ended") drop = null;
      return { copied, drop, error: `${names}: ${cause instanceof Error ? cause.message : String(cause)}` };
    }
  }
  return { copied, drop, error: null };
}

export const fileCount = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
export async function undoDrop(groupId: string, drop: string) {
  const { removed, left } = await api(`/api/groups/${encodeURIComponent(groupId)}/project/files/undo`, { method: "POST", body: JSON.stringify({ drop }) }) as { removed: number; left?: string[] };
  if (!removed && !left?.length) throw new Error("Murage couldn’t confirm the removal. Check the project folder.");
  const done = removed ? `${fileCount(removed)} removed.` : "";
  if (left?.length) throw new Error(`${done ? done + " " : ""}Couldn’t remove ${left.join(", ")}. Check the project folder.`);
  return done;
}

export const copiedSentence = (count: number, folder: string) => `Copied ${fileCount(count)} into ${folder}`;

type ProjectRoots = { settings: { revision: number; workRoots?: Array<{ path: string; label: string }>; workProfile?: "ask" | "auto-in-roots" } };
// Only an explicit pick can renew the first root. Echoing the list to edit another folder keeps its identity.
export async function changeProjectRoots(groupId: string, change: ((roots: Array<{ path: string; label?: string }>) => Array<{ path: string; label?: string }>) | null, picked: string[] = []) {
  const base = `/api/groups/${encodeURIComponent(groupId)}`;
  const { settings } = (await api(`${base}/project`)) as ProjectRoots;
  const roots = (settings.workRoots ?? []).map(({ path, label }) => ({ path, label }));
  const repicked = picked.find(path => path === roots[0]?.path);
  if (!change && !repicked) return settings.workProfile;
  await api(`${base}/project/work-roots`, { method: "PUT", body: JSON.stringify({ expectedRevision: settings.revision, roots: change?.(roots) ?? roots, repicked }) });
  return settings.workProfile;
}

/** Adds folders where they are (Sources and the chat use this one path), skipping ones already added. */
export const addProjectFolders = async (groupId: string, paths: string[]) =>
  (await changeProjectRoots(groupId, (roots) => [...roots, ...paths.filter((path) => !roots.some((root) => root.path === path)).map((path) => ({ path }))], paths)) === "auto-in-roots" ? "Added. Bots work there without asking." : "Added.";

export const MEMORY_DROP_FOLDER_LINE = "Drop a file, or add the folder as a source";
export type MemoryDropAnswer = { kept: number; line: string; undo?: Record<string, unknown> };
/** A file dropped on the project's Memory (design r4 6.5): the server reads it in an intake turn that can only list what to
 * remember. The desktop app gives the real path (opened there, never through a link); a browser sends the file's text. */
export async function dropOnMemory(groupId: string, file: File): Promise<MemoryDropAnswer> {
  const path = window.muragebox?.getPathForFile?.(file);
  const body = path ? { path } : { name: file.name, text: await new Promise<string>((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result));
    reader.onerror = () => fail(reader.error);
    reader.readAsText(file);
  }) };
  return (await api(`/api/groups/${encodeURIComponent(groupId)}/project/memory-drop`, { method: "POST", body: JSON.stringify(body) })) as MemoryDropAnswer;
}
