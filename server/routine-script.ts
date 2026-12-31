// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { homedir } from "node:os";
import type { ExecEnv } from "../shared/mount-identity.ts";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative as relativePath, resolve, sep } from "node:path";
import { homeDeskRunner, normalizeCommand, parseRoutineScriptKey, privatePythonRunner, routineScriptKey, routineScriptPath, type ExactCommand } from "../shared/exact-command.ts";
import { privatePythonDigest } from "./private-python.ts";
import { protectedScriptHit } from "./always-ask.ts";

export type ScriptReason = "scriptBot" | "scriptRoutine" | "scriptFirst" | "scriptNew" | "scriptChanged" | "scriptFolder" | "scriptLink" | "scriptCommand" | "scriptEngine" | "scriptMissing" | "outsideContent";
export type ScriptReview = { key?: string; onceKey?: string; unlisted?: true; reason: ScriptReason };

/** One stable read of a plain file, or the reason it cannot be reviewed. */
function readSource(path: string, limit: number): Buffer | "scriptMissing" | "scriptChanged" {
  let fd: number | undefined;
  try {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.size > BigInt(limit)) return "scriptMissing";
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== file.ino || opened.dev !== file.dev || opened.size !== file.size) return "scriptMissing";
    const bytes = Buffer.alloc(Number(file.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) return "scriptMissing";
      offset += n;
    }
    const after = lstatSync(path, { bigint: true });
    if (after.ino !== file.ino || after.dev !== file.dev || after.ctimeNs !== file.ctimeNs || realpathSync.native(path) !== path) return "scriptChanged";
    return bytes;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const CODE_FILE = /\.(?:py|pyw|pyc|pyd|so)$/i;
const MAX_MODULES = 256;
const MAX_LISTED = 50_000;
const MAX_MODULE_BYTES = 2 * 1024 * 1024;
/** The parts of Python's library that load no code named by data, by a path or by a setting. An import from anywhere else is unknown. */
const PLAIN_LIBRARY = new Set(`__future__ abc argparse array ast asyncio atexit base64 binascii bisect bz2 calendar cmath codecs collections collections.abc
  colorsys concurrent.futures configparser contextlib contextvars copy csv dataclasses datetime decimal difflib email email.header email.message email.mime.base
  email.mime.multipart email.mime.text email.parser email.policy email.utils enum errno fcntl filecmp fnmatch fractions functools getopt getpass glob graphlib
  gzip hashlib heapq hmac html html.entities html.parser http.client http.cookiejar http.cookies imaplib io ipaddress itertools json json.decoder json.encoder
  keyword locale logging logging.handlers lzma math mimetypes msvcrt numbers operator os os.path pathlib platform pprint queue quopri random re reprlib sched
  secrets select selectors shlex shutil signal smtplib socket sqlite3 ssl stat statistics string struct sys tarfile tempfile textwrap threading time tomllib
  traceback types typing unicodedata urllib urllib.error urllib.parse urllib.request uuid warnings weakref xml.dom.minidom xml.etree.ElementTree zipfile zlib
  zoneinfo`.split(/\s+/));
/** os and sys can start programs and move Python's search path, so only these parts of them are known. */
const PLAIN_PARTS: Record<string, RegExp> = {
  os: /^(?:path|environ|getenv|name|sep|altsep|extsep|pathsep|linesep|curdir|pardir|devnull|getcwd|getpid|getppid|getlogin|getuid|cpu_count|urandom|umask|times|uname|strerror|error|fspath|fsencode|fsdecode|PathLike|DirEntry|stat|lstat|fstat|stat_result|statvfs|utime|access|chmod|listdir|scandir|walk|fwalk|mkdir|makedirs|rmdir|removedirs|remove|unlink|rename|renames|replace|truncate|open|fdopen|close|read|write|lseek|fsync|fdatasync|ftruncate|dup|isatty|get_terminal_size|[A-Z]+_[A-Z]+)$/,
  sys: /^(?:argv|exit|stdin|stdout|stderr|version|version_info|hexversion|platform|byteorder|maxsize|maxunicode|exc_info|getsizeof|getdefaultencoding|getfilesystemencoding|getrecursionlimit|setrecursionlimit|intern|float_info|int_info)$/,
};
/** Words that load code, or reach a name without writing it down, whichever library they come from. */
const LOADS_CODE = /(?<![\p{L}\p{N}_])(?:importlib|runpy|pkgutil|zipimport|zipimporter|execfile|pickle|_pickle|marshal|shelve|subprocess|ctypes|cffi|multiprocessing|builtins|addsitedir|addpackage|exec_module|load_module|load_extension|enable_load_extension|dictConfig|fileConfig|IMAP4_stream|create_subprocess_exec|create_subprocess_shell|subprocess_exec|subprocess_shell|get_type_hints|attrgetter|methodcaller|_os|_sys|__(?!(?:name|main|file|doc|future|all|version|author|init|post_init|new|del|str|repr|format|bool|int|float|len|iter|next|enter|exit|aenter|aexit|aiter|anext|await|call|eq|ne|lt|le|gt|ge|hash|contains|getitem|setitem|delitem|add|radd|sub|mul|truediv|slots|annotations)__)\w+__)(?![\p{L}\p{N}_])|(?<![.\p{L}\p{N}_])(?:exec|eval|vars|globals|locals)(?![\p{L}\p{N}_])|\.\s*(?:posix|nt)(?![\p{L}\p{N}_])/u;
const NAMED = /^([\w.]+)(?: +as +(\w+))?$/;

