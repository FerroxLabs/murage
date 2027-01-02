// SPDX-License-Identifier: AGPL-3.0-or-later
import { tmpdir } from 'node:os';

export type ScriptEditPaths = Iterable<string> & Pick<ReadonlySet<string>, 'size' | 'has'>;

/** The shell-only paths are disjoint from the file journal. */
export class ScriptEditUnion implements ScriptEditPaths {
  readonly files: ScriptEditPaths | undefined;
  readonly shellOnly: ScriptEditPaths;
  constructor(files: ScriptEditPaths | undefined, shellOnly: ScriptEditPaths) {
    this.files = files;
    this.shellOnly = shellOnly;
  }
  get size(): number { return (this.files?.size ?? 0) + this.shellOnly.size; }
  has(path: string): boolean { return !!this.files?.has(path) || this.shellOnly.has(path); }
  *[Symbol.iterator](): IterableIterator<string> {
    yield* this.files ?? [];
    yield* this.shellOnly;
  }
}

/** Compare alternate Windows names in lowercase Git Bash spelling. */
export const gitBashPath = (path: string, temp?: string): string => path.replace(/\\/g, '/').replace(/^\/\/[?.]\/(?=[a-z]:)/i, '').replace(/^\/tmp(?=\/|$)/, () => (temp ?? tmpdir()).replace(/\\/g, '/'))
  .replace(/^(?:\/cygdrive\/([a-z])|([a-z]):)(?=\/|$)/i, (_, mount?: string, drive?: string) => `/${mount ?? drive}`).toLowerCase();
export const driveSpelling = (path: string): boolean => /^[a-z]:/i.test(path);
export const OTHER_SHELL = /\.(?:cmd|bat|ps1)$/i;

type WindowsEdits = { temp: string; names: Map<string, string>; native: Set<string>; invalid?: true };
const journalIndexes = new WeakMap<ScriptEditPaths, WindowsEdits>();

function indexPath(index: WindowsEdits, path: string): void {
  if (typeof path !== 'string') { index.invalid = true; return; }
  const key = gitBashPath(path, index.temp);
  if (!index.names.has(key) || driveSpelling(path)) index.names.set(key, path);
  if (OTHER_SHELL.test(path)) index.native.add(path);
}

export function windowsScriptEdits(edits: ScriptEditPaths | undefined): WindowsEdits {
  const temp = tmpdir();
  const current = edits && journalIndexes.get(edits);
  if (current?.temp === temp) return current;
  const index = { temp, names: new Map<string, string>(), native: new Set<string>() };
  for (const path of edits ?? []) indexPath(index, path);
  if (current && edits) journalIndexes.set(edits, index);
  return index;
}

/** Only the owning journal can keep an index across checks. */
export function appendSessionScriptEdits(edits: Set<string>, paths: Iterable<string>): Set<string> {
  const index = process.platform === 'win32' ? windowsScriptEdits(edits) : undefined;
  if (index) journalIndexes.set(edits, index);
  for (const path of paths) {
    if (edits.has(path)) continue;
    edits.add(path);
    if (index) indexPath(index, path);
  }
  return edits;
}
