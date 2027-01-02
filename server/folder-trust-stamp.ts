import { randomUUID } from "node:crypto";
import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { chainDirs } from "./folder-trust.ts";
import { answerFromTrustFs } from "./trust-fs.ts";

const MAX_ENTRIES = 2_000;
const gone = (error: NodeJS.ErrnoException) => { if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? "")) return null; throw error; };

/** `name` below `dir` in every spelling there is: an engine may read AGENTS.md and Agents.md where both exist, a scan names one. */
async function spellings(dir: string, [part, ...rest]: string[]): Promise<string[]> {
  if (part === undefined) return [dir];
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "EPERM" ? [part] : gone(error) ?? []);
  const found: string[] = [];
  for (const name of names.sort()) if (name.toLowerCase() === part.toLowerCase()) found.push(...await spellings(join(dir, name), rest));
  return found;
}

/** What these files and folders look like now: a kept engine read them when it started, so a changed one needs a new engine. A link
 * counts by its target, and a linked folder by what it holds, once. More entries than the limit, or one that cannot be read, never
 * equals another stamp. */
export async function fileStamp(dirs: readonly string[], names: readonly string[], maxEntries = MAX_ENTRIES): Promise<string[]> {
  const found: string[] = [], followed = new Set<string>();
  const visit = async (path: string): Promise<void> => {
    if (found.length >= maxEntries) throw new Error("too many entries");
    const entry = await lstat(path).catch(gone);
    if (!entry) return;
    const target = entry.isSymbolicLink() ? await stat(path).catch(gone) : entry;
    found.push(JSON.stringify([path, entry === target ? null : await readlink(path),
      ...(!target || target.isDirectory() ? [target?.ino] : [target.ino, target.mtimeMs, target.ctimeMs, target.size])]));
    if (!target?.isDirectory()) return;
    if (entry !== target) {
      const real = await realpath(path);
      if (followed.has(real)) return;
      followed.add(real);
    }
    for (const name of (await readdir(path)).sort()) await visit(join(path, name));
  };
  try {
    for (const dir of dirs) for (const name of names) for (const path of await spellings(dir, name.split("/"))) await visit(path);
    return found;
  } catch { return [randomUUID()]; }
}

/** The folder's own configuration files: `sources` are the scan's names, looked up where the scan looked. */
export async function folderTrustFileStamp(folder: string, sources: readonly string[], maxEntries?: number): Promise<string[]> {
  return await fileStamp(await answerFromTrustFs(new Map(), () => chainDirs(folder)), sources, maxEntries);
}
