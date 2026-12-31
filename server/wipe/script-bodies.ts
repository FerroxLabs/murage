// SPDX-License-Identifier: AGPL-3.0-or-later
// OVERREACH #6 (MAIN 2026-11-27): a command that runs a script this session wrote has the script's body read for the wipe check, and for nothing else.
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import type { Node, Script, Word, WipeContext } from './types.ts';
import { parse } from './invocation.ts';
import { cleanText } from './expand.ts';

export const SCRIPT_DEPTH_MAX = 2;
const CWD_MAX = 32;
const NESTED_MAX = 16;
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
  sh: /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file|--emulate)$/,
  py: /^(?:-[a-zA-Z]*[WXQ]|--check-hash-based-pycs)$/,
  js: /^(?:-[a-zA-Z]*[rC]|--loader|--experimental-loader|--conditions|--input-type|--env-file(?:-if-exists)?|--title|--redirect-warnings|--(?:debug|inspect)-port|--inspect-publish-uid|--watch-(?:path|kill-signal)|--test-(?:concurrency|coverage-(?:branches|exclude|functions|include|lines)|global-setup|isolation|name-pattern|random-seed|reporter(?:-destination)?|rerun-failures|shard|skip-pattern|timeout)|--(?:cpu|heap)-prof-(?:dir|interval|name)|--diagnostic-dir|--disable-(?:proto|warning)|--dns-result-order|--icu-data-dir|--localstorage-file|--max-http-header-size|--openssl-config|--report-(?:dir|directory|filename|signal)|--secure-heap(?:-min)?|--snapshot-blob|--stack-trace-limit|--tls-(?:cipher-list|keylog)|--trace-event-(?:categories|file-pattern)|--unhandled-rejections|--v8-pool-size)$/,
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

/** One Windows file has many spellings (`C:\\w\\x.sh`, `c:/w/x.sh`, `/c/w/x.sh`, Git Bash's `/tmp/x.sh`). On Windows all names are placed and
 * compared in the Git Bash spelling, small letters, so the rules below read them as they read a Linux path. */
const gitBashPath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/\/[?.]\/(?=[a-z]:)/i, '').replace(/^\/tmp(?=\/|$)/, () => tmpdir().replace(/\\/g, '/'))
  .replace(/^(?:\/cygdrive\/([a-z])|([a-z]):)(?=\/|$)/i, (_, mount?: string, drive?: string) => `/${mount ?? drive}`).toLowerCase();
