// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Sources (D7) and drops into Files (D8): one list whose first entry is the project folder ("Saves here"),
// then the folders the owner added (today's work_roots), then links, app references and copied-in files
// (channelProject.sources in groups.json, MAIN :19860 (3)). Upload and drag-and-drop copy
// files, and folders with their relative paths, into the project folder; nothing is ever overwritten
// and nothing lands outside that folder.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeSync, type Dirent } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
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
export const PROJECT_FILE_MAX_BYTES = 200 * 1024 * 1024;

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
      const file = join(projectRoot(cwd), ...projectFileSegments(entry.path));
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

export class ProjectFileRefused extends Error {
  readonly status: number;
  readonly code?: "file_exists";
  constructor(status: number, message: string, code?: "file_exists") {
    super(message);
    this.status = status;
    this.code = code;
  }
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

/** The relative path a drop carries ("notes.md", "Research/2024/a.pdf"), split into safe segments. */
export function projectFileSegments(relative: unknown): string[] {
  if (typeof relative !== "string" || !relative || relative.length > 1024 || relative.includes("\0") || relative.includes("\\") || relative.startsWith("/"))
    throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
  const parts = relative.split("/");
  if (parts.length > 32 || parts.some(part => !part || part === "." || part === ".." || part.includes(":") || part.length > 255))
    throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
  return parts;
}

/** Writes one dropped or uploaded file into the project folder. Missing subfolders are made; a symlinked
 * subfolder, an existing file of the same name, or a body over the limit refuses and leaves no file. */
export async function writeProjectFile(folder: string | undefined, relative: unknown, body: Readable, limit = PROJECT_FILE_MAX_BYTES): Promise<{ path: string; bytes: number }> {
  if (!folder) throw new ProjectFileRefused(409, "Pick a folder for this project first.");
  const parts = projectFileSegments(relative);
  const root = projectRoot(folder);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    let stat; try { stat = lstatSync(parent); } catch { mkdirSync(parent); stat = lstatSync(parent); }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
  }
  const inside = () => { try { const real = realpathSync.native(parent); return real === parent && (parent === root || parent.startsWith(root + sep)); } catch { return false; } };
  if (!inside()) throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
  const target = join(parent, parts.at(-1)!);
  // The bytes are copied into a hidden file at the top of the project folder, never in the subfolder: a subfolder moved
  // out of the project mid-copy holds none of them. Only a finished copy is linked under its name, after the checks;
  // a link never replaces a file. A refused copy is emptied through its own handle and its names are removed.
  const clash = () => new ProjectFileRefused(409, `${parts.join("/")} is already in the project folder.`, "file_exists");
  try { lstatSync(target); throw clash(); } catch (cause) { if (cause instanceof ProjectFileRefused) throw cause; }
  const staged = join(root, `.murage-drop-${randomUUID()}`);
  const fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
  const opened = fstatSync(fd);
  const ours = (name: string) => { try { const now = lstatSync(name); return now.dev === opened.dev && now.ino === opened.ino; } catch { return false; } };
  // The handle would follow the project folder itself if it were moved mid-copy, so every chunk first checks that it is
  // still where it was picked and the hidden file is still ours; the copy stops at the first chunk that fails.
  const rootHere = () => { try { return realpathSync.native(root) === root && ours(staged); } catch { return false; } };
  let bytes = 0, linked = false;
  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      bytes += buffer.length;
      if (bytes > limit) throw new ProjectFileRefused(413, "That file is too large to copy in.");
      if (!rootHere()) throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
      // A write may take only part of the chunk (a size limit or a full disk); the rest is written or the copy fails.
      try { for (let done = 0; done < buffer.length;) done += writeSync(fd, buffer, done, buffer.length - done); }
      catch (cause) { throw ["EFBIG", "ENOSPC", "EDQUOT"].includes((cause as NodeJS.ErrnoException).code ?? "") ? new ProjectFileRefused(413, "That file is too large to copy in.") : cause; }
    }
    if (!inside() || !ours(staged)) throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
    try { linkSync(staged, target); linked = true; } catch (cause) {
      throw (cause as NodeJS.ErrnoException).code === "EEXIST" ? clash() : cause;
    }
    // Paths are checked by name, so a folder swapped for a link between the check and the link is caught here.
    if (!inside() || !ours(target)) throw new ProjectFileRefused(400, "Choose a file inside the project folder.");
    unlinkSync(staged);
    closeSync(fd);
  } catch (cause) {
    try { ftruncateSync(fd, 0); closeSync(fd); } catch { /* already closed */ }
    if (ours(staged)) try { unlinkSync(staged); } catch { /* nothing left */ }
    if (linked && ours(target)) try { unlinkSync(target); } catch { /* nothing left */ }
    throw cause;
  }
  return { path: parts.join("/"), bytes };
}
