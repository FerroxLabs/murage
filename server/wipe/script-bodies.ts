// SPDX-License-Identifier: AGPL-3.0-or-later
// OVERREACH #6 (MAIN 2026-11-27): a command that runs a script this session wrote has the script's body read for the wipe check, and for nothing else.
import { posix } from 'node:path';
import { openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import type { Node, Script, Word, WipeContext } from './types.ts';
import { parse } from './invocation.ts';
import { cleanText } from './expand.ts';

export const SCRIPT_DEPTH_MAX = 2;
const CWD_MAX = 32;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'source', '.']);
const PYTHONS = /^python[\d.]*$/;
const NODES = new Set(['node', 'nodejs']);
/** Launchers that run the command after them (bundlereview H1: wrapping never hides the script), with the options that take a value. */
const LAUNCHERS: Record<string, ReadonlySet<string>> = {
  nohup: new Set(), time: new Set(), exec: new Set(['-a']), command: new Set(), setsid: new Set(), env: new Set(['-u', '-C', '-S', '--chdir', '--unset']),
  nice: new Set(['-n']), stdbuf: new Set(['-i', '-o', '-e']), timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  // OPUS/FABLE 3aa807147f: `sudo`/`doas` run the command after them too (`-D`/`--chdir` moves it, as env -C does)
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-U', '-r', '-t', '-T', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--other-user', '--role', '--type', '--command-timeout']),
  doas: new Set(['-u', '-C']),
  xargs: new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars']),
};
/** MAIN-RULING :32736: a launcher or interpreter word is the system program only bare or in a system folder; `./env` or `~/bin/nohup` is a script like every other. */
const SYSTEM_DIRS = new Set(['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', '/usr/local/sbin', '/opt/homebrew/bin', '/run/current-system/sw/bin']);
const systemName = (word: string | undefined): string | undefined => {
  const at = word?.lastIndexOf('/') ?? -1;
  return at < 0 ? word : SYSTEM_DIRS.has(posix.normalize(word!.slice(0, at) || '/')) ? word!.slice(at + 1) : undefined;
};
/** Interpreter options that take the next word as their value, alone or ending a bundle (`-euo pipefail`): the value is never the file
 * (OPUS/FABLE 3aa807147f). An option not listed here cannot hide the file either: every other plain argument naming a write is read too. */
const VALUED: Record<ScriptRun['lang'], RegExp> = {
  sh: /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/,
  py: /^-[a-zA-Z]*[WXQ]$/,
  js: /^(?:-[a-zA-Z]*[rC]|--require|--import|--loader|--experimental-loader|--conditions|--input-type|--env-file|--title|--redirect-warnings)$/,
};
/** The letters of an option bundle before its value starts (`-Wignore` is `-W` given `ignore`, never the code option `-e`). */
const OWN_LETTERS: Record<ScriptRun['lang'], RegExp> = { sh: /[oO].*$/, py: /[WXQ].*$/, js: /[rC].*$/ };
/** The words with every leading launcher (and its options, a timeout's duration, env's assignments) taken off; a word that is not plain text stops.
 * `chdirs`: the folders an `env -C`/`--chdir` moves the command into (Astra 44a5597465), tried as a `cd` would be; undefined is a folder not read. */
