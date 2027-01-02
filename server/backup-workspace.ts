// Keep the closed backup trigger independent of the offline snapshot and its engine dependencies.
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** A name alone says nothing about who made a folder. Walk Python
 * environments too, keeping the files their installers cannot account for. */
export function rebuildableFolder(absolute: string, stored: string): boolean {
  if (WORK_ROOT.test(stored) || isFile(join(absolute, "pyvenv.cfg"))) return false;
  if (isCacheTag(join(absolute, "CACHEDIR.TAG"))) return true;
  if (basename(absolute) !== "node_modules") return false;
  const manifest = join(dirname(absolute), "package.json");
  try {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const project = JSON.parse(readFileSync(manifest, "utf8"));
    return ["dependencies", "devDependencies", "optionalDependencies"].some(field => {
      const list = project?.[field];
      return list && typeof list === "object" && !Array.isArray(list) &&
        Object.entries(list).some(([name, version]) => name && typeof version === "string" && version.trim());
    });
  } catch { return false; }
}
/** https://bford.info/cachedir/: only a tag that begins with this marks a cache; an owner's file of that name does not. */
const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
/** A bot's folder, one team's, project's or room's folder, `threads`, or one task's folder, by its stored path. */
const WORK_ROOT = /^workspaces\/[^/]+(?:(?<=\.(?:teams|projects|rooms))\/[^/]+)?(?:\/(?:project-)?threads(?:\/[^/]+)?)?$/;
const isFile = (path: string): boolean => { try { return lstatSync(path).isFile(); } catch { return false; } };
function isCacheTag(path: string): boolean {
  if (!isFile(path)) return false;
  let input: number | undefined;
  try {
    input = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    const prefix = Buffer.alloc(CACHE_SIGNATURE.length);
    return readSync(input, prefix, 0, prefix.length, 0) === prefix.length && prefix.toString("latin1") === CACHE_SIGNATURE;
  } catch { return false; } finally { if (input !== undefined) closeSync(input); }
}
const listed = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
/** The files an environment's packages list as theirs, by path, with the sum each had when it was installed (every installer writes a
 * package's list, `*.dist-info/RECORD`: path,sha256=sum,size), and the package folders that hold such a list. */
function environmentFiles(environment: string): { sums: Map<string, string>; folders: string[] } {
  const sums = new Map<string, string>(), folders: string[] = [];
  for (const lib of listed(environment).filter(name => /^lib(?:64)?$/i.test(name) && !lstatSync(join(environment, name)).isSymbolicLink()).map(name => join(environment, name))) {
    for (const site of [join(lib, "site-packages"), ...listed(lib).map(name => join(lib, name, "site-packages"))]) {
      const records = listed(site).filter(name => name.endsWith(".dist-info")).map(name => join(site, name, "RECORD")).filter(isFile);
      if (records.length) folders.push(site);
      for (const record of records) {
        let text: Buffer;
        try { text = readFileSync(record); } catch { continue; }
        sums.set(record, createHash("sha256").update(text).digest("base64url"));
        for (const line of text.toString("utf8").split(/\r?\n/)) {
          const [, name, sum] = /^("(?:[^"]|"")*"|[^",]*),sha256=([\w-]+),\d*$/.exec(line) ?? [];
          if (name && sum) sums.set(resolve(site, name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name), sum);
        }
      }
    }
  }
  return { sums, folders };
}
/** Whether a file still has the sum its installer wrote down. One that cannot be read is not known to. */
function hasSum(path: string, sum: string): boolean {
  let input: number | undefined;
  try {
    input = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
    for (let length: number; (length = readSync(input, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, length));
    return hash.digest("base64url") === sum;
  } catch { return false; } finally { if (input !== undefined) closeSync(input); }
}

/** The live estimate and the stage must agree about caches and installed packages. */
export function workspaceExclusions(root: string, omitted?: (path: string) => void) {
  const installed = new Map<string, string>(), packageFolders: string[] = [];
  return {
    skipFolder(absolute: string, source: string) {
      if (!source.startsWith("workspaces" + sep)) return false;
      const stored = source.split(sep).join("/");
      const workRoot = WORK_ROOT.test(stored);
      if (rebuildableFolder(absolute, stored)) {
        if (!packageFolders.some(folder => absolute.startsWith(folder + sep))) omitted?.(source);
        return true;
      }
      if (isFile(join(absolute, "pyvenv.cfg"))) {
        const { sums, folders } = environmentFiles(absolute);
        for (const [path, sum] of sums) if (path.startsWith(absolute + sep)) installed.set(path, sum);
        packageFolders.push(...folders);
        // A bot's or task's own folder still holds work. Only its package folders are listed.
        for (const folder of workRoot ? folders : [absolute]) omitted?.(relative(root, folder));
      }
      return false;
    },
    skipFile(absolute: string) {
      const sum = installed.get(absolute);
      return sum !== undefined && hasSum(absolute, sum);
    },
  };
}