const drivePath = (path: string): string => path.replace(/^[\\/]([a-z])(?=[\\/]|$)/i, (_, drive: string) => `${drive.toUpperCase()}:`);
/** Files Windows hands to cmd or PowerShell when they are started by their own name. The name alone never says who reads one: `bash clean.cmd` is read by sh. */
const OTHER_SHELL = /\.(?:cmd|bat|ps1)$/i;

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
export function writtenScriptRuns(text: string, ctx: WipeContext, home: string, onWrite?: (path: string) => void): ScriptRun[] {
  // bundlereview H1 (n4:9690): a script this same text writes with a heredoc (`cat > clean.js <<'EOF' ... EOF`, `tee clean.js <<EOF`) is not a
  // session edit yet, so whatever wraps or chains the run (`;` `&&` `||`, a subshell, a redirect, `&`, a `cd` first) its body is the heredoc
  const inline = new Map<string, string[]>();
  const win = (ctx.platform ?? process.platform) === 'win32';
  const place = (path: string): string => win ? gitBashPath(path) : path;
  // on Windows: each written file under its one spelling, with the name it is read from disk by
  const written = new Map<string, string>();
  if (win) for (const path of ctx.sessionEdits ?? []) if (!written.has(place(path)) || /^[a-z]:/i.test(path)) written.set(place(path), path);
  const session: { size: number; has(path: string): boolean; keys(): Iterable<string> } | undefined = win ? written : ctx.sessionEdits;
  // written by a shell command and by no file tool: read when a command runs it, never when it is only an argument of the script that runs
  const shellOnly = new Set([...ctx.shellScripts ?? []].map(place));
  if (win && shellOnly.size) for (const path of ctx.sessionEdits ?? []) if (!ctx.shellScripts!.has(path)) shellOnly.delete(place(path));
  const onDisk = (path: string): string => win ? drivePath(written.get(path) ?? path) : path;
  const givenHome = home;
  home = place(home);
  if (!onWrite && (!session || session.size === 0) && !text.includes('<<')) return [];
  const isEdit = (path: string): boolean => inline.has(path) || session?.has(path) === true;
  const allEdits = (): string[] => [...(session?.keys() ?? []), ...inline.keys()];
  const folder = ctx.cwdOpaque ? undefined : ctx.cwd ?? ctx.workFolder ?? ctx.project, start = folder && place(folder);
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
  const take = (word: string, lang?: ScriptRun['lang'], argument = false): void => {
    // a cmd or PowerShell file no interpreter here is given to run is found by its recorded spelling only, at the end
    const unrun = (path: string): boolean => !inline.has(path) && ((argument && shellOnly.has(path)) || (win && (argument || !lang) && OTHER_SHELL.test(path)));
    const raw = place(word);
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
      for (const path of allEdits()) if (matches(path) && !unrun(path)) found.set(`${lang ?? langOf(path)}\0${path}\0overflow`, { path: onDisk(path), lang: lang ?? langOf(path), overflow: true, ...(inline.has(path) ? { body: inline.get(path)!.join('\n'), ...(session?.has(path) ? { disk: true as const } : {}) } : {}) });
      return;
    }
    // the script runs in the folder the text is in when it reaches the command, which a cd or pushd may have changed: every folder the text
    // may be in is tried and EVERY session-written file it names is read (a harmless same-named file elsewhere never masks the one that runs)
    const options: [string, string | undefined][] = [[raw, lastCwd()], ...(spelled.startsWith('/') ? [[posix.normalize(spelled), lastCwd()] as [string, string | undefined]] : [...cwds].map((dir): [string, string | undefined] => [posix.resolve(dir, spelled), dir]))];
    for (const [path, dir] of options) if (isEdit(path) && !unrun(path)) found.set(`${lang ?? langOf(path)}\0${path}\0${dir ?? ''}`, { path: onDisk(path), lang: lang ?? langOf(path), ...(dir ? { cwd: win ? drivePath(dir) : dir } : {}), ...(inline.has(path) ? { body: inline.get(path)!.join('\n'), ...(session?.has(path) ? { disk: true as const } : {}) } : {}) });
  };
  const placed = (raw: string): string[] => {
    const spelled = raw.replace(/^~(?=\/|$)/, home);
    return spelled.startsWith('/') ? [posix.normalize(spelled)] : [...cwds].map(dir => posix.resolve(dir, spelled));
  };
  /** A heredoc written to a file, by `cat >` or `tee`, in every folder the text may be in. EVERY body written to a name is kept and read together
   * (Astra 3e6dd0cf3f): an append adds to what is there, and a later overwrite may sit behind a `&&`/`||` that never runs, so no write hides another. */
  const wrote = (word: string, body: string): void => {
    const raw = place(word);
    for (const path of [raw, ...placed(raw)]) inline.set(path, [...(inline.get(path) ?? []), body]);
  };
  const commandsOf = (source: string): Command[] => { try { return commandWords(parse(cleanText(source), 'sh')); } catch { return []; } };
  const commands = commandsOf(text);
  let nested = 0;
  for (const { words: given, writes, heredoc } of commands) {
    const chdirs: (string | undefined)[] = [];
    // on Windows `bash.exe` is the interpreter or launcher `bash`; a program run by its own path is the file it names (`./build.exe`, never `build`)
    const exact = given[0];
    if (win && exact !== undefined) given[0] = place(exact).replace(/\.exe$/, '');
    const words = unlaunched(given, chdirs), program = words === given ? exact : words[0];
    // a folder env moves into that is not plain text cannot be placed: past it the folder is unknown, as after the candidate overflow
    for (const moved of chdirs) {
      if (moved === undefined) { overflowed = true; continue; }
      const dir = place(moved);
      for (const from of [...cwds]) addCwd(dir.startsWith('/') ? posix.normalize(dir) : dir.startsWith('~') ? posix.normalize(dir.replace(/^~(?=\/|$)/, home)) : posix.resolve(from, dir));
    }
    const name = words[0]?.split('/').at(-1)?.replace(win ? /\.exe$/i : /$^/, '');
    if (name === undefined) continue;
    if (onWrite) for (const file of [...writes, ...(name === 'tee' ? words.slice(1).filter((word): word is string => word !== undefined && !word.startsWith('-')) : [])]) for (const path of placed(place(file))) onWrite(win ? drivePath(path) : path);
    if (heredoc !== undefined && (name === 'cat' || name === 'tee')) {
      for (const file of [...writes, ...(name === 'tee' ? words.slice(1).filter((word): word is string => word !== undefined && !word.startsWith('-')) : [])]) wrote(file, heredoc);
      continue;
    }
    if (name === 'cd' || name === 'pushd') {
      const word = words.slice(1).find(word => word === undefined || !word.startsWith('-')), target = word === undefined ? word : place(word);
      if (target !== undefined && target !== '-') for (const dir of [...cwds]) addCwd(target.startsWith('/') ? posix.normalize(target) : target.startsWith('~') ? posix.normalize(target.replace(/^~(?=\/|$)/, home)) : posix.resolve(dir, target));
      continue;
    }
    const lang = SHELLS.has(name) ? 'sh' : PYTHONS.test(name) || (win && name === 'py') ? 'py' : NODES.has(name) ? 'js' : undefined;
    if (!lang) { if (words[0]?.includes('/')) take(program!); continue; }
    // MAIN-RULING :32736: an interpreter in any folder runs the file after it, and one named by a path outside the system folders (`./bash`) is read too
    if (systemName(words[0]) === undefined && words[0]!.includes('/')) take(program!);
    const args = words.slice(1);
    // the file is the first word past the options, a value-taking option's value skipped (`bash -euo pipefail x.sh`, `python3 -W ignore x.py`)
    let first = 0;
    let code = false, each = false;
    for (; first < args.length; first++) {
      const word = args[first];
      if (word === undefined || word === '-' || !(word.startsWith('-') || (lang === 'sh' && word.startsWith('+')))) break;
      if (word === '--') { first++; break; }
      if (lang === 'js') {
        // A package task has no main script. Keep the existing argument check for inline bodies and file-tool edits.
        if (/^--run(?:=|$)/.test(word)) { first = args.length; break; }
        if (word === '--test') each = true;
        const preload = /^(?:-r|--(?:require|import)(?:=(.*))?)$/.exec(word);
        if (preload) {
          const file = preload[1] ?? args[++first];
          if (file) take(file, lang);
          continue;
        }
      }
      // an option that takes the code itself or runs nothing (`-c`, `-e`, `-p`, `-m`, `-s`, `-n`, `--check`) means no file is run
      if (word === '--check' || (lang === 'sh' ? /^-[a-zA-Z]*[csn]/ : /^-[a-zA-Z]*[cepm]/).test(word.startsWith('--') ? word : word.replace(OWN_LETTERS[lang], ''))) {
        // Codex hands every command over as `bash -lc '<text>'`: the text is read as if it stood here
        const inner = lang === 'sh' && /^-[a-zA-Z]*c/.test(word) ? args[first + 1] : undefined;
        if (inner !== undefined && nested++ < NESTED_MAX) commands.push(...commandsOf(inner));
        code = true; break;
      }
      if (VALUED[lang].test(word)) first++;
    }
    if (!code && args[first] !== undefined && args[first] !== '-') take(args[first]!, lang); // a lone `-` reads the code from stdin
    // fail closed: when the interpreter runs a file, every other plain argument that names a file this session or text wrote is read in full too,
    // and one that cannot be read cards as the file run does: an option this list does not know may have taken the word before the script, even
    // a written one (Astra 5e074b2595, 4feb1cc084); a written data file only adds a card. With the code given (`-c`, `-s`, `--check`, a lone `-`)
    // a script name is data (REDESIGN-WIPE-NARROW §0/§4.4, no-limits-wipe-scripts W3): not read
    // A script only a shell command wrote is read when it is the file that runs, not as an argument (`bash lint.sh clean.sh`); `node --test` runs every file it is given.
    if (!code && args[first] !== '-') args.forEach((word, at) => { if (at !== first && word !== undefined && !word.startsWith('-') && !(lang === 'sh' && word.startsWith('+'))) take(word, lang, !each); });
  }
  // the Windows spellings above only add files: every cmd or PowerShell file is also looked up as it was recorded, as on Linux and Mac
  const others = win && !onWrite ? [...ctx.sessionEdits ?? []].filter(path => OTHER_SHELL.test(path)) : [];
  return [...found.values(), ...(others.length ? writtenScriptRuns(text, { ...ctx, platform: 'linux', sessionEdits: new Set(others) }, givenHome) : [])];
}

/** A name a later command could run: a script's extension, or none. A log or a data file is not kept. */
const RUNNABLE = /(?:^|\/)[^./][^./]*$|\.(?:sh|bash|zsh|ksh|command|py|m?js|cjs)$/i;
/** The scripts a command writes itself (`cat > clean.sh`, `echo ... >> x.py`, `tee run`), placed in every folder it may be in. */
export function scriptsWrittenBy(text: string, ctx: WipeContext, home: string): string[] {
  const out = new Set<string>();
  if (/>|\btee\b/.test(text)) writtenScriptRuns(text, ctx, home, path => { if (RUNNABLE.test(path)) out.add(path); });
  return [...out];
}
