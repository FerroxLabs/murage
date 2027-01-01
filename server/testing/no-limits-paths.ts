// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { protectedReferent } from './no-limits-a4-fixture.ts';
import { noLimitsDisk, type NoLimitsDisk } from '../no-limits-fs.ts';

// The resolver publishes slash paths, including drive-qualified Windows names.
export const fixturePath = (...parts: string[]) => join(...parts).split(sep).join('/');
export const scratch = (prefix: string) => fixturePath(mkdtempSync(join(tmpdir(), prefix)));
export const systemFile = fixturePath(protectedReferent());
export const systemDir = fixturePath(dirname(systemFile));
export const physicalDir = fixturePath(realpathSync.native(systemDir));

// Approval fingerprints name the native physical directory, including the drive.
export const firstSystemRoot = process.platform === 'win32' ? realpathSync.native(process.env.SystemRoot ?? 'C:\\Windows') : realpathSync('/etc');

/** A folder that exists inside a protected folder, for a `cd` into it and back up; the parent's own path as the system gives it. */
export const systemChild = process.platform === 'win32' ? systemDir : '/etc/ssl';
export const physicalParent = fixturePath(realpathSync.native(dirname(systemChild)));
export const physicalChild = fixturePath(realpathSync.native(systemChild));

/** A disk that also holds files whose names Windows cannot store (`*`, a backslash): each listed path answers as its stand-in,
 * a real file or link beside it. */
export function diskNaming(names: Readonly<Record<string, string>>): NoLimitsDisk {
  const real = (path: string) => names[path] ?? path, stands = new Map(Object.entries(names).map(([path, stand]) => [stand, path]));
  return { lstat: path => noLimitsDisk.lstat(real(path)), stat: path => noLimitsDisk.stat(real(path)), readlink: path => noLimitsDisk.readlink(real(path)),
    readdir: path => noLimitsDisk.readdir(path).map(name => { const shown = stands.get(fixturePath(path, name)); return shown === undefined ? name : shown.slice(fixturePath(path).length + 1); }) };
}
