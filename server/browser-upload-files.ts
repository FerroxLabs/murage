// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which files a bot may attach to a web page (agent_browser_upload), and their bytes.
//
// Murage reads each file once, here, and the page is given exactly those bytes (browser-upload.ts). Nothing opens the path a second
// time, so a file or link swapped after the check never reaches a site. The rules hold at every level, No limits included:
//   - a full path to an ordinary file that exists;
//   - its real place, after every link, is in the bot's own folder or in a folder the owner gave the bot;
//   - never Murage's own data folder outside the bot's own folder there, never the keys the owner handed the bot, never a key or
//     sign-in file: by the one sensitive list (shared/sensitive-paths.ts), by its name (auto-approve.ts OWN_READ_SECRET_NAME), or
//     because it holds a private key.
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, parse } from "node:path";
import type { UploadRefusal } from "../shared/browser-note.ts";
import { inProjectCheck } from "../shared/in-project.ts";
import { ArtifactError, readVerifiedArtifactFile } from "./artifacts.ts";
import { OWN_READ_SECRET_NAME } from "./auto-approve.ts";
import { conversationRoots, managedPathIsLinked, managedRootIsLinked, ownWorkspaceRoots } from "./own-workspace-approval.ts";
import { inside } from "./partition-files.ts";

/** All files of one upload together. */
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const UPLOAD_MAX_FILES = 20;

export interface UploadFolders {
  /** The folders Murage keeps for this bot (own-workspace-approval.ts). */
  own: readonly string[];
  /** The folders the owner gave this bot or this conversation. */
  given: readonly string[];
  /** Murage's data folders: only `own` counts inside them. */
  murage: readonly string[];
  /** The owner's home: too wide to be a folder given to a bot. */
  home: string;
}
/** `path` is the file's real place, after every link. */
export interface UploadFile { path: string; name: string; type: string; modified: number; bytes: Buffer }
/** One file's identity, for the approval card's answer: the same place, name and bytes. */
export const uploadFileKey = (file: UploadFile): string => createHash("sha256").update(JSON.stringify([file.path, file.name])).update(file.bytes).digest("hex");
export type UploadFiles = { ok: true; files: UploadFile[] } | { ok: false; line: string; /** The refused file and why, for the chat (shared/browser-note.ts). */ name: string; code?: UploadRefusal };

/** What the browser's own file picker would report for these names. A page reads it (`file.type`); an unknown one is left empty, as Chrome does. */
const TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", html: "text/html", md: "text/markdown", json: "application/json", xml: "text/xml", rtf: "application/rtf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", odt: "application/vnd.oasis.opendocument.text",
  zip: "application/zip", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/x-m4a", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};
const typeOf = (name: string): string => { const at = name.lastIndexOf("."); const ending = name.slice(at + 1).toLowerCase(); return at >= 0 && Object.hasOwn(TYPES, ending) ? TYPES[ending]! : ""; };
const realOf = (path: string): string | undefined => { try { return realpathSync.native(path); } catch { return undefined; } };
/** The folders one turn may upload from. `chosen`: what the owner picked for the bot or this conversation, which also names Murage's own
 * folder for it when nothing was picked. That one is never a folder the owner gave: it counts only as `own`, and only while no link
 * stands in it, so a linked conversation or partition folder never opens the place it leads to. */
export function uploadFolders(input: { dataDir: string; botId: string; threadId: string; ownerTurn: boolean; chosen: readonly (string | null | undefined)[]; userData?: string; home: string }): UploadFolders {
  const { dataDir, botId } = input, managed = join(dataDir, "workspaces"), realManaged = realOf(managed);
  return {
    own: managedPathIsLinked(dataDir, botId) ? [] : (input.ownerTurn ? ownWorkspaceRoots(input) : conversationRoots(input)).filter(root => !managedRootIsLinked(dataDir, root)),
    given: input.chosen.filter((folder): folder is string => typeof folder === "string" && isAbsolute(folder) && !inside(folder, managed) && !(realManaged !== undefined && inside(folder, realManaged))),
    murage: [dataDir, managed, join(input.home, ".murage"), ...(input.userData ? [input.userData] : [])],
    home: input.home,
  };
}
/** A private key in the file's own text: PEM and OpenSSH, PGP, PuTTY. */
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d/u;
const holdsPrivateKey = (bytes: Buffer): boolean => (bytes.includes("PRIVATE KEY") || bytes.includes("PuTTY-User-Key-File-")) && PRIVATE_KEY.test(bytes.toString("latin1"));
/** A path as a sentence may carry it: one line, bounded. */
const shown = (path: string): string => JSON.stringify(path.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 300));

