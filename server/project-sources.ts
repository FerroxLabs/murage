// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Sources (D7) and drops into Files (D8): one list whose first entry is the project folder ("Saves here"),
// then the folders the owner added (today's work_roots), then links, app references and copied-in files
// (channelProject.sources in groups.json, MAIN :19860 (3)). Upload and drag-and-drop copy
// files, and folders with their relative paths, into the project folder (project-drops.ts); nothing is ever overwritten
// and nothing lands outside that folder.
import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { basename, join, resolve } from "node:path";
import { dropRoot, FileRefused as ProjectFileRefused, fileSegments, type DropRoot } from "./project-drops.ts";
import { directory } from "./project-folder-leases.ts";
import { DATA_DIR } from "./config.ts";
import { canonicalProjectRoots, isRemovedWorkRoot, type ProjectWorkRoot } from "./project-work-profile.ts";
import { z } from "zod";
import { CHANNEL_PROJECT_SOURCES_MAX, channelProjectSourceSchema, type ChannelProjectSource } from "../shared/project.ts";

export type ProjectSource =
  | { id: string; kind: "folder"; name: string; path: string; savesHere: boolean }
  | { id: string; kind: "link"; name: string; url: string }
  | { id: string; kind: "app"; name: string; toolkit: string; openable: boolean | null }
  | { id: string; kind: "file"; name: string; path: string };
export { ProjectFileRefused };

/** The project's one folder ("Saves here"): its first work root, else the room's own folder. New project keeps the
 * picked folder only as work_roots[0] (project-new.ts createProjectRows) and a project turn writes there
 * (writer-roots.ts). The same rule as the page's projectFolder (src/components/ProjectPage.tsx); every project
 * folder route (Sources GET/PUT, files GET/PUT) reads it here. */
export const projectFolderOf = (group: { cwd?: string; pinnedCwd?: string | null }, roots: readonly ProjectWorkRoot[]): string | undefined =>
  roots[0]?.path ?? group.cwd ?? group.pinnedCwd ?? undefined;

export function projectSources(cwd: string | undefined, roots: readonly ProjectWorkRoot[], references: readonly ChannelProjectSource[] = [], opens: (toolkit: string) => boolean | null = () => null): ProjectSource[] {
  const saves: ProjectSource[] = cwd ? [{ id: "saves-here", kind: "folder", name: basename(cwd) || cwd, path: cwd, savesHere: true }] : [];
  return [...saves, ...roots.filter(root => root.path !== cwd && !isRemovedWorkRoot(root.path, DATA_DIR)).map((root, index) => ({
    id: `folder-${index}`, kind: "folder" as const, name: root.label && root.label !== "Work folder" ? root.label : basename(root.path) || root.path, path: root.path, savesHere: false,
  })), ...references.map((entry, index): ProjectSource => {
    const id = `ref-${index}`;
    if (entry.kind === "link") return { id, kind: "link", name: entry.label ?? entry.url, url: entry.url };
    if (entry.kind === "app") return { id, kind: "app", name: entry.label, toolkit: entry.toolkit, openable: opens(entry.toolkit) };
    return { id, kind: "file", name: entry.path, path: entry.path };
  })];
}

/** The same list, whatever order each entry's keys came in. */
const listKey = (list: readonly ChannelProjectSource[]) => JSON.stringify(list.map(entry => Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))));

/** The reference list the owner sent (PUT /project/sources), checked: `previous` must be the list stored
 * now (the one the edit was made from), or the edit is refused and nothing is lost to a later write;
 * links are https on one line with no sign-in in the address; a file is a path inside the project folder
 * that is a file there when it is added (one already listed is not re-checked, so a file moved or deleted later
 * never blocks other edits; its row stays until removed). Folders are not references (they go through work-roots). Same entry twice is kept once. */