function unlaunched(words: (string | undefined)[], chdirs: (string | undefined)[] = []): (string | undefined)[] {
  let at = 0;
  for (let name = systemName(words[0]); name !== undefined && Object.hasOwn(LAUNCHERS, name); name = systemName(words[at])) {
    const valued = LAUNCHERS[name]!;
    at++;
    while (words[at]?.startsWith('-') && words[at] !== '--') {
      const option = words[at]!;
      // a bundle of single-letter options: its first letter that takes a value takes the rest of the bundle (`sudo -uroot`), or the next word
      // when it is the last letter (`sudo -nu root`, `env -iC dir`) (Astra 5e074b2595, 4feb1cc084)
      const valuedAt = !option.startsWith('--') && /^-[a-zA-Z]./.test(option) ? [...option].findIndex((letter, i) => i > 0 && valued.has(`-${letter}`)) : -1;
      const takes = valued.has(option) || (valuedAt > 0 && valuedAt === option.length - 1);
      // `sudo -i`/`--login` runs the command in the target user's home, a folder not read here: past it the folder is unknown (Astra f6155dc765)
      if (name === 'sudo' && (option === '--login' || (!option.startsWith('--') && option.slice(1, valuedAt > 0 ? valuedAt : undefined).includes('i')))) chdirs.push(undefined);
      const chdir = name === 'env' ? 'C' : name === 'sudo' ? 'D' : undefined;
      if (chdir && (option === '--chdir' || option === `-${chdir}` || (takes && option[valuedAt] === chdir))) chdirs.push(words[at + 1]);
      else if (chdir && option.startsWith('--chdir=')) chdirs.push(option.slice('--chdir='.length));
      else if (chdir && valuedAt > 0 && option[valuedAt] === chdir) chdirs.push(option.slice(valuedAt + 1));
      at += takes ? 2 : 1;
    }
    if (words[at] === '--') at++;
    if (name === 'timeout' && words[at] !== undefined && /^\d/.test(words[at]!)) at++;
    if (name === 'env' || name === 'sudo') while (words[at] !== undefined && /^\w+=/.test(words[at]!)) at++;
  }
  return at ? words.slice(at) : words;
}
export type ScriptRun = { path: string; lang: 'sh' | 'py' | 'js'; cwd?: string; /** the candidate folders overflowed before this run: the folder it runs in is unknown, so a session-written file of that name is read with an unknown folder (MAIN-RULING c27) */ overflow?: true;
  /** bundlereview H1: the bodies this same text writes to the file with a heredoc (the file may not exist yet) */ body?: string;
  /** the file is also a session edit: its body on disk is read as well, since an append or a write that never runs leaves it there (Astra d31362c8a9) */ disk?: true };

const langOf = (path: string): ScriptRun['lang'] => /\.py$/i.test(path) ? 'py' : /\.(?:m?js|cjs)$/i.test(path) ? 'js' : 'sh';

