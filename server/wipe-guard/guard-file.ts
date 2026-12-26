// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { windowsAclCheck, windowsAclRestrict } from '../sentinel/win-acl.ts';

export function secureGuardFilePath(path: string): void {
  if (process.platform === 'win32' && (!windowsAclRestrict(path) || windowsAclCheck(path) !== 'owner-only')) throw Error('wipe-guard-private-path-required');
}

export interface GuardFile {
  v: 1;
  socket: string;
  threadId: string;
  token: string;
  roots: readonly string[];
  client: readonly [string, string, ...string[]];
  realTools: Readonly<Record<string, string>>;
  off: boolean;
}
// 1 MiB: room for GUARD_LIMITS.roots (8192) work folders at their real length (about 110 bytes each). client.mjs MAX_GUARD and the
// shim reader (shim/guard-lib.sh) carry the same number; routine-workfolders-1020.test.ts holds the three together.
export const MAX_GUARD_FILE_BYTES = 1024 * 1024;
const absolute = (value: string) => isAbsolute(value) || win32.isAbsolute(value);

const present = (path: string): Stats | undefined => {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
};
/** The same object, still its writer's. A link never is: lstat reads the link itself. */
const sameObject = (now: Stats, then: Stats) => now.dev === then.dev && now.ino === then.ino && now.uid === then.uid;

/** A guard file Murage wrote. Calling it removes the file, if that is still what is there. */
export interface WrittenGuard { (): void; readonly file: string; readonly identity: Stats; readonly token: string }
/** Is the guard Murage wrote what is at this path now? undefined: nothing is there. */
function holdsGuard(path: string, guard: WrittenGuard): boolean | undefined {
  const current = present(path);
  if (!current) return undefined;
  return current.isFile() && sameObject(current, guard.identity) && (JSON.parse(readFileSync(path, 'utf8')) as GuardFile).token === guard.token;
}
// Do not remove a replacement belonging to another turn, even at the same path.
function removeGuard(path: string, guard: WrittenGuard): void {
  try { if (holdsGuard(path, guard)) unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** Create only in the random private turn directory; never overwrite a stale file. */
export function writeGuardFile(file: string, data: GuardFile): WrittenGuard {
  if (!data.client.every(absolute) || !Object.values(data.realTools).every(absolute)) throw Error('wipe-guard-absolute-client-and-tools-required');
  const text = JSON.stringify(data) + '\n';
  if (Buffer.byteLength(text) > MAX_GUARD_FILE_BYTES) throw Error('wipe-guard-file-too-large');
  const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  let identity: Stats;
  try { secureGuardFilePath(file); writeFileSync(fd, text); identity = fstatSync(fd); }
  catch (error) { unlinkSync(file); throw error; }
  finally { closeSync(fd); }
  const written: WrittenGuard = Object.assign(() => removeGuard(file, written), { file, identity, token: data.token });
  return written;
}

/** The guard folder a process was started with, kept while that process serves later turns. Each step first proves that
 * the folder and the file in it are still the ones Murage made; anything else is left exactly as it is. */
export interface KeptGuard {
  /** The guard of the turn that comes now takes the place of the one before; undefined: that turn has none. Throws, with
   * nothing of anybody else's touched, when it cannot: the turn then needs a process of its own. */
  arm(current: WrittenGuard | undefined): void;
  /** The process has ended: the file goes, and the folder once it is empty. */
  drop(): void;
  /** Only the folder, once it is empty. */
  sweep(): void;
}
/** made: the folder and the folder it is in, as they were when Murage made it. */
export function keepGuardFolder(written: WrittenGuard, made: { folder: Stats; parent: Stats }): KeptGuard {
  const { file } = written, folder = dirname(file), next = join(folder, 'guard.json.next');
  let own = made.folder, held: WrittenGuard | undefined = written;
  const ours = () => { const now = present(folder); return now && now.isDirectory() && sameObject(now, own); };
  const sweep = () => { try { if (ours()) rmdirSync(folder); } catch { /* not empty yet, or gone already */ } };
  return Object.freeze({
    sweep,
    arm(current: WrittenGuard | undefined) {
      const refuse = () => { throw Error('wipe-guard-folder-replaced'); };
      const mine = ours();
      if (mine === undefined) {
        // Deleted, for example by a clean-up of the temporary folder. Made again only beside the others, never through a link.
        if (!sameObject(lstatSync(dirname(folder)), made.parent)) refuse();
        mkdirSync(folder, { mode: 0o700 });
        own = lstatSync(folder); held = undefined;
        secureGuardFilePath(folder);
      } else if (!mine || process.platform !== 'win32' && (lstatSync(folder).mode & 0o777) !== 0o700) refuse();
      if (held ? !holdsGuard(file, held) : present(file)) refuse();
      if (!current) { if (held) removeGuard(file, held); held = undefined; return; }
      if (!holdsGuard(current.file, current)) refuse();
      // Both names are one file already: a rename between them would do nothing and leave the second name.
      if (held && sameObject(held.identity, current.identity)) return;
      // A link carries the private permissions along, and fails on a name in use. The rename means a command never reads half a file.
      linkSync(current.file, next);
      try {
        // Mac links what a link points to; Linux links the link. Either way only this turn's own file goes in.
        if (!holdsGuard(next, current)) refuse();
        renameSync(next, file);
      } catch (error) { try { unlinkSync(next); } catch { /* the name this call made is gone already */ } throw error; }
      held = current;
    },
    drop() {
      try { if (ours() && held) removeGuard(file, held); } catch { /* unreadable: not provably ours */ }
      sweep();
    },
  });
}