export function projectReferences(cwd: string | undefined, stored: readonly ChannelProjectSource[], sent: unknown): ChannelProjectSource[] {
  const list = z.array(channelProjectSourceSchema).max(CHANNEL_PROJECT_SOURCES_MAX);
  const parsed = z.object({ previous: list, sources: list }).strict().safeParse(sent);
  if (!parsed.success) throw new ProjectFileRefused(400, "Sources can be links (https), connected apps or files in the project folder.");
  if (listKey(parsed.data.previous) !== listKey(stored)) throw new ProjectFileRefused(409, "Sources changed meanwhile. Try again.");
  const kept = new Map<string, ChannelProjectSource>();
  for (const entry of parsed.data.sources) {
    if (entry.kind === "link" && (new URL(entry.url).username || new URL(entry.url).password)) throw new ProjectFileRefused(400, "Leave the sign-in out of the link.");
    if (entry.kind === "file" && !stored.some(known => known.kind === "file" && known.path === entry.path)) {
      if (!cwd) throw new ProjectFileRefused(409, "Connect the project folder first.");
      const file = join(projectRoot(cwd), ...fileSegments(entry.path));
      let real: string;
      try { real = realpathSync(file); } catch { throw new ProjectFileRefused(400, "That file is not in the project folder."); }
      if (real !== file || !lstatSync(real).isFile()) throw new ProjectFileRefused(400, "That file is not in the project folder.");
    }
    // A label that only repeats the address is not kept, so the list reads back exactly as the panel rebuilds it.
    if (entry.kind === "link" && entry.label === entry.url) delete entry.label;
    kept.set(entry.kind === "link" ? `link ${entry.url}` : entry.kind === "app" ? `app ${entry.toolkit} ${entry.label}` : `file ${entry.path}`, entry);
  }
  return [...kept.values()];
}

/** The project folder as stored, only while it is a folder and not a link put in its place: a link there would send
 * every copy, and every file check, to wherever it points. A saved path that runs through a link ABOVE the folder (macOS
 * /tmp, a linked cloud drive) is the owner's own layout and stays usable. */
function projectRoot(folder: string): string {
  let root: string;
  try { root = directory(folder).canonicalPath; } catch { throw new ProjectFileRefused(409, "The project folder is missing. Pick it again."); }
  if (lstatSync(resolve(folder)).isSymbolicLink()) throw new ProjectFileRefused(409, "The project folder is now a link to another place. Pick it again.");
  return root;
}

/** The project's folder as files are dropped on it and placed in it: the very folder that was picked, not another one that
 * stands at its path now. */
export function projectDropRoot(group: { cwd?: string; pinnedCwd?: string | null; folderId?: string }, roots: readonly ProjectWorkRoot[]): DropRoot {
  const folder = projectFolderOf(group, roots);
  if (!folder) throw new ProjectFileRefused(409, "Pick a folder for this project first.");
  const now = dropRoot(projectRoot(folder)), picked = roots[0] ? `${roots[0].dev}:${roots[0].ino}` : folder === group.cwd ? group.folderId : undefined;
  if (picked && picked !== `${now.dev}:${now.ino}`) throw new ProjectFileRefused(409, "The project folder is missing or changed. Pick it again.");
  return now;
}

export function projectBrowseRoot(folder: string | undefined) {
  if (!folder) throw new ProjectFileRefused(409, "Pick a folder for this project first.");
  const root = projectRoot(folder);
  const checked = canonicalProjectRoots([{ path: root }], { dataDir: DATA_DIR })[0]!;
  const identity = lstatSync(root, { bigint: true });
  const stat = lstatSync(root);
  // The saved path identifies the project. Its current directory must stay put during this read.
  if (checked.path !== root || !identity.isDirectory() || !stat.isDirectory()
    || identity.dev.toString() !== checked.dev || identity.ino.toString() !== checked.ino
    || stat.dev !== Number(identity.dev) || stat.ino !== Number(identity.ino)) {
    throw new ProjectFileRefused(409, "The project folder is missing or changed. Pick it again.");
  }
  return { root, stat };
}

/** Search this project (D10d, design r4 6.7 (d)): the files in the project folder whose NAME holds the words, at most 12,
 * as paths inside it. Contents are never read. The walk is bounded (5000 entries, 8 levels), lists a link by nothing and
 * never follows one, and skips hidden entries and node_modules. No folder, or one that is gone, finds nothing. */
export function projectFileNames(folder: string | undefined, query: string): string[] {
  const words = query.trim().toLowerCase();
  if (!folder || !words) return [];
  let root: string;
  try { root = projectRoot(folder); } catch { return []; }
  const found: string[] = [];
  const queue: { dir: string; rel: string; depth: number }[] = [{ dir: root, rel: "", depth: 0 }];
  let visited = 0;
  while (queue.length) {
    const { dir, rel, depth } = queue.shift()!;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > 5000 || found.length >= 12) return found;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (depth < 7) queue.push({ dir: join(dir, entry.name), rel: path, depth: depth + 1 }); }
      else if (entry.isFile() && entry.name.toLowerCase().includes(words)) found.push(path);
    }
  }
  return found;
}