/** Bounded, regular-file-only read of a script body. Bytes are inspected, never executed. */
export function readScriptBody(path: string): { text: string } | 'unavailable' {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return 'unavailable';
    const bytes = Buffer.alloc(131_073);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used);
      if (count === 0) break;
      used += count;
    }
    return used > 131_072 ? 'unavailable' : { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)) };
  } catch { return 'unavailable'; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const literal = (word: Word): string | undefined => word.parts.every(part => part.k === 'lit') ? word.parts.map(part => part.k === 'lit' ? part.s : '').join('') : undefined;
type Command = { words: (string | undefined)[]; writes: string[]; heredoc?: string };
/** Every simple command's words, literal where the word is plain text, through blocks, groups, functions, pipes and lists, with the files
 * its output redirects name and the heredoc it reads. */
function commandWords(script: Script, out: Command[] = []): Command[] {
  const visit = (node: Node): void => {
    if (node.k === 'cmd') out.push({
      words: node.c.words.map(literal),
      writes: node.c.redirects.filter(r => r.op === '>' || r.op === '>>' || r.op === '>|' || r.op === '&>' || r.op === '&>>').map(r => literal(r.target)).filter((t): t is string => t !== undefined),
      heredoc: node.c.stdinHeredoc ?? node.c.redirects.find(r => r.heredoc !== undefined)?.heredoc,
    });
    else if (node.k === 'pipe') node.stages.forEach(visit);
    else if (node.k === 'list') node.items.forEach(visit);
    else if (node.k === 'block' || node.k === 'func' || node.k === 'group' || node.k === 'subshell') commandWords(node.body, out);
  };
  script.nodes.forEach(visit);
  return out;
}

/** The session-written scripts this text runs: a shell or interpreter given the file, `source`/`.`, or the file run by its own path. */
export function writtenScriptRuns(text: string, ctx: WipeContext, home: string): ScriptRun[] {
  // bundlereview H1 (n4:9690): a script this same text writes with a heredoc (`cat > clean.js <<'EOF' ... EOF`, `tee clean.js <<EOF`) is not a
  // session edit yet, so whatever wraps or chains the run (`;` `&&` `||`, a subshell, a redirect, `&`, a `cd` first) its body is the heredoc
  const inline = new Map<string, string[]>();
  const session = ctx.sessionEdits;
  if ((!session || session.size === 0) && !text.includes('<<')) return [];
  const isEdit = (path: string): boolean => inline.has(path) || session?.has(path) === true;
  const allEdits = (): string[] => [...(session ?? []), ...inline.keys()];
  const start = ctx.cwdOpaque ? undefined : ctx.cwd ?? ctx.workFolder ?? ctx.project;
  const found = new Map<string, ScriptRun>();
  // every folder the text may be running in: the start, and each folder a literal `cd`/`pushd` before the command moves to
  // a set, bounded: each cd would otherwise double it (distinct names) and the approval path is synchronous
  const cwds = new Set<string>(start ? [start] : []);
  const lastCwd = (): string | undefined => [...cwds].at(-1);
  // full: a folder the shell may still be in could be dropped (a failing cd leaves it where it was), so the run fails closed instead of evicting
  // a text read with an unknown folder (a body found past an overflow, MAIN-RULING c27) starts past the overflow: its relative names are found the same way
  let overflowed = ctx.cwdOpaque === true;
  const addCwd = (dir: string): void => {
    // a folder the text returns to moves to the end: the last folder it moved to is always the newest
    cwds.delete(dir);
    if (cwds.size >= CWD_MAX) { overflowed = true; return; }
    cwds.add(dir);
  };
  const take = (raw: string, lang?: ScriptRun['lang']): void => {
    const spelled = raw.replace(/^~(?=\/|$)/, home);
    // past the overflow the folder the text is in is unknown, and a script's body (relative paths, `rm -rf .`) depends on it: EVERY file this session
    // wrote under that name in ANY folder is read with an unknown folder (MAIN-RULING c27: not knowing the folder is not a wipe, a body that wipes is);
    // a name no session write could match (the old rule's scope) is not read
    if (overflowed) {
      // compared case- and Unicode-insensitively: a macOS volume treats `Wipe.SH` and `wipe.sh`, and a composed and a decomposed accent, as one file,
      // and here a wrong guess only adds a card
      const fold = (name: string): string => name.normalize('NFD').toLowerCase().normalize('NFD');
      const rel = (name: string): string => fold(`/${posix.normalize(name).replace(/^(?:\.\.\/)+/, '')}`);
      const tail = rel(spelled);
      const abs = spelled.startsWith('/') ? new Set([fold(posix.normalize(spelled)), fold(raw)]) : undefined;
      // ASTRA :17834: a heredoc written with no known folder is keyed by its bare name (`clean.sh`, `t/clean.sh`): it may be the file ANY spelling
      // of the run names whose path ends in that name (`bash clean.sh`, `bash ../t/clean.sh`, `bash /w/t/clean.sh`)
      const matches = (path: string): boolean => {
        if (path.startsWith('/')) return abs ? abs.has(fold(path)) : fold(path).endsWith(tail);
        const key = rel(path);
        return abs ? [...abs].some(run => run.endsWith(key)) : key.endsWith(tail) || tail.endsWith(key);
      };
      for (const path of allEdits()) if (matches(path)) found.set(`${path}\0overflow`, { path, lang: lang ?? langOf(path), overflow: true, ...(inline.has(path) ? { body: inline.get(path)!.join('\n'), ...(session?.has(path) ? { disk: true as const } : {}) } : {}) });
      return;
    }
    // the script runs in the folder the text is in when it reaches the command, which a cd or pushd may have changed: every folder the text
    // may be in is tried and EVERY session-written file it names is read (a harmless same-named file elsewhere never masks the one that runs)
    const options: [string, string | undefined][] = [[raw, lastCwd()], ...(spelled.startsWith('/') ? [[posix.normalize(spelled), lastCwd()] as [string, string | undefined]] : [...cwds].map((dir): [string, string | undefined] => [posix.resolve(dir, spelled), dir]))];
    for (const [path, dir] of options) if (isEdit(path)) found.set(`${path}\0${dir ?? ''}`, { path, lang: lang ?? langOf(path), ...(dir ? { cwd: dir } : {}), ...(inline.has(path) ? { body: inline.get(path)!.join('\n'), ...(session?.has(path) ? { disk: true as const } : {}) } : {}) });
  };
  /** A heredoc written to a file, by `cat >` or `tee`, in every folder the text may be in. EVERY body written to a name is kept and read together
   * (Astra 3e6dd0cf3f): an append adds to what is there, and a later overwrite may sit behind a `&&`/`||` that never runs, so no write hides another. */
  const wrote = (raw: string, body: string): void => {
    const spelled = raw.replace(/^~(?=\/|$)/, home);
    const paths = spelled.startsWith('/') ? [posix.normalize(spelled)] : [raw, ...[...cwds].map(dir => posix.resolve(dir, spelled))];
    for (const path of paths) inline.set(path, [...(inline.get(path) ?? []), body]);
  };
  let commands: Command[] = [];
  try { commands = commandWords(parse(cleanText(text), 'sh')); } catch { commands = []; }
  for (const { words: given, writes, heredoc } of commands) {
    const chdirs: (string | undefined)[] = [];
    const words = unlaunched(given, chdirs);
    // a folder env moves into that is not plain text cannot be placed: past it the folder is unknown, as after the candidate overflow
    for (const dir of chdirs) {
      if (dir === undefined) { overflowed = true; continue; }
      for (const from of [...cwds]) addCwd(dir.startsWith('/') ? posix.normalize(dir) : dir.startsWith('~') ? posix.normalize(dir.replace(/^~(?=\/|$)/, home)) : posix.resolve(from, dir));
    }
    const name = words[0]?.split('/').at(-1);
    if (name === undefined) continue;
    if (heredoc !== undefined && (name === 'cat' || name === 'tee')) {
      for (const file of [...writes, ...(name === 'tee' ? words.slice(1).filter((word): word is string => word !== undefined && !word.startsWith('-')) : [])]) wrote(file, heredoc);
      continue;
    }
    if (name === 'cd' || name === 'pushd') {
      const target = words.slice(1).find(word => word === undefined || !word.startsWith('-'));
      if (target !== undefined && target !== '-') for (const dir of [...cwds]) addCwd(target.startsWith('/') ? posix.normalize(target) : target.startsWith('~') ? posix.normalize(target.replace(/^~(?=\/|$)/, home)) : posix.resolve(dir, target));
      continue;
    }
    const lang = SHELLS.has(name) ? 'sh' : PYTHONS.test(name) ? 'py' : NODES.has(name) ? 'js' : undefined;
    if (!lang) { if (words[0]?.includes('/')) take(words[0]); continue; }
    // MAIN-RULING :32736: an interpreter in any folder runs the file after it, and one named by a path outside the system folders (`./bash`) is read too
    if (systemName(words[0]) === undefined && words[0]!.includes('/')) take(words[0]!);
    const args = words.slice(1);
    // the file is the first word past the options, a value-taking option's value skipped (`bash -euo pipefail x.sh`, `python3 -W ignore x.py`)
    let first = 0;
    let code = false;
    for (; first < args.length; first++) {
      const word = args[first];
      if (word === undefined || word === '-' || !(word.startsWith('-') || (lang === 'sh' && word.startsWith('+')))) break;
      if (word === '--') { first++; break; }
      // an option that takes the code itself or runs nothing (`-c`, `-e`, `-p`, `-m`, `-s`, `-n`, `--check`) means no file is run
      if (word === '--check' || (lang === 'sh' ? /^-[a-zA-Z]*[csn]/ : /^-[a-zA-Z]*[cepm]/).test(word.startsWith('--') ? word : word.replace(OWN_LETTERS[lang], ''))) { code = true; break; }
      if (VALUED[lang].test(word)) first++;
    }
    if (!code && args[first] !== undefined && args[first] !== '-') take(args[first]!, lang); // a lone `-` reads the code from stdin
    // fail closed: when the interpreter runs a file, every other plain argument that names a file this session or text wrote is read in full too,
    // and one that cannot be read cards as the file run does: an option this list does not know may have taken the word before the script, even
    // a written one (Astra 5e074b2595, 4feb1cc084); a written data file only adds a card. With the code given (`-c`, `-s`, `--check`, a lone `-`)
    // a script name is data (REDESIGN-WIPE-NARROW §0/§4.4, no-limits-wipe-scripts W3): not read
    if (!code && args[first] !== '-') args.forEach((word, at) => { if (at !== first && word !== undefined && !word.startsWith('-') && !(lang === 'sh' && word.startsWith('+'))) take(word, lang); });
  }
  return [...found.values()];
}