/** The libraries this text imports, or undefined when it can load code in a way that is not written out plainly.
 *  It reads what is known. Whatever it does not recognize counts as unknown, in comments and quoted text too. */
function pythonImports(source: string): string[] | undefined {
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // A backslash joins two lines, but not at the end of a comment.
  if (/#[^\n]*\\\n/.test(lines)) return;
  const text = lines.replace(/\\\n/g, " ").replace(/[\t\f]/g, " ");
  if (LOADS_CODE.test(text)) return;
  const names: string[] = [];
  let plain = true;
  const list = (written: string, each: (name: string, as?: string) => void) => {
    const open = written.startsWith("(");
    if (open && written.includes("#")) plain = false;
    const parts = (open ? written.slice(1, -1).replace(/\n/g, " ") : written.replace(/#.*/, "")).split(",").map(part => part.trim());
    if (open && !parts.at(-1)) parts.pop();
    for (const part of parts) {
      const found = NAMED.exec(part);
      if (found) each(found[1]!, found[2]); else plain = false;
    }
  };
  const rest = text.replace(/(^|[;:]) *(?:from *(\.[. ]*)?([\w.]*) *import(?!\w) *(\*|\([^)]*\)|[^\n;]*)|import +([^\n;]*))/gm, (_all, before: string, near: string | undefined, from: string, parts: string | undefined, whole: string | undefined) => {
    if (whole !== undefined) list(whole, (name, as) => { names.push(name); if (as && Object.hasOwn(PLAIN_PARTS, name)) plain = false; });
    else {
      if (!near) names.push(from);
      const known = near || !Object.hasOwn(PLAIN_PARTS, from) ? undefined : PLAIN_PARTS[from];
      if (parts === "*") { if (known) plain = false; }
      else list(parts!, name => { if (known ? !known.test(name) : /^(?:os|sys|posix|nt)$/.test(name)) plain = false; });
    }
    return before + ";";
  });
  // An import this reader did not take apart, in the only places Python allows one.
  if (/(?:^|[;:]) *(?:import(?![\p{L}\p{N}_])|from(?![\p{L}\p{N}_])[^\n;]*(?<![\p{L}\p{N}_])import(?![\p{L}\p{N}_]))/mu.test(rest)) return;
  for (const [, name, part] of rest.matchAll(/(?<![\p{L}\p{N}_])(os|sys)(?![\p{L}\p{N}_])(?:\s*\.\s*(\w+))?/gu)) if (!part || !PLAIN_PARTS[name!]!.test(part)) return;
  // getattr is plain only with the name written out.
  for (const [, , name] of rest.matchAll(/(?<![\p{L}\p{N}_])getattr(?![\p{L}\p{N}_])(?:\s*\(\s*[\w.]+\s*,\s*(["'])(\w+)\1\s*[,)])?/gu))
    if (!name || /^(?:os|sys|posix|nt|exec|eval)$/.test(name)) return;
  return plain ? names : undefined;
}

/** Which version of a file this is, for one that is not read here. A write changes the change time, also when size and dates are put back. */
function fileVersion(path: string): string {
  try {
    const file = statSync(path, { bigint: true });
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  } catch (error) { return (error as NodeJS.ErrnoException).code ?? "unknown"; }
}
const attempt = <T>(action: () => T): T | undefined => { try { return action(); } catch { return; } };
const isFolder = (path: string) => attempt(() => statSync(path).isDirectory()) === true;

/** Python searches the script's own folder first, for the script and for every library it loads. So each module and package there
 *  counts, named or not, since a new one can stand in for a library. A plain folder counts once a loaded file mentions its name.
 *  `known` says whether an answer may be saved. The digest never depends on it: it always covers the whole set, since Run once
 *  is bound to it too. A file that can't be read counts by its version. A set too large to list matches nothing, not even itself. */
function localModules(cwd: string, script: string, source: Buffer | undefined): { digest: string; known: boolean; tooMany: boolean } {
  const root = dirname(script);
  const hash = createHash("sha256");
  const waiting = new Map<string, string>();
  const text = [""];
  const seen: Array<[string, string]> = [];
  const imported: string[] = [], own = new Set<string>(), walked = new Map<string, string>();
  let known = true, unread = false, tooMany = false, listed = 0, files = 0, bytes = 0;
  const note = (path: string, version: string) => seen.push([relativePath(cwd, path).split(sep).join("/"), version]);
  const read = (content: Buffer) => {
    const words = content.toString("utf8").normalize("NFKC");
    // Another encoding can hide a name from this reader.
    const coding = /^(?:[^\n]*\n)?[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)/.exec(words)?.[1];
    const names = pythonImports(words);
    if (names) imported.push(...names);
    if (!names) known = false;
    if (coding && !/^(?:utf-?8|ascii|latin-?1)$/i.test(coding)) { known = false; unread = true; }
    text.push(words);
  };
  // `path` is the name Python uses, `real` where the content lies. They differ only below a link.
  const file = (path: string, real = path) => {
    const content = files >= MAX_MODULES ? undefined : attempt(() => readSource(real, MAX_MODULE_BYTES - bytes));
    if (content === undefined || typeof content === "string") { known = false; unread = true; note(path, fileVersion(real)); return; }
    files++;
    bytes += content.length;
    note(path, createHash("sha256").update(content).digest("hex"));
    if (/\.pyw?$/i.test(path)) read(content); else known = false;
  };
  const tree = (dir: string, from = dir) => {
    const real = attempt(() => realpathSync.native(from));
    const entries = real === undefined ? undefined : attempt(() => readdirSync(real, { withFileTypes: true }));
    if (real === undefined || !entries) { known = false; unread = true; note(dir, fileVersion(from)); return; }
    const before = walked.get(real);
    if (before !== undefined) { note(dir, before); return; }
    walked.set(real, "same as " + dir);
    for (const entry of entries) {
      if (tooMany ||= ++listed > MAX_LISTED) return;
      if (entry.name === "__pycache__") continue;
      const path = join(dir, entry.name), inside = join(real, entry.name);
      if (entry.isSymbolicLink()) known = false;
      if (entry.isDirectory() || entry.isSymbolicLink() && isFolder(inside)) tree(path, inside);
      else if (CODE_FILE.test(entry.name)) file(path, entry.isSymbolicLink() ? attempt(() => realpathSync.native(inside)) ?? inside : inside);
    }
  };
  // A folder that can't be listed is not an empty one.
  const list = (dir: string) => attempt(() => readdirSync(dir, { withFileTypes: true })) ?? (known = false, unread = true, note(dir, fileVersion(dir)), []);
  if (source) read(source); else { known = false; unread = true; note(script, fileVersion(script)); }
  for (const entry of list(root)) {
    const path = join(root, entry.name);
    if (path === script || entry.name === "__pycache__") continue;
    const link = entry.isSymbolicLink();
    if (entry.isDirectory() || link && isFolder(path)) {
      // Python takes an installed package before a folder without __init__.py, so only a real package here is known to be the one loaded.
      if (attempt(() => lstatSync(join(path, "__init__.py")).isFile())) own.add(entry.name);
      if (attempt(() => readdirSync(path))?.some(name => /^__init__\./i.test(name)) ?? true) { if (link) known = false; tree(path); }
      else waiting.set(path, entry.name.normalize("NFKC"));
    } else if (CODE_FILE.test(entry.name)) {
      if (link) known = false;
      if (/^[^.]+\.py$/.test(entry.name)) own.add(entry.name.slice(0, -3));
      file(path, link ? attempt(() => realpathSync.native(path)) ?? path : path);
    }
  }
  const mentioned = () => {
    for (let at = 0; at < text.length; at++) {
      const words = new Set(text[at]!.match(/[\p{L}\p{N}_]+/gu));
      // No import can spell a name like my-lib, but a path can.
      for (const [path, name] of waiting) if (words.has(name) || !known && /[^\p{L}\p{N}_]/u.test(name) && text[at]!.includes(name)) {
        waiting.delete(path);
        const link = attempt(() => lstatSync(path).isSymbolicLink()) !== false;
        if (link) known = false;
        if (isFolder(path)) tree(path); else file(path, link ? attempt(() => realpathSync.native(path)) ?? path : path);
      }
    }
  };
  mentioned();
  // What an unread file mentions is unknown, so every folder counts.
  if (unread) for (const path of waiting.keys()) { waiting.delete(path); tree(path); }
  // Code from outside this folder, such as an installed package, can change without this review noticing.
  if (imported.some(name => !PLAIN_LIBRARY.has(name) && !own.has(name.split(".")[0]!))) known = false;
  // A script that can load code in other ways starts in the project folder, so what it names there counts for Run once as well.
  if (!known) {
    if (root !== cwd) for (const entry of list(cwd)) {
      const path = join(cwd, entry.name), name = entry.name.normalize("NFKC");
      if (path === root || root.startsWith(path + sep)) continue;
      if (isFolder(path)) waiting.set(path, name); else if (CODE_FILE.test(name)) waiting.set(path, name.split(".")[0]!);
    }
    mentioned();
  }
  if (tooMany) { known = false; note(root, randomUUID()); }
  for (const row of seen.sort(([a], [b]) => a < b ? -1 : 1)) hash.update(JSON.stringify(row));
  return { digest: hash.digest("hex"), known, tooMany };
}

export function usesOwnerHome(record: ExecEnv | undefined, powershell: boolean): boolean {
  if (!record || record.unread || record.unchecked) return false;
  const owner = homedir();
  if (process.platform !== "win32") return record.env.HOME === owner;
  if (record.env.USERPROFILE !== owner) return false;
  const value = (name: string) => Object.entries(record.env).find(([key]) => key.toUpperCase() === name)?.[1];
  const drive = value("HOMEDRIVE"), path = value("HOMEPATH");
  if ((drive !== undefined || path !== undefined) && (!drive || !path || drive + path !== owner)) return false;
  return record.env.HOME === owner || (record.env.HOME === undefined && (powershell || record.bashHomeMatchesProfile === true));
}

export function routineHomeDesk(command: string): string | undefined {
  return homeDeskRunner(normalizeCommand(command)) ? join(homedir(), "RebelTradingDesk") : undefined;
}

export function reviewRoutineScript(exact: ExactCommand, folder: string, grants: readonly string[]): ScriptReview | undefined {
  const command = normalizeCommand(exact.command);
  const relative = routineScriptPath(command);
  if (!relative) return;
  try {
    const cwd = realpathSync.native(folder);
    const launch = realpathSync.native(exact.cwd);
    const desk = routineHomeDesk(command);
    if ((desk ?? launch) !== cwd || resolve(folder) !== cwd || resolve(exact.cwd) !== launch) return { reason: "scriptFolder" };
    if (desk && process.platform !== "win32" && command.startsWith("py -3 ")) return;
    const dir = statSync(cwd, { bigint: true });
    const folderId = dir.dev + ":" + dir.ino;
    const path = join(cwd, relative);
    const target = attempt(() => realpathSync.native(path));
    let refused: ScriptReason | undefined = target === path ? undefined : !target || target.startsWith(cwd + sep) ? "scriptMissing" : "scriptLink";
    if (!refused && protectedScriptHit([path])) return;
    // The same files elsewhere are another place to work in, so where the script and its folder really lie counts too.
    const hash = createHash("sha256").update(JSON.stringify([target ?? null, attempt(() => realpathSync.native(dirname(path))) ?? null]));
    const runner = command.split(" ")[0]!;
    const local = privatePythonRunner(command);
    if (!local) for (const suffix of ["", ".exe", ".com", ".bat", ".cmd", ".ps1"]) for (const place of new Set([cwd, launch])) {
      const beside = join(place, runner + suffix);
      if (lstatSync(beside, { throwIfNoEntry: false })) { refused ??= "scriptMissing"; hash.update(suffix + fileVersion(beside)); }
    }
    const content = attempt(() => readSource(target ?? path, 131072)) ?? "scriptMissing";
    if (typeof content === "string") refused ??= content;
    const bytes = typeof content === "string" ? undefined : content;
    const modules = localModules(cwd, target ?? path, bytes);
    hash.update(bytes ?? "").update(modules.digest);
    if (local) {
      const runtime = attempt(() => privatePythonDigest(cwd, local));
      if (runtime) hash.update(runtime); else refused ??= "scriptMissing";
    }
    const digest = hash.digest("hex");
    const key = routineScriptKey({ engine: exact.engine, cwd, command, folderId, digest });
    if (!key) return;
    // No answer can be saved here. Run once still names what was reviewed.
    if (refused || !modules.known) return { onceKey: key, ...(modules.tooMany ? { unlisted: true as const } : {}), reason: refused ?? "scriptMissing" };
    const previous = grants.map(parseRoutineScriptKey).filter(s => !!s);
    const sameCommand = previous.filter(s => s.command === command);
    const sameEngine = sameCommand.filter(s => s.engine === exact.engine);
    const sameFolder = sameEngine.filter(s => s.cwd === cwd && s.folderId === folderId);
    return { key, reason: !previous.length ? (grants.length ? "scriptNew" : "scriptFirst") : !sameCommand.length ? "scriptCommand"
      : !sameEngine.length ? "scriptEngine" : !sameFolder.length ? "scriptFolder" : "scriptChanged" };
  } catch { return { reason: "scriptMissing" }; }
}