function readOne(path: string, folders: UploadFolders, limit: number): UploadFile | string | { line: string; code: UploadRefusal } {
  const no = (code: UploadRefusal, line: string) => ({ line, code });
  if (!isAbsolute(path)) return `${shown(path)} is not a full path. Give each file's full path, starting from the top folder.`;
  let real: string;
  try { real = realpathSync.native(path); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? no("not_file", `There is no file at ${shown(path)}.`) : `Murage could not open ${shown(path)}.`; }
  const home = realOf(folders.home);
  const own = folders.own.map(realOf).filter((folder): folder is string => folder !== undefined);
  const given = folders.given.map(realOf).filter((folder): folder is string => folder !== undefined && folder !== home && folder !== parse(folder).root);
  const ownRoot = own.find(folder => inside(real, folder));
  const root = ownRoot ?? given.find(folder => inside(real, folder));
  if (ownRoot === undefined && folders.murage.map(realOf).some(folder => folder !== undefined && inside(real, folder))) return no("murage", `${shown(path)} belongs to Murage itself. Murage's own files are never uploaded.`);
  if (root === undefined) return no("outside", `${shown(path)} is outside your own folder and the folders the owner gave you${real === path ? "" : ", or is a link that leads outside them"}, so it was not attached. Files to upload must be in one of those folders.`);
  const below = real.slice(root.length).split(/[\\/]/u);
  const verdict = inProjectCheck(real, root);
  if ((ownRoot !== undefined && below.some(part => /^credentials$/iu.test(part))) || (!verdict.ok && verdict.reason === "sensitive")
    || OWN_READ_SECRET_NAME.test(basename(path)) || OWN_READ_SECRET_NAME.test(basename(real))) return no("murage", `${shown(path)} is a key or sign-in file. Those are never uploaded.`);
  if (!verdict.ok) return `Murage could not check where ${shown(path)} is, so it was not attached.`;
  try {
    const stat = statSync(real);
    if (stat.isDirectory()) return no("not_file", `${shown(path)} is a folder. Give the files themselves.`);
    if (stat.isFile() && stat.nlink > 1) return `${shown(path)} is a second name for a file kept elsewhere. Make a copy in your own folder and upload that.`;
    const bytes = readVerifiedArtifactFile(real, limit, stat);
    // The path read is still the path judged: no folder on the way became a link meanwhile.
    if (realOf(real) !== real) return `${shown(path)} changed while Murage was reading it. Try again.`;
    if (holdsPrivateKey(bytes)) return no("murage", `${shown(path)} holds a private key. Those are never uploaded.`);
    return { path: real, name: basename(path), type: typeOf(basename(path)), modified: Math.floor(stat.mtimeMs), bytes };
  } catch (error) {
    if (error instanceof ArtifactError) return error.status === 413 ? `The files are larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB together, which is more than Murage can attach. The owner has to attach them.` : `${shown(path)} is not an ordinary file, or it changed while Murage was reading it.`;
    return `Murage could not read ${shown(path)}.`;
  }
}

/** Every file, or the one line that says why none was attached. */
export function readUploadFiles(paths: readonly string[], folders: UploadFolders): UploadFiles {
  if (paths.length > UPLOAD_MAX_FILES) return { ok: false, line: `At most ${UPLOAD_MAX_FILES} files can be attached at once.`, name: "" };
  const files: UploadFile[] = []; let left = UPLOAD_MAX_BYTES;
  for (const path of paths) {
    const file = readOne(path, folders, left);
    if (typeof file === "string" || "line" in file) return { ok: false, name: path.split(/[\\/]/u).at(-1)!, ...(typeof file === "string" ? { line: file } : file) };
    left -= file.bytes.length; files.push(file);
  }
  return { ok: true, files };
}
