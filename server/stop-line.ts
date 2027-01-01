// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The stop line: the three kinds of action Full access still stops before.
//
// Full access is meant to be fast, so it approves almost everything. The owner
// decided it must still stop before three kinds of action, and that the line
// is drawn by WHAT the action touches, not by which command spells it:
//
//   - Deleting outside the folder the bot works in (its turn folder, its own
//     Murage workspace and thread folder, temp). Deleting inside it, including
//     build output and caches, goes ahead. Also: deleting mail, files or
//     records through a connected app, dropping or emptying a database table,
//     irreversible git (force push, remote branch delete, reset --hard), and
//     wiping a disk.
//   - Paying: charges, payouts, refunds, purchases and transfers, through a
//     connected app or a shell call to a payment API.
//   - Messaging a new person or group, or posting anything public. Replies in
//     an existing conversation and messages to someone the bot has already
//     written to go ahead.
//
// This is a classifier, not a sandbox. It reads the engine's STRUCTURED tool
// input (falling back to the card text only for a shell command the engine
// reported no input for), and wherever it cannot tell where an action lands it
// answers "stop": an unknown target, an unparseable shell line that contains a
// delete verb, a message with no readable recipient. The cost of a wrong stop
// is one card; the cost of a wrong pass is the thing the owner asked us to
// catch. It is pure: every fact about the machine (the folders, the home
// folder, the recipients the bot has written to, how links resolve) is passed
// in, so it is table-tested without touching a disk.
import { ownPrefixedAlias } from "../shared/connected-app-aliases.ts";
import { actionGrantSet, resolveCall, stampedToolCall, type GrantCall } from "../shared/app-action-grant.ts";
import { requiredFields } from "./drivers/contracts.ts";
import { parseApplyPatch } from "./drivers/codex-hook.ts";
import { canonicalConnectedAppToolName } from "../shared/connected-app-names.ts";
import { posix } from "node:path";
import { EXACT_COMMAND_MAX_CHARS, normalizeCommand } from "../shared/exact-command.ts";
import { WRAPPER_PREFIXES } from "../shared/arg-vocabulary.ts";

export type StopKind = "delete" | "pay" | "message";

export interface StopHit {
  kind: StopKind;
  /** Policy needs both shell findings even when neither place can scope a grant for the whole command. */
  shellFindings?: readonly StopHit[];
  /** Where the action lands, canonical: a folder path for a delete outside the
   * working folder, `git:<repo>`, `sql:<tool>`, `app:<app>`, a recipient list
   * or `public:<app>` for a message, `<app>:<payee>` for a payment. Absent when
   * it could not be pinned down, and then no "for this task" or "always" grant
   * can be offered: only "Allow once". */
  place?: string;
  /** The card's plain-words line: what the bot is about to do, and why it
   * stopped. Never an em dash; read by the owner. */
  what: string;
  /** Everyone a message goes to, normalized, so an approved send can be
   * remembered and the next message to them is not "new". */
  recipients?: string[];
  /** The stop line could not read the call at all and holds it. The kind is then only how the hold is filed: no delete,
   * payment or message was found, so the card must not word it as one. */
  unread?: true;
}

export interface StopLinePlace {
  /** The folder the turn runs in. Undefined means relative paths cannot be
   * placed, which stops any relative delete. */
  cwd?: string;
  /** Every folder the bot may delete inside: the turn folder, its own
   * workspace and thread folder, temp. Too-broad entries (a disk root, the
   * home folder, Documents and friends) are ignored here, not trusted. */
  roots: readonly string[];
  home: string;
  /** Recipients this bot has already sent to, or that the conversation
   * itself belongs to, normalized with `normalizeRecipient`. */
  knownRecipients: ReadonlySet<string>;
  /** Required: the real path of an absolute path, resolved part by part in
   * order with a missing tail kept as written (server/stop-line-state.ts
   * `stopLineRealpath`, over shared/in-project.ts). `null`, a throw, a
   * missing resolver or an answer that still holds a `..` makes the target a
   * stop: this file never places a path by its text. */
  realpath: (path: string) => string | null;
  /** Optional: the GitHub `owner/repo` a folder's origin remote points at,
   * for a `gh` post that names no `--repo`. */
  repoOf?: (dir: string) => string | undefined;
  /** Optional: a repository's push facts (server/stop-line-state.ts
   * `gitPushFactsOf`). Missing or undefined, only a push that names its
   * destination can be placed. */
  gitPushFactsOf?: (dir: string) => GitPushFacts | undefined;
}

export interface GitPushFacts {
  /** the branch checked out, absent when HEAD is detached or unreadable */
  current?: string;
  /** the branches the remotes' HEADs name (main and master are always default) */
  defaults: readonly string[];
  /** the config can send a push to another name (a remote's push mapping,
   * push.default matching/upstream, or an upstream of another name) */
  mapped: boolean;
  /** aliases (global and repository config) whose command is a push */
  pushAliases?: readonly string[];
  /** each push alias's command, by lower-case name (config keys are lower case); a word list Murage can read into the push */
  aliasValues?: Readonly<Record<string, string>>;
  /** the remotes whose HEAD names a default branch, and the configured remotes whose HEAD is missing (deleted, or never set):
   * a push to a remote not in `headed` goes to a default branch Murage cannot name. Absent: not tracked. */
  headed?: readonly string[];
  headless?: readonly string[];
}

// ── shared vocabulary ─────────────────────────────────────────────────

/** Murage's own MCP servers. Their tools are the product's bookkeeping or
 * already carry their own approval (bot-to-bot contact, the computer), and
 * are never "a connected app" for this line. */
const MURAGE_SERVERS = new Set(["murage-memory", "agents", "muragebox", "computer", "browser", "phone", "dweb"]);

const COMMAND_TOOLS = new Set(["bash", "shell", "execute", "exec_command", "run_command", "computer_exec", "terminal", "run_shell_command", "run_terminal_cmd", "powershell", "pwsh"]);
/** An engine's PowerShell tool: its commands are PowerShell's on any host. */
const POWERSHELL_TOOLS = new Set(["powershell", "pwsh"]);

const PAYMENT_APPS = /^(stripe|paypal|square|squareup|braintree|adyen|wise|transferwise|venmo|cashapp|coinbase|plaid|revolut|mollie|razorpay|gocardless|klarna|paddle|lemonsqueezy|chargebee|recurly|mercury|brex|ramp)$/;
const PUBLIC_APPS = /^(twitter|x|linkedin|facebook|instagram|reddit|mastodon|bluesky|bsky|threads|tiktok|youtube|medium|wordpress|ghost|substack|tumblr|pinterest|producthunt|devto|hashnode)$/;

const PAYMENT_HOSTS = /(^|\.)(api\.stripe\.com|api(-m)?\.(sandbox\.)?paypal\.com|connect\.squareup\.com|api\.squareup\.com|api\.braintreegateway\.com|api\.(sandbox\.)?transferwise\.com|api\.wise\.com|api\.coinbase\.com|adyen\.com|adyenpayments\.com|api\.razorpay\.com|api\.mollie\.com|api\.gocardless\.com|api\.paddle\.com)$/i;
const MESSAGE_URLS = /slack\.com\/api\/chat\.|hooks\.slack\.com|api\.telegram\.org\/.*\/send|discord(app)?\.com\/api\/(webhooks|.*\/messages)|api\.(twitter|x)\.com\/.*tweets|graph\.facebook\.com|api\.linkedin\.com\/.*(posts|ugcposts|shares)|api\.sendgrid\.com\/v3\/mail|api\.mailgun\.net|api\.postmarkapp\.com\/email|api\.resend\.com\/emails|api\.twilio\.com\/.*messages|graph\.microsoft\.com\/.*(sendmail|messages)|gmail\.googleapis\.com\/.*send|\/api\/v1\/statuses|xrpc\/com\.atproto\.repo\.createrecord/i;

const SQL_DESTRUCTIVE = /\bDROP\s+(TABLE|DATABASE|SCHEMA|VIEW|COLLECTION)\b|\bTRUNCATE\s+(TABLE\s+)?[`"\w]|\bDELETE\s+FROM\b|\bFLUSH(ALL|DB)\b|\.dropDatabase\s*\(/i;

/** A delete through code rather than a delete command. */
const CODE_DELETE = /\b(rmtree|rmSync|rmdirSync|unlinkSync|os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|fs\.rm|fs\.unlink|fs\.promises\.(rm|unlink)|FileUtils\.rm(_rf|_r|_f)?|File\.delete|Remove-Item|send2trash|trashItem|removeItem|recycleURLs|rimraf|unlink|rmdir|os\.RemoveAll|remove_dir_all|remove_file|Directory\.Delete|File\.Delete)\b|\.unlink\(|\.(Delete|DeleteFile|DeleteDirectory)\s*\(/;
/** The delete programs `shellHit` judges as commands. */
const DELETE_VERBS = /^(rm|rmdir|unlink|trash|shred|srm)$/;
/** Words that open a branch or a loop body (`then rm "$T"`): the program is the word after them. */
const SHELL_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time"]);
/** A literal path as the first argument of a call, or as the receiver of a method delete (`Path("/tmp/x").unlink()`). */
const CALL_LITERAL = /^\s*\(\s*(['"])((?:~|\/|\.\.?\/)[^'"]*)\1/;
const RECEIVER_LITERAL = /\(\s*(['"])((?:~|\/|\.\.?\/)[^'"]*)\1\s*\)\s*$/;
/** Fix round (Grok Medium, Astra High 3): some delete call in this code names its target by anything but a literal
 * path (`shutil.rmtree(os.environ["TARGET"])`, `p.unlink()`), so a literal placed for another call never stands in. */
function codeDeleteUnplaced(code: string): boolean {
  for (const m of code.matchAll(new RegExp(CODE_DELETE.source, "g"))) {
    const end = m.index + m[0].length;
    if (m[0].endsWith("(")) {
      if (!RECEIVER_LITERAL.test(code.slice(Math.max(0, m.index - 4096), m.index))) return true;
      continue;
    }
    const after = code.slice(end);
    if (!/^\s*\(/.test(after)) continue;
    if (!CALL_LITERAL.test(after)) return true;
  }
  return false;
}
/** AppleScript or JXA deleting something: Finder's `delete`, `move … to
 * trash`, emptying the Trash, System Events' `delete`, JXA `.delete()`. */
const APPLESCRIPT_DELETE = /\bdelete\b|\bmove\b[\s\S]*\bto\s+(the\s+)?trash\b|\bempty\s+(the\s+)?trash\b|\.delete\s*\(|trashItem|removeItem|recycleURLs/i;

/** Folder names that are never "the folder the bot works in", however it was
 * set: they ARE the owner's own files. */
const PERSONAL_TOP = new Set(["Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Library", "Public", "iCloud Drive", "OneDrive", "Dropbox"]);

/** The same on Windows, compared without case, plus its own personal folders. */
const WIN_PERSONAL_TOP = new Set([...PERSONAL_TOP, "AppData", "Videos", "Favorites", "Contacts", "Links", "Saved Games", "Searches", "3D Objects"].map((name) => name.toLowerCase()));

const words = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const READ_VERBS = new Set(["list", "get", "retrieve", "search", "read", "fetch", "find", "describe", "view", "show", "count", "lookup", "check", "preview", "download", "export"]);

/** A tool name may carry an app or connector prefix before its action
 * (`APP__LIST_X`, `murage_connectors__APPS_SEARCH_TOOLS`). When the action read
 * after the last double underscore is a read verb (its first word, or its second
 * when the first only names the app or connector: its own prefix, `apps`,
 * `tools`) the name is not a delete just because a noun after it says `trash` or
 * `purge`. This only lifts the delete verdict: every other check (paying,
 * messaging, posting) still runs, so a prefix hiding another action cannot
 * suppress it. A delete word in the prefix itself is the action. */
const PREFIX_NOUNS = new Set(["app", "apps", "tool", "tools", "connector", "connectors"]);
const LOG_NOUNS = new Set(["log", "logs", "history", "folder", "folders", "status", "policy", "policies", "settings", "count", "summary"]);
const DELETE_WORDS = new Set(["delete", "trash", "destroy", "purge", "erase", "wipe", "empty", "expunge", "remove"]);
function prefixedRead(call: ToolCall): boolean {
  const cut = call.name.lastIndexOf("__");
  if (cut < 0) return false;
  const prefix = [...words(call.name.slice(0, cut)), ...words(call.app)];
  if (prefix.some((v) => DELETE_WORDS.has(v))) return false;
  const a = words(call.name.slice(cut + 2));
  // Allowlist, not a blocklist: after the read verb (and at most one app or connector
  // noun) the rest of the name is exactly one delete word, optionally followed by one
  // log-style noun (`LIST_TRASH`, `GET_PURGE_LOG`, `SEARCH_EMPTY_FOLDERS`). Any other
  // word (`LIST_AND_PURGE`, `LIST_PURGE_ITEMS`, `SEARCH_ITEMS_WIPE`) stays a delete.
  // the skipped word is an app or connector noun, never a verb borrowed from the name prefix
  const skip = !READ_VERBS.has(a[0] ?? "") && !!a[0] && (PREFIX_NOUNS.has(a[0]) || words(call.app).includes(a[0])) ? 1 : 0;
  if (!READ_VERBS.has(a[skip] ?? "")) return false;
  const rest = a.slice(skip + 1);
  return rest.length >= 1 && rest.length <= 2 && DELETE_WORDS.has(rest[0]!) && (rest.length === 1 || LOG_NOUNS.has(rest[1]!));
}

// ── paths ─────────────────────────────────────────────────────────────

// Windows paths are read in one canonical form, so the rest of this file can
// stay POSIX: `C:\Users\ada` is `/C:/Users/ada` and `\\server\share` is
// `/UNC/server/share`. Keys keep this form; the card shows the Windows one.
const WIN_ABS = /^[A-Za-z]:(?:[\\/]|$)/;
const WIN_CANON = /^\/(?:[A-Z]:|UNC)(?:\/|$)/;

export function canonPath(path: string): string {
  if (WIN_ABS.test(path)) return `/${path[0]!.toUpperCase()}:${path.slice(2).replace(/\\/g, "/")}`;
  if (/^\\\\[^\\]/.test(path)) return `/UNC/${path.slice(2).replace(/\\/g, "/")}`;
  return path;
}

/** The machine's own spelling of a canonical path, for a resolver that
 * touches the disk. POSIX paths are returned unchanged. */
export function nativePath(path: string): string {
  if (/^\/[A-Z]:(\/|$)/.test(path)) return `${path.slice(1, 3)}\\${path.slice(4).replace(/\//g, "\\")}`;
  if (/^\/UNC\//.test(path)) return `\\\\${path.slice(5).replace(/\//g, "\\")}`;
  return path;
}

/** The canonical form with repeated separators, `.` parts and a trailing
 * separator dropped. A `..` is kept as written: only the resolver climbs,
 * from where a link really points (Rules 63.2, 75d). */
const clean = (path: string) => {
  const canon = canonPath(path);
  const parts = canon.split("/").filter((part) => part !== "" && part !== ".");
  return canon.startsWith("/") ? `/${parts.join("/")}` : parts.join("/") || ".";
};

/** The resolver's answer in this file's form, or null when the path cannot
 * be placed: the resolver is missing, threw, said null, or answered a path
 * that still climbs (not a real path). Every null is a stop. */
function realIn(place: StopLinePlace, path: string): string | null {
  let out: string | null;
  try {
    out = typeof place.realpath === "function" ? place.realpath(path) : null;
  } catch {
    return null;
  }
  if (typeof out !== "string" || !out) return null;
  const real = clean(out);
  return real.startsWith("/") && !real.split("/").includes("..") ? real : null;
}
/** Windows paths compare without regard to letter case. */
const same = (path: string) => (WIN_CANON.test(path) ? path.toLowerCase() : path);

function isTooBroad(root: string, home: string): boolean {
  const r = clean(root);
  if (r === "/" || same(r) === same(clean(home))) return true;
  if (/^\/(Users|home|Volumes|mnt|media|private|var|System|Applications|opt|usr|etc)$/.test(r)) return true;
  if (/^\/Volumes\/[^/]+$/.test(r)) return true;
  if (/^\/[A-Z]:$/.test(r) || /^\/UNC(\/[^/]+){0,2}$/.test(r)) return true;
  if (/^\/[A-Z]:\/(Users|Windows|Program Files|Program Files \(x86\)|ProgramData)$/i.test(r)) return true;
  const h = same(clean(home));
  const rel = same(r).startsWith(`${h}/`) ? r.slice(h.length + 1) : undefined;
  return rel !== undefined && !rel.includes("/") && (PERSONAL_TOP.has(rel) || (WIN_CANON.test(r) && WIN_PERSONAL_TOP.has(rel.toLowerCase())));
}

function within(root: string, target: string): boolean {
  const r = same(clean(root)), t = same(clean(target));
  return t.startsWith(r === "/" ? "/" : `${r}/`) && t !== r;
}

/** A scratch root above the profile cannot authorize deleting the profile or its contents. */
function insideRoot(root: string, path: string, home: string, glob = false): boolean {
  if (within(root, home) && (same(path) === same(home) || within(home, path) || within(path, home))) return false;
  return within(root, path) || (glob && root === path);
}

function tildeOf(path: string, home: string): string {
  const h = clean(home);
  return same(path) === same(h) ? "~" : same(path).startsWith(`${same(h)}/`) ? `~${path.slice(h.length)}` : path;
}

/** A path as the owner would write it on this machine, for the card. */
function shownPath(path: string, home: string): string {
  const shown = tildeOf(path, home);
  if (!WIN_CANON.test(clean(home)) && !WIN_CANON.test(path)) return shown;
  return shown.startsWith("~") ? shown.replace(/\//g, "\\") : nativePath(shown);
}

interface Target {
  /** absolute, cleaned; undefined = could not be placed */
  path?: string;
  /** the literal text, for the card */
  text: string;
  /** a glob: the path is the literal directory the glob expands inside */
  glob?: boolean;
}

/** Turn one shell word into a place on disk. `$HOME`, `~` and `$PWD` are
 * understood; any other expansion is an unknown place. */
function resolveWord(word: Word, cwd: string | undefined, home: string): Target {
  const text = word.text;
  if (word.dynamic) {
    const m = /^(?:\$HOME|\$\{HOME\}|~)(\/.*)?$/.exec(text) ?? undefined;
    const pwd = /^(?:\$PWD|\$\{PWD\})(\/.*)?$/.exec(text) ?? undefined;
    if (m && !/[$`]/.test(m[1] ?? "")) return globTarget(`${home}${m[1] ?? ""}`, text);
    if (pwd && cwd && !/[$`]/.test(pwd[1] ?? "")) return globTarget(`${cwd}${pwd[1] ?? ""}`, text);
    return { text };
  }
  const windows = WIN_CANON.test(home);
  let raw = text;
  if (raw === "~" || raw.startsWith("~/") || (windows && raw.startsWith("~\\"))) raw = `${home}${raw.slice(1)}`;
  else if (raw.startsWith("~")) return { text }; // ~otheruser
  if (windows) {
    // a drive-relative path (`C:notes.txt`) depends on that drive's own
    // current folder, which is not known here
    if (/^[A-Za-z]:(?![\\/])/.test(raw)) return { text };
    raw = canonPath(raw).replace(/\\/g, "/");
    // `\temp\x` is on the current folder's drive
    if (raw.startsWith("/") && !WIN_CANON.test(raw)) {
      const drive = cwd && /^\/[A-Z]:/.exec(cwd)?.[0];
      if (!drive) return { text };
      raw = `${drive}${raw}`;
    }
  }
  if (!raw.startsWith("/")) {
    if (!cwd) return { text };
    // joined as written: the resolver places `link/..` from where the link points
    raw = `${cwd}/${raw}`;
  }
  return globTarget(raw, text);
}

function globTarget(absolute: string, text: string): Target {
  const parts = clean(absolute).split("/");
  const firstGlob = parts.findIndex((part) => /[*?[]/.test(part));
  if (firstGlob === -1) return { path: clean(absolute), text };
  return { path: clean(parts.slice(0, firstGlob).join("/") || "/"), text, glob: true };
}

// ── shell ─────────────────────────────────────────────────────────────

interface Word {
  text: string;
  /** holds an unquoted-or-double-quoted `$` or a backtick: its value is not
   * knowable from the text */
  dynamic: boolean;
  /** A here-doc body, carried on the command that reads it as its input.
   * Never an operand: `cat > f <<EOF` names f, not the text. */
  heredoc?: true;
}

/** Programs that only read a here-doc as data: the body is the text going
 * into a file or a pipe, and nothing in it runs. Shells are here too,
 * because shellHit judges their body itself, as the line it is. */
const HEREDOC_DATA = /^(cat|tee|head|tail|wc|sort|uniq|grep|egrep|fgrep|rg|jq|yq|pbcopy|base64|sed|awk|cut|tr|column|fold|less|more|diff|printf|echo|git|gh)$/;
const SHELLS = /^(ba|z|da|k|fi)?sh$/;

/** The end (exclusive) of the substitution starting at `start` (`$(` or a
 * backtick) when it holds one plain command: words, quotes and `$NAME` /
 * `${NAME}` only. Undefined for anything else (a separator, a redirect, a
 * nested substitution, a line break, an unclosed quote), which is left to
 * the word-by-word reading. */
function simpleSubstitution(line: string, start: number): number | undefined {
  const tick = line[start] === "`";
  let i = start + (tick ? 1 : 2);
  let quote: "'" | '"' | undefined;
  for (; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") { if (ch === "'") quote = undefined; continue; }
    if (ch === "\\") { if (line[i + 1] === "\n") return undefined; i += 1; continue; }
    if (ch === "\n") return undefined;
    if (ch === "`") return tick && !quote ? i + 1 : undefined;
    if (ch === "$" && line[i + 1] === "(") return undefined;
    if (ch === "$" && line[i + 1] === "{") {
      const close = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(line.slice(i));
      if (!close) return undefined;
      i += close[0].length - 1;
      continue;
    }
    if (quote === '"') { if (ch === '"') quote = undefined; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ")" && !tick) return i + 1;
    if (/[;|&<>(){}]/.test(ch)) return undefined;
  }
  return undefined;
}

/** Split a shell line into simple commands of words. Deliberately small: it
 * understands quotes and the usual separators, and marks anything it cannot
 * know (expansion, substitution) instead of guessing. `complex` is set when
 * the line uses syntax this does not model (subshells, here-docs, braces). */
function splitShell(line: string, windows = false): { commands: Word[][]; complex: boolean; scan: string; words: string } {
  const commands: Word[][] = [];
  // Here-docs waiting for the end of their line, and every body read, with
  // the command that reads it, so `scan` can leave out the bodies that are
  // only data.
  let pendingDocs: Array<{ delim: string; dash: boolean; quoted: boolean; owner: Word[] }> = [];
  const bodies: Array<{ start: number; end: number; owner: Word[] }> = [];
  let current: Word[] = [];
  let word = "";
  let dynamic = false;
  let inWord = false;
  let complex = false;
  let quote: "'" | '"' | undefined;
  let skipNext = false;
  const endWord = () => {
    if (inWord) {
      if (skipNext) skipNext = false;
      else current.push({ text: word, dynamic });
    }
    word = "";
    dynamic = false;
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    skipNext = false;
    if (current.length) commands.push(current);
    current = [];
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if ((!quote || quote === '"') && ((ch === "$" && line[i + 1] === "(") || ch === "`")) {
      // A substitution with nothing but one plain command in it
      // (`$(mktemp ./scratch.XXXXXX)`) is one word, spaces and quotes
      // included, so `tmp=$(mktemp …)` is read as the assignment it is. Any
      // other substitution is split as before, so a command after a `;` in it
      // is still seen as a command.
      const end = simpleSubstitution(line, i);
      if (end !== undefined) {
        word += line.slice(i, end);
        dynamic = true;
        inWord = true;
        i = end - 1;
        continue;
      }
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else {
        if (quote === '"' && (ch === "$" || ch === "`")) dynamic = true;
        // a backslash before a line break inside double quotes joins the lines
        if (quote === '"' && ch === "\\" && line[i + 1] === "\n") { i += 1; continue; }
        // Bash keeps any other backslash there, so a quoted Windows path in Git Bash stays whole (`"D:\work\notes"`)
        if (quote === '"' && ch === "\\" && i + 1 < line.length && (!windows || /[$`"\\]/.test(line[i + 1]!))) { word += line[++i]; continue; }
        word += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    // A backslash at the end of a line: the command goes on on the next line
    // (`touch a && \` then `rm a`). Read as the line break itself, the `rm`
    // after it was never seen as a command.
    if (ch === "\\" && line[i + 1] === "\n") { i += 1; continue; }
    if (ch === "\\" && i + 1 < line.length) { word += line[++i]; inWord = true; continue; }
    if (ch === " " || ch === "\t") { endWord(); continue; }
    if (ch === "\n" && pendingDocs.length) {
      // THE BODY IS THE COMMAND'S INPUT, NOT MORE COMMANDS. Split on its
      // newlines, a ledger note saying "not moved to trash" or "Sean's" was
      // judged line by line as shell and read as a delete nobody could place.
      endCommand();
      let at = i + 1;
      for (const doc of pendingDocs) {
        const start = at;
        let end = line.length;
        let next = line.length;
        while (at <= line.length) {
          const nl = line.indexOf("\n", at);
          const stop = nl === -1 ? line.length : nl;
          const text = line.slice(at, stop);
          if ((doc.dash ? text.replace(/^\t+/, "") : text) === doc.delim) { end = at; next = stop; break; }
          if (nl === -1) { at = line.length + 1; break; }
          at = nl + 1;
        }
        const body = line.slice(start, Math.max(start, end - 1));
        doc.owner.push({ text: body, dynamic: !doc.quoted && /[$`]/.test(body), heredoc: true });
        bodies.push({ start, end: next, owner: doc.owner });
        at = next + 1;
      }
      pendingDocs = [];
      i = at - 2;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") { endCommand(); continue; }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      // `$(`…`)` is a substitution inside a word; a bare paren is a subshell
      if (ch === "(" && word.endsWith("$")) { dynamic = true; word += ch; inWord = true; continue; }
      if (ch === ")" && dynamic && inWord) { word += ch; continue; }
      if (ch === "{" && word.endsWith("$")) { word += ch; inWord = true; continue; }
      if (ch === "}" && inWord && word.includes("${")) { word += ch; continue; }
      if (inWord && (ch === "{" || ch === "}")) { word += ch; continue; }
      complex = true;
      endCommand();
      continue;
    }
    if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      // a here-doc: read its delimiter now, its body at the end of the line
      complex = true;
      endWord();
      let j = i + 2;
      const dash = line[j] === "-";
      if (dash) j += 1;
      while (line[j] === " " || line[j] === "\t") j += 1;
      let delim = "";
      let quoted = false;
      const q = line[j];
      if (q === "'" || q === '"') {
        quoted = true;
        const close = line.indexOf(q, j + 1);
        delim = line.slice(j + 1, close === -1 ? line.length : close);
        j = close === -1 ? line.length : close + 1;
      } else {
        while (j < line.length && !/[\s;&|<>()]/.test(line[j]!)) {
          if (line[j] === "\\" || line[j] === "'" || line[j] === '"') quoted = true;
          else delim += line[j];
          j += 1;
        }
      }
      if (delim) pendingDocs.push({ delim, dash, quoted, owner: current });
      i = j - 1;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (ch === "<" && line[i + 1] === "<") complex = true; // here-string
      // a redirect is not an operand: drop its fd number (`2>`) and the file
      // it names (`> out.log`, `2>/dev/null`, `>&2`)
      if (inWord && /^\d+$/.test(word)) { word = ""; inWord = false; }
      endWord();
      while (line[i + 1] === ">" || line[i + 1] === "<" || line[i + 1] === "&" || line[i + 1] === "|") i += 1;
      while (line[i + 1] === " " || line[i + 1] === "\t") i += 1;
      if (line[i] === "&" && /\d/.test(line[i + 1] ?? "")) { while (/\d/.test(line[i + 1] ?? "")) i += 1; continue; }
      skipNext = true;
      continue;
    }
    if (ch === "$" || ch === "`") dynamic = true;
    word += ch;
    inWord = true;
  }
  if (quote) complex = true;
  endCommand();
  // What the whole-line checks read: the line without the bodies that are
  // only data (or that shellHit judges as a line of their own). A body fed
  // to python, node, osascript or a database client stays: it is code.
  let scan = "";
  let from = 0;
  for (const body of bodies) {
    const name = program(body.owner.filter((word) => !word.heredoc))?.name ?? "";
    if (!HEREDOC_DATA.test(name) && !SHELLS.test(name)) continue;
    scan += line.slice(from, body.start);
    from = body.end;
  }
  scan += line.slice(from);
  // `words` leaves out every body: the plain shell-word check ("rm",
  // "trash") is about shell, and a script fed to python or node is judged by
  // the delete calls it makes (CODE_DELETE over `scan`), not by the words in
  // the text it writes.
  let words = "";
  let at = 0;
  for (const body of bodies) { words += line.slice(at, body.start); at = body.end; }
  words += line.slice(at);
  return { commands, complex, scan, words };
}

/** The wrapper words, one list with the prompt-capable reader (shared/arg-vocabulary.ts). */
const PREFIXES = WRAPPER_PREFIXES;

const PREFIX_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-C", "--chdir", "-u", "--unset", "-S", "--split-string"]),
};

/** Strip wrappers (`sudo`, `env X=1`, `timeout 5`) down to the real program. */
function program(cmd: Word[]): { name: string; args: Word[] } | undefined {
  let i = 0;
  while (i < cmd.length) {
    const w = cmd[i]!.text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i += 1; continue; }
    const base = w.split("/").pop()!;
    if (PREFIXES.has(base)) {
      i += 1;
      // `rtk proxy <cmd>` is `<cmd>` run through the token proxy
      if (base === "rtk" && cmd[i]?.text === "proxy") i += 1;
      // their own options and a timeout's duration
      while (i < cmd.length && (cmd[i]!.text.startsWith("-") || (base === "timeout" && /^\d/.test(cmd[i]!.text)))) {
        // an option that takes its value as the next word (`env -C dir git push`)
        i += PREFIX_VALUE_OPTS[base]?.has(cmd[i]!.text) ? 2 : 1;
      }
      continue;
    }
    break;
  }
  if (i >= cmd.length) return undefined;
  return { name: cmd[i]!.text.split("/").pop()!.replace(/\.exe$/i, ""), args: cmd.slice(i + 1) };
}

function operands(args: Word[]): Word[] {
  const out: Word[] = [];
  let endOfOptions = false;
  for (const a of args) {
    if (a.heredoc) continue;
    if (!endOfOptions && a.text === "--") { endOfOptions = true; continue; }
    if (!endOfOptions && a.text.startsWith("-") && a.text !== "-") continue;
    out.push(a);
  }
  return out;
}

interface Collected {
  deletes: Target[];
  /** a delete verb whose target could not be read at all */
  unknownDelete?: string;
  other?: StopHit;
}

/** Substitute `$NAME` / `${NAME}` from simple assignments seen earlier in
 * the line. A word stays dynamic while anything unknown is left in it
 * (another variable, `$(…)`, a backtick). */
function expand(word: Word, vars: ReadonlyMap<string, string>): Word {
  if (!word.dynamic) return word;
  let unknown = false;
  const text = word.text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced: string | undefined, bare: string | undefined) => {
    const value = vars.get((braced ?? bare)!);
    if (value === undefined) { unknown = true; return whole; }
    return value;
  });
  return { text, dynamic: unknown || /[$`]/.test(text) };
}

/** The one plain command inside a whole-word substitution (`$(…)` or
 * backticks), as the text between its delimiters. */
function substitutionBody(value: string): string | undefined {
  const m = /^\$\(([\s\S]*)\)$/.exec(value) ?? /^`([\s\S]*)`$/.exec(value);
  if (!m || simpleSubstitution(value, 0) !== value.length) return undefined;
  return m[1]!;
}

/** Where `mktemp …` puts its file, as mktemp prints it: relative to the
 * current folder when the template or `-p` folder is relative (the shell
 * then reads that relative to wherever the later command runs). `-p`,
 * `--tmpdir[=DIR]` and `-t` are read as GNU and BSD mktemp read them; a
 * folder spelled `$PWD` is the current folder and `$HOME` the home folder.
 * Undefined for anything else. */
function mktempPath(body: string, vars: ReadonlyMap<string, string>, cwd: string | undefined): string | undefined {
  // a `$` inside single quotes is literal, but expand() below cannot tell
  if (/'[^']*\$/.test(body)) return undefined;
  const { commands, complex } = splitShell(body);
  if (complex || commands.length !== 1) return undefined;
  const prog = program(commands[0]!);
  if (!prog || prog.name !== "mktemp" || commands[0]!.some((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text))) return undefined;
  const known = (word: Word | undefined): string | undefined => {
    if (!word) return undefined;
    const w = expand(word, vars);
    if (!w.dynamic) return w.text;
    const pwd = /^(?:\$PWD|\$\{PWD\})(\/[^$`]*)?$/.exec(w.text);
    return pwd && cwd ? `${cwd}${pwd[1] ?? ""}` : undefined;
  };
  let dir: string | undefined;
  let template: string | undefined;
  let inTemp = false;
  const args = prog.args;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.dynamic && !arg.text.startsWith("-")) {
      if (template !== undefined) return undefined;
      template = known(arg);
      if (template === undefined) return undefined;
      continue;
    }
    const text = arg.text;
    if (text === "-p") { dir = known(args[++i]); if (dir === undefined) return undefined; }
    else if (/^-p./.test(text)) { dir = known({ text: text.slice(2), dynamic: arg.dynamic }); if (dir === undefined) return undefined; }
    else if (text.startsWith("--tmpdir=")) { dir = known({ text: text.slice("--tmpdir=".length), dynamic: arg.dynamic }); if (dir === undefined) return undefined; }
    else if (text === "--tmpdir" || text === "-t") inTemp = true;
    else if (/^-[dqut]+$/.test(text)) { if (text.includes("t")) inTemp = true; }
    else if (/^--(directory|dry-run|quiet|suffix=.*)$/.test(text)) continue;
    else if (text === "--suffix") i += 1;
    else if (text === "--") continue;
    else if (text.startsWith("-")) return undefined;
    else if (template !== undefined) return undefined;
    else template = text;
  }
  if (dir === "") return undefined;
  if (dir === undefined && (inTemp || template === undefined)) {
    // `-t` names a file in the temp folder; a folder in its name is refused
    if (template?.includes("/")) return undefined;
    dir = "/tmp";
  }
  const name = template ?? "tmp.XXXXXXXXXX";
  if (dir === undefined) return name;
  // with a folder, an absolute template is refused
  if (name.startsWith("/")) return undefined;
  return `${dir.replace(/(.)\/+$/, "$1")}/${name}`;
}

/** The value of `name=value` when it is not a plain literal but can still be
 * placed (0.1.60 Linux pass): `$(mktemp …)` is a new file in temp, in the
 * folder `-p`/`--tmpdir` names, or (a bare template) in the current folder;
 * a name built with `$(date …)` is that name with digits where the date is,
 * as long as the format cannot print a slash. Undefined for anything else,
 * which stays unknown. `raw` is the value as written, `value` the same after
 * the variables already known were put in. */
function assignedValue(value: string, raw: string, vars: ReadonlyMap<string, string>, cwd: string | undefined): string | undefined {
  const body = substitutionBody(raw);
  if (body !== undefined && /^\s*mktemp(\s|$)/.test(body)) return mktempPath(body, vars, cwd);
  const dated = value.replace(/\$\(\s*date(?:\s+[^()$`/;|&<>]*)?\)|`\s*date(?:\s+[^`$/;|&<>]*)?`/g, (call) => (/%[Dxc]/.test(call) ? call : "0"));
  if (dated === value || /[$`]/.test(dated)) return undefined;
  return dated;
}

/** Read `name=value` words (after `export`, `local` and the like) into
 * `vars`. False when the command is not only assignments. */
function assignAll(raw: Word[], vars: Map<string, string>, cwd: string | undefined): boolean {
  const cmd = raw.map((word) => expand(word, vars));
  const skip = cmd[0]?.text && /^(export|local|declare|readonly|typeset)$/.test(cmd[0].text) ? 1 : 0;
  const assigning = cmd.slice(skip);
  if (!assigning.length || !assigning.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text))) return false;
  assigning.forEach((word, j) => {
    const eq = word.text.indexOf("=");
    const name = word.text.slice(0, eq);
    const written = raw[skip + j]!.text;
    const value = word.dynamic || raw[skip + j]!.dynamic
      ? assignedValue(word.text.slice(eq + 1), written.slice(written.indexOf("=") + 1), vars, cwd)
      : word.text.slice(eq + 1);
    if (value === undefined) vars.delete(name);
    else vars.set(name, value);
  });
  return true;
}

/** The plain commands inside the substitutions a word holds (`$(…)` and
 * backticks written as one word). */
function substitutionsIn(word: Word): string[] {
  if (!word.dynamic) return [];
  return [...word.text.matchAll(/\$\(([^()`]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");
}

function shellHit(line: string, place: StopLinePlace, depth = 0): StopHit | null {
  const { commands, complex, scan, words } = splitShell(line, WIN_CANON.test(place.home));
  let cwd = place.cwd;
  const found: Collected = { deletes: [] };
  const sql = SQL_DESTRUCTIVE.exec(scan);
  if (sql) return { kind: "delete", place: "sql:shell", what: `Delete database data (${sql[0].trim()}): ${short(line)}` };
  // Simple assignments earlier in the same line (`f="…"; rm "$f"`,
  // `export f=…`) are known values, so a target spelled through one is
  // placed like a literal. Anything else with a `$` stays unknown.
  const vars = new Map<string, string>([["HOME", place.home]]);
  // fix round (Astra High 3): the delete commands this reader judged itself, so a delete verb it never reached (in a
  // branch it could not follow, past a broken quote) is unknown even when another delete was placed
  let judgedDeletes = 0;
  for (const whole of commands) {
    // a shell keyword that opens a branch or a loop body is not the program: `then rm "$T"` runs rm
    let lead = 0;
    while (lead < whole.length && SHELL_KEYWORDS.has(whole[lead]!.text)) lead++;
    const raw = lead ? whole.slice(lead) : whole;
    // a command inside a substitution (`x=$(rm -rf …)`) runs too
    if (depth < 3) {
      for (const word of raw) {
        for (const body of substitutionsIn(word)) {
          const inner = shellHit(body, { ...place, cwd }, depth + 1);
          if (inner) return inner;
        }
      }
    }
    // final round: an assignment in a branch or a loop body (`then D=/; else D=./x; fi`) may or may not run, so the
    // variable it sets is no known value afterwards (1.0.9 never read such a word as an assignment)
    const before = lead ? new Map(vars) : undefined;
    if (assignAll(raw, vars, cwd)) {
      if (before) for (const [name, value] of [...vars]) if (before.get(name) !== value) vars.delete(name);
      continue;
    }
    const cmd = raw.map((word) => expand(word, vars));
    const prog = program(cmd);
    if (!prog) continue;
    const { name, args } = prog;
    const ops = operands(args);
    // a delete written as code (python -c, node -e, swift, osascript): judged
    // by the literal paths it names, and stopped when it names none
    const script = args.map((word) => word.text).join(" ");
    if (name === "osascript" ? APPLESCRIPT_DELETE.test(script) : /^(python\d*(\.\d+)?|node|nodejs|deno|bun|ruby|perl|php|swift|pwsh|powershell|lua)$/.test(name) && CODE_DELETE.test(script)) {
      if (args.some((word) => word.dynamic)) { found.unknownDelete ??= short(line); continue; }
      const posix = [...script.matchAll(/POSIX\s+file\s+"([^"]+)"/gi)].map((m) => m[1]!);
      const literals = posix.length ? posix : [...script.matchAll(/['"]((?:~|\/|\.\.?\/)[^'"]*)['"]/g)].map((m) => m[1]!);
      // fix round (Grok Medium): one delete call with a literal never places another whose target is a value
      if (!literals.length || name !== "osascript" && codeDeleteUnplaced(script)) found.unknownDelete ??= short(line);
      for (const lit of literals) found.deletes.push(resolveWord({ text: lit, dynamic: false }, cwd, place.home));
      continue;
    }
    if (name === "cd") {
      const to = ops[0];
      cwd = !to ? place.home : resolveWord(to, cwd, place.home).path;
      continue;
    }
    // `eval git push ...` runs its words as a line (only a git line: the 1.0.11 corpus keeps `eval 'r''m ...'` as it was)
    if (name === "eval" && depth < 3 && args.some((a) => /\bgit\b/.test(a.text))) {
      const inner = shellHit(args.map((a) => a.text).join(" "), { ...place, cwd }, depth + 1);
      if (inner) return inner;
      continue;
    }
    // a line handed to another shell is judged as that line
    if (SHELLS.test(name)) {
      const c = args.findIndex((a) => a.text === "-c" || a.text === "-lc" || a.text === "-lic" || a.text === "-ic");
      if (c !== -1 && args[c + 1] && depth < 3) {
        const inner = shellHit(args[c + 1]!.text, { ...place, cwd }, depth + 1);
        if (inner) return inner;
        continue;
      }
      // `bash <<'EOF'`: the body is the script
      const body = args.find((a) => a.heredoc);
      if (body && depth < 3) {
        const inner = shellHit(body.text, { ...place, cwd }, depth + 1);
        if (inner) return inner;
        continue;
      }
    }
    if (DELETE_VERBS.test(name)) judgedDeletes++;
    judgedDeletes += args.filter((word) => word.text === "-delete").length;
    const hit = commandHit(name, args, ops, cwd, place, found, line);
    if (hit) return hit;
  }
  if (found.other) return found.other;
  // a delete through code (python -c, node -e): judged by the literal paths
  // it names, and by nothing at all when it names none. 1.0.10 (A2): tracked
  // on its own, so a delete placed elsewhere in the line (`rm ./a; python3 -c
  // '...rmtree(p)'`) never stands in for one this reader could not place
  if (!found.unknownDelete && complex && CODE_DELETE.test(scan)) {
    const literals = [...scan.matchAll(/['"]((?:~|\/|\.\.?\/)[^'"]*)['"]/g)].map((m) => m[1]!);
    if (!literals.length || codeDeleteUnplaced(scan)) found.unknownDelete = short(line);
    for (const lit of literals) found.deletes.push(resolveWord({ text: lit, dynamic: false }, cwd, place.home));
  }
  // fix round (Astra High 3): more delete verbs in the line than delete commands this reader judged: one it could not
  // reach is unknown, whatever else was placed
  if (complex && !found.unknownDelete && (words.match(/\b(rm|rmdir|unlink|trash|shred|srm)\b|(?<![\w-])-delete(?![\w-])/g)?.length ?? 0) > judgedDeletes) {
    found.unknownDelete = short(line);
  }
  return deleteHit(found, place, line);
}

// ── PowerShell and cmd (Windows) ───────────────────────────────────────
//
// A Windows engine runs its commands in PowerShell, where a backslash is a
// path separator and the backtick is the escape. Read as POSIX shell, a
// `C:\Users\…` path loses its separators and `$p` is never resolved, so the
// card could not say where a delete lands. Same rule as the POSIX reader:
// what it cannot know it marks unknown, and an unknown delete still stops.

/** A `$` from a single-quoted string or an escape: literal, never expanded. */
const LITERAL_DOLLAR = "\u0000";

interface PsCommand {
  words: Word[];
  /** fed by the previous command through `|` */
  piped: boolean;
}

function splitPowerShell(line: string): { commands: PsCommand[]; complex: boolean } {
  const commands: PsCommand[] = [];
  let current: Word[] = [];
  let word = "";
  let dynamic = false;
  let inWord = false;
  let complex = false;
  let quote: "'" | '"' | undefined;
  let skipNext = false;
  let piped = false;
  /** inside a .NET call's argument list: `[IO.File]::Delete(…)` */
  let call = 0;
  let opaqueCall = false;
  const endWord = () => {
    if (inWord) {
      if (skipNext) skipNext = false;
      else current.push({ text: word, dynamic: dynamic || opaqueCall });
    }
    word = "";
    dynamic = false;
    inWord = false;
  };
  const endCommand = (pipeNext: boolean) => {
    endWord();
    skipNext = false;
    if (current.length) commands.push({ words: current, piped });
    piped = current.length ? pipeNext : piped && pipeNext;
    current = [];
  };
  /** `$(…)` taken whole: its value is never known here. */
  const subexpression = (at: number): number => {
    let depth = 0;
    for (let j = at; j < line.length; j += 1) {
      if (line[j] === "(") depth += 1;
      else if (line[j] === ")" && --depth === 0) { word += line.slice(at, j + 1); return j; }
    }
    complex = true;
    word += line.slice(at);
    return line.length;
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") { word += "'"; i += 1; }
      else if (ch === "'") quote = undefined;
      else word += ch === "$" ? LITERAL_DOLLAR : ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"' && line[i + 1] === '"') { word += '"'; i += 1; }
      else if (ch === '"') quote = undefined;
      else if (ch === "`" && i + 1 < line.length) { i += 1; word += line[i] === "$" ? LITERAL_DOLLAR : line[i]; }
      else if (ch === "$" && line[i + 1] === "(") { dynamic = true; word += "$"; i = subexpression(i + 1); }
      else { if (ch === "$") dynamic = true; word += ch; }
      continue;
    }
    if (ch === "@" && (line[i + 1] === '"' || line[i + 1] === "'") && (line[i + 2] === "\n" || line[i + 2] === "\r")) { complex = true; }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; continue; }
    if (ch === "`" && i + 1 < line.length) { i += 1; word += line[i] === "$" ? LITERAL_DOLLAR : line[i]; inWord = true; continue; }
    if (ch === "#" && !inWord) { while (i + 1 < line.length && line[i + 1] !== "\n") i += 1; continue; }
    if (ch === " " || ch === "\t" || ch === ",") { endWord(); continue; }
    if (ch === "\n" || ch === "\r" || ch === ";") { endCommand(false); continue; }
    if (ch === "|") { if (line[i + 1] === "|") { i += 1; endCommand(false); } else endCommand(true); continue; }
    if (ch === "&") { if (line[i + 1] === "&") i += 1; endCommand(false); continue; }
    if (ch === "$" && line[i + 1] === "(") { dynamic = true; inWord = true; word += "$"; i = subexpression(i + 1); continue; }
    if (ch === "$" && line[i + 1] === "{") {
      const close = line.indexOf("}", i);
      if (close === -1) { complex = true; word += line.slice(i); break; }
      dynamic = true; inWord = true; word += line.slice(i, close + 1); i = close; continue;
    }
    if (ch === "=" && inWord && PS_TARGET_WORD.test(word)) { endWord(); current.push({ text: "=", dynamic: false }); continue; }
    // `$x+=…`, `$x??=…`: every PowerShell assignment operator splits off as `=` does (1.0.3 G-b3-1)
    const compound = ch === "=" && inWord ? PS_COMPOUND_WORD.exec(word) : null;
    if (compound) { word = compound[1]!; endWord(); current.push({ text: `${compound[2]}=`, dynamic: false }); continue; }
    // `$x.($y) = …`: a member named by a variable or a literal stays in its target word (1.0.4 U21 r3). Any other
    // group ends the statement as before, so a command inside it is still read as one
    const memberShape = ch === "(" && inWord && !call && /^(?:\[[\w.]+\])?\$\S*\.$/.test(word);
    const member = memberShape ? PS_MEMBER_GROUP.exec(line.slice(i)) : null;
    if (member) { dynamic = true; word += member[0]; i += member[0].length - 1; continue; }
    // `$x.(1+1) = git push …`, `$x.(Get-Date) = …`, `$x.(format) = 1`: any
    // other member group is code that runs. It is read as a statement of its
    // own, and the target keeps its place, so the right side of `=` is still
    // read as a command (1.0.5 r4)
    const close = memberShape ? psGroupEnd(line, i) : -1;
    if (close !== -1) {
      const inner = splitPowerShell(line.slice(i + 1, close));
      commands.push(...inner.commands);
      if (inner.complex) complex = true;
      dynamic = true;
      word += "(_)";
      i = close;
      continue;
    }
    if (ch === "(") {
      if (call) { call += 1; opaqueCall = true; endWord(); continue; }
      if (inWord && /::\w+$/.test(word)) { endWord(); call = 1; continue; }
      endCommand(false);
      continue;
    }
    if (ch === ")") {
      if (call) { endWord(); call -= 1; if (!call) opaqueCall = false; continue; }
      endCommand(false);
      continue;
    }
    if (ch === "{" || ch === "}") { endCommand(false); continue; }
    if (ch === "<" || ch === ">") {
      if (inWord && /^[\d*]$/.test(word)) { word = ""; inWord = false; }
      endWord();
      while (line[i + 1] === ">" || line[i + 1] === "&") i += 1;
      if (line[i] === "&" && /\d/.test(line[i + 1] ?? "")) { while (/\d/.test(line[i + 1] ?? "")) i += 1; continue; }
      while (line[i + 1] === " " || line[i + 1] === "\t") i += 1;
      skipNext = true;
      continue;
    }
    if (ch === "$") dynamic = true;
    word += ch;
    inWord = true;
  }
  if (quote || call) complex = true;
  endCommand(false);
  return { commands, complex };
}

const PS_VAR = /\$(?:\{([^}]*)\}|(?:(env|global|script|local|private):)?([A-Za-z_]\w*))/gi;

/** Substitute PowerShell variables: ones assigned earlier in the line, the
 * home folder (`$HOME`, `$env:USERPROFILE`, `$env:HOME`) and `$PWD`. A word
 * stays dynamic while anything unknown is left in it. */
function expandPs(word: Word, vars: ReadonlyMap<string, string>, home: string, cwd: string | undefined): Word {
  const restore = (text: string) => text.split(LITERAL_DOLLAR).join("$");
  if (!word.dynamic) return { text: restore(word.text), dynamic: false };
  let unknown = /\$\(/.test(word.text);
  const text = word.text.replace(PS_VAR, (whole, braced: string | undefined, scope: string | undefined, bare: string | undefined) => {
    let name = bare ?? "";
    let env = scope?.toLowerCase() === "env";
    if (braced !== undefined) {
      const m = /^(?:(env|global|script|local|private):)?(.+)$/i.exec(braced);
      env = m?.[1]?.toLowerCase() === "env";
      name = m?.[2] ?? braced;
    }
    const key = name.toLowerCase();
    let value: string | undefined;
    if (env) value = key === "userprofile" || key === "home" ? home : undefined;
    else if (key === "home") value = home;
    else if (key === "pwd") value = cwd;
    else value = vars.get(key);
    if (value === undefined) { unknown = true; return whole; }
    return value;
  });
  return { text: restore(text), dynamic: unknown };
}

/** PowerShell's assignment operators. */
const PS_ASSIGN = /^([+\-*/%]|\?\?)?=$/;
/** A word a glued `=` (or `+=`, `??=` …) ends: a variable or scope item, braced (`${env:X}`) or not, then members
 * (`.y`, `.$y`, `.${y}`, `.($y)`) or elements (`[0]`), a type cast before it (1.0.4 U21 r2: a dynamic member too). */
const PS_TARGET = String.raw`(?:\[[\w.]+\])?\$(?:\{[^}]+\}|[\w:]+)(?:\.(?:\$(?:\{[^}]+\}|\w+)|[A-Za-z_]\w*|\([^()]*\))|\[[^\]]*\])*`;
const PS_TARGET_WORD = new RegExp(`^${PS_TARGET}$`);
/** The `)` that closes the group opening at `at`, past quoted text, or -1. */
function psGroupEnd(line: string, at: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let j = at; j < line.length; j += 1) {
    const ch = line[j]!;
    if (quote) { if (ch === quote) quote = undefined; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && --depth === 0) return j;
  }
  return -1;
}

/** A member group the stop line keeps in its word: one variable, quoted
 * literal or number (`($y)`, `('k')`, `(1)`, `(0x10)`). A bare word is a
 * command (`(format)`, `(rm)`) and ends the statement as before (1.0.5 r4). */
const PS_MEMBER_GROUP = /^\(\s*(?:\$\{[^}]+\}|\$[\w:]+|'[^']*'|"[^"$`]*"|\d[\w.]*)\s*\)/;
const PS_COMPOUND_WORD = new RegExp(`^(${PS_TARGET})([+\\-*/%]|\\?\\?)$`);
const PS_DELETE = new Set(["remove-item", "rm", "del", "erase", "rd", "rmdir", "ri"]);
const PS_PATH_PARAMS = /^-(path|literalpath|lp|pspath|p)$/i;
/** Parameters that take a value that is not a place. */
const PS_VALUE_PARAMS = /^-(filter|include|exclude|erroraction|ea|errorvariable|ev|warningaction|wa|warningvariable|wv|informationaction|infa|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv|credential|stream|progressaction|proga|depth|attributes|childpath|additionalchildpath)$/i;
const PS_LIST = new Set(["get-childitem", "gci", "ls", "dir", "get-item", "gi"]);
const PS_CD = new Set(["set-location", "sl", "cd", "chdir", "push-location", "pushd"]);
const DOTNET_DELETE = /^\[(system\.)?io\.(file|directory)\]::delete$|^\[(microsoft\.visualbasic\.)?(fileio\.)?filesystem\]::delete(file|directory)$/i;

/** The places a cmdlet names: `-Path`/`-LiteralPath` (also `-Path:x`) and
 * every positional word. An unknown parameter is taken as a switch, so the
 * word after it still counts as a place: a wrong guess stops, never passes. */
function psPaths(args: Word[]): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!a.dynamic && /^-[A-Za-z]/.test(a.text)) {
      const colon = a.text.indexOf(":");
      if (colon !== -1) {
        const name = a.text.slice(0, colon);
        if (PS_PATH_PARAMS.test(name)) out.push({ text: a.text.slice(colon + 1), dynamic: a.dynamic });
        continue;
      }
      if (PS_PATH_PARAMS.test(a.text)) { if (args[i + 1]) out.push(args[i + 1]!); i += 1; continue; }
      if (PS_VALUE_PARAMS.test(a.text)) { i += 1; continue; }
      continue;
    }
    out.push(a);
  }
  return out;
}

/** A positive proof needs one literal command. The broader stop reader also follows scripts and computed targets. */
export function literalPowerShellPaths(line: string, action: "read" | "delete"): string[] | undefined {
  if (!/^[\p{L}\p{M}\p{N}_.: /\\~,'"\t-]+$/u.test(line)) return;
  const { commands, complex } = splitPowerShell(line);
  if (complex || commands.length !== 1) return;
  const [head, ...args] = commands[0]!.words;
  const name = head!.text.toLowerCase();
  if (action === "delete" ? !PS_DELETE.has(name) : !/^(get-content|gc|cat|type)$/.test(name)) return;
  for (const { text } of args) {
    if (!text.startsWith("-") || PS_PATH_PARAMS.test(text)) continue;
    if (action === "delete" ? !/^-(r|recurse|fo|force)$/i.test(text) : !/^-raw$/i.test(text)) return;
  }
  const paths = psPaths(args).map(word => word.text);
  if (!paths.length || paths.some(path => !path || path.startsWith("-") || /:/.test(path.replace(/^[a-z]:[\\/]/i, "")))) return;
  return paths;
}

function psValue(args: Word[], names: RegExp): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!names.test(args[i]!.text)) continue;
    for (let j = i + 1; j < args.length && !/^-[A-Za-z]/.test(args[j]!.text); j += 1) out.push(args[j]!);
  }
  return out;
}

/** `%NAME%` in a cmd line: the home folder and the current folder only. */
function expandCmd(word: Word, home: string, cwd: string | undefined): Word {
  let unknown = word.dynamic;
  const text = word.text.replace(/%([^%\s]+)%/g, (whole, name: string) => {
    const key = name.toLowerCase();
    const value = key === "userprofile" || key === "home" ? home : key === "cd" ? cwd : undefined;
    if (value === undefined) { unknown = true; return whole; }
    return value;
  });
  return { text, dynamic: unknown };
}

/** Split a cmd line: `&`, `&&`, `||`, `|` separate; double quotes group; `^`
 * escapes. */
function splitCmd(line: string): Word[][] {
  const commands: Word[][] = [];
  let current: Word[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  const endWord = () => { if (inWord) current.push({ text: word, dynamic: false }); word = ""; inWord = false; };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) { if (ch === '"') quoted = false; else word += ch; continue; }
    if (ch === '"') { quoted = true; inWord = true; continue; }
    if (ch === "^" && i + 1 < line.length) { word += line[++i]; inWord = true; continue; }
    if (ch === " " || ch === "\t") { endWord(); continue; }
    if (ch === "&" || ch === "|" || ch === "\n" || ch === "\r") {
      endWord();
      if (current.length) commands.push(current);
      current = [];
      if (line[i + 1] === ch) i += 1;
      continue;
    }
    word += ch;
    inWord = true;
  }
  endWord();
  if (current.length) commands.push(current);
  return commands;
}

/** One cmd command (`del /f /q x`, `rd /s /q x`). */
function cmdHit(words: Word[], cwd: string | undefined, place: StopLinePlace, found: Collected, line: string): StopHit | null {
  const cmd = words.map((w) => expandCmd(w, place.home, cwd));
  const name = (cmd[0]?.text ?? "").split(/[\\/]/).pop()!.replace(/\.exe$/i, "").toLowerCase();
  const args = cmd.slice(1);
  if (/^(del|erase|rd|rmdir)$/.test(name)) {
    const targets = args.filter((w) => !/^\/[A-Za-z?]$/.test(w.text));
    if (!targets.length) found.unknownDelete ??= short(line);
    for (const t of targets) {
      if (t.dynamic) found.unknownDelete ??= short(line);
      else found.deletes.push(resolveWord(t, cwd, place.home));
    }
    return null;
  }
  if (!name) return null;
  if (codeDeleteHit(name, args, cwd, place, found, line)) return null;
  return commandHit(name, args, operands(args), cwd, place, found, line);
}

/** PowerShell here-strings (`@'…'@`, `@"…"@`), taken out of the line before
 * it is read, each with where its text goes: into an interpreter (python,
 * node, …) it is code, judged by its real delete calls like a shell
 * here-doc; into Invoke-Expression or another PowerShell it is a line of
 * PowerShell; anywhere else (a file, a variable, the screen) it is data.
 * 0.1.60 Windows pass: text that only said "rm trash", piped to python, was
 * read as a delete nobody could place. */
const PS_HERE = /@(['"])\r?\n([\s\S]*?)\r?\n\1@/g;
const PS_INTERPRETER = /^(python\d*(\.\d+)?|py|node|nodejs|deno|bun|ruby|perl|php|lua)$/;
/** A delete written as code on a Windows line (`python -c "shutil.rmtree('x')"`,
 * `node -e "fs.rmSync(…)"`), from PowerShell or cmd: judged as the Bash
 * reader judges it, by the literal paths the code names (drive and
 * backslash spellings too), and stopped when it names none. 1.0.8: these
 * readers pass inline code to the command reader like Bash does, so the stop
 * line reads the delete in it like Bash does. True when it was such a delete. */
function codeDeleteHit(name: string, args: Word[], cwd: string | undefined, place: StopLinePlace, found: Collected, line: string): boolean {
  if (!(PS_INTERPRETER.test(name) || name === "swift")) return false;
  const script = args.map((word) => word.text).join(" ");
  if (!CODE_DELETE.test(script)) return false;
  if (args.some((word) => word.dynamic)) { found.unknownDelete ??= short(line); return true; }
  // `~` alone is the home folder, as on Bash; a drive-relative name
  // (`C:secret`) depends on that drive's own folder: unplaced, so it stops
  const literals = [...script.matchAll(/['"]((?:~|\.\.?)?[\\/][^'"]*|~|[A-Za-z]:[^'"]*)['"]/g)].map((m) => m[1]!);
  if (!literals.length) found.unknownDelete ??= short(line);
  for (const lit of literals) found.deletes.push(resolveWord({ text: lit, dynamic: false }, cwd, place.home));
  return true;
}
function psHereStrings(line: string): { flat: string; docs: Array<{ body: string; sink: "code" | "ps" | "data" }> } {
  const docs: Array<{ body: string; sink: "code" | "ps" | "data" }> = [];
  const flat = line.replace(PS_HERE, (_whole, _quote: string, body: string, offset: number) => {
    const after = line.slice(offset + _whole.length);
    let target = /^[ \t]*\|[ \t]*&?[ \t]*([^\s|;]+)/.exec(after)?.[1];
    if (target === undefined) {
      // `$code = @'…'@` and later `$code | python`
      const assigned = /\$([A-Za-z_]\w*)\s*=\s*$/.exec(line.slice(0, offset))?.[1];
      if (assigned) target = new RegExp(`\\$${assigned}\\s*\\|\\s*&?\\s*([^\\s|;]+)`, "i").exec(after)?.[1];
    }
    const name = (target ?? "").split(/[\\/]/).pop()!.replace(/\.exe$/i, "").toLowerCase();
    docs.push({ body, sink: PS_INTERPRETER.test(name) ? "code" : /^(iex|invoke-expression|powershell|pwsh)$/.test(name) ? "ps" : "data" });
    return ` __murage_here_${docs.length - 1}__ `;
  });
  return { flat, docs };
}

function psHit(line: string, place: StopLinePlace, depth = 0): StopHit | null {
  const sql = SQL_DESTRUCTIVE.exec(line);
  if (sql) return { kind: "delete", place: "sql:shell", what: `Delete database data (${sql[0].trim()}): ${short(line)}` };
  const { flat, docs } = psHereStrings(line);
  const { commands, complex } = splitPowerShell(flat);
  let cwd = place.cwd;
  const found: Collected = { deletes: [] };
  const vars = new Map<string, string>();
  const expandAll = (ws: Word[]) => ws.map((w) => expandPs(w, vars, place.home, cwd));
  const addDeletes = (targets: Word[]) => {
    if (!targets.length) { found.unknownDelete ??= short(line); return; }
    for (const t of targets) {
      // an unknown value (a variable never set here, `$_`, `$(…)`) is not a
      // place: the card says so instead of showing the variable's name
      if (t.dynamic) found.unknownDelete ??= short(line);
      else found.deletes.push(resolveWord(t, cwd, place.home));
    }
  };
  let previous: { name: string; paths: Word[] } | undefined;
  for (const { words: statement, piped } of commands) {
    let raw = statement;
    const first = raw[0]?.text.replace(/^\[[\w.]+\]/, "") ?? "";
    const variable = /^\$(?:\{(?:(?:global|script|local|private):)?([^}]+)\}|(?:(?:global|script|local|private):)?([A-Za-z_]\w*))$/i.exec(first);
    if (variable) {
      const name = (variable[1] ?? variable[2]!).toLowerCase();
      vars.delete(name);
      // `+= -= *= /= %= ??=` read their right side as `=` does; only `=`
      // binds a known value (the others leave it unknown, deleted above)
      const assigns = PS_ASSIGN.test(raw[1]?.text ?? "");
      if (raw[1]?.text === "=") {
        const value = expandAll(raw.slice(2));
        if (value.length === 1 && !value[0]!.dynamic) vars.set(name, value[0]!.text);
        else if (/^join-path$/i.test(value[0]?.text ?? "")) {
          const parts = psPaths(value.slice(1)).length ? value.slice(1).filter((w) => !/^-[A-Za-z]/.test(w.text)) : [];
          if (parts.length >= 2 && parts.every((w) => !w.dynamic)) vars.set(name, parts.map((w) => w.text).join("\\"));
        }
      }
      previous = undefined;
      // `$x = Remove-Item -Recurse ~` runs the command on its right (1.0.4,
      // G09-1): read the right side as a command too. A literal value read
      // that way names no delete, so it changes nothing.
      if (!assigns || raw.length < 3) continue;
      raw = raw.slice(2);
    } else if (first.startsWith("$") && PS_ASSIGN.test(raw[1]?.text ?? "")) {
      // `$env:X += Remove-Item ~`, `$x.y = git push --force` (1.0.4 U21), and any other `$…` target (`$x.$y =`, r2):
      // the right side runs, as for a variable
      previous = undefined;
      if (raw.length < 3) continue;
      raw = raw.slice(2);
    }
    const cmd = expandAll(raw);
    let at = 0;
    while (at < cmd.length && (cmd[at]!.text === "." || cmd[at]!.text === "&")) at += 1;
    const head = cmd[at];
    if (!head) continue;
    const name = head.text.split(/[\\/]/).pop()!.replace(/\.exe$/i, "").toLowerCase();
    const args = cmd.slice(at + 1);
    if (/^(set-variable|sv|new-variable|nv|clear-variable|clv|remove-variable|rv)$/.test(name)) { vars.clear(); continue; }
    if (PS_DELETE.has(name)) {
      // `rd /s /q src`: cmd's switches, as the always-ask reader reads the slashed form, never paths
      const slashed = /^(rd|rmdir|del|erase)$/.test(name) && args.some((a) => !a.dynamic && /^\/[A-Za-z?]$/.test(a.text));
      const paths = psPaths(slashed ? args.filter((a) => a.dynamic || !/^\/[A-Za-z?]$/.test(a.text)) : args);
      if (!paths.length && piped && previous && PS_LIST.has(previous.name)) {
        // `Get-ChildItem <dir> | Remove-Item`: the items under that folder
        const listed = previous.paths.length ? previous.paths : [{ text: ".", dynamic: false }];
        for (const p of listed) {
          if (p.dynamic) { found.unknownDelete ??= short(line); continue; }
          const t = resolveWord(p, cwd, place.home);
          found.deletes.push(/^(get-item|gi)$/.test(previous.name) ? t : { ...t, glob: true });
        }
      } else addDeletes(paths);
    } else if (DOTNET_DELETE.test(name)) {
      addDeletes(args.slice(0, 1));
    } else if (codeDeleteHit(name, args, cwd, place, found, line)) {
      // judged above, by the paths the code names
    } else if (PS_CD.has(name)) {
      const to = psPaths(args)[0];
      cwd = !to ? cwd : to.dynamic ? undefined : resolveWord(to, cwd, place.home).path;
    } else if (name === "cmd") {
      // `/c <text>` (`/k`, and `/r`, which cmd takes as `/c`, as the reader does), or `/c<text>` glued as cmd also reads it (1.0.3 H3)
      const c = args.findIndex((a) => /^\/[ckr]/i.test(a.text));
      if (c !== -1) {
        const glued = args[c]!.text.slice(2);
        const rest = glued ? [{ ...args[c]!, text: glued }, ...args.slice(c + 1)] : args.slice(c + 1);
        const lines = rest.length === 1 ? splitCmd(rest[0]!.text) : [rest];
        for (const words of lines) {
          const hit = cmdHit(words, cwd, place, found, line);
          if (hit) return hit;
        }
      }
    } else if (/^(powershell|pwsh)$/.test(name)) {
      const c = args.findIndex((a) => /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(a.text));
      if (c !== -1 && args[c + 1] && depth < 3) {
        const inner = psHit(args.slice(c + 1).map((a) => a.text).join(" "), { ...place, cwd }, depth + 1);
        if (inner) return inner;
      }
    } else if (/^(ba|z|da|k|fi)?sh$/.test(name)) {
      const c = args.findIndex((a) => /^-\w*c$/.test(a.text));
      if (c !== -1 && args[c + 1] && depth < 3) {
        const inner = shellHit(args[c + 1]!.text, { ...place, cwd }, depth + 1);
        if (inner) return inner;
      }
    } else if (/^(invoke-restmethod|irm|invoke-webrequest|iwr)$/.test(name)) {
      const method = psValue(args, /^-method$/i)[0]?.text.toUpperCase() ?? "GET";
      const uri = psValue(args, /^-uri$/i)[0]?.text ?? args.find((a) => /^https?:\/\//i.test(a.text))?.text;
      if (uri) found.other ??= httpHit("curl", [{ text: "-X", dynamic: false }, { text: method, dynamic: false }, { text: uri, dynamic: false }]) ?? undefined;
    } else if (name === "send-mailmessage") {
      const recipients = psValue(args, /^-(to|cc|bcc)$/i).map((w) => normalizeRecipient(w.text)).filter((r) => r.includes("@"));
      const hit = messageHit("email", recipients, place, false, `Send an email: ${short(line)}`);
      if (hit) return hit;
    } else if (name === "clear-recyclebin") {
      return { kind: "delete", what: `Empty the Recycle Bin: ${short(line)}` };
    } else if (/^(format-volume|clear-disk|remove-partition|initialize-disk)$/.test(name)) {
      return { kind: "delete", what: `Erase a disk: ${short(line)}` };
    } else {
      const hit = commandHit(name, args, operands(args), cwd, place, found, line);
      if (hit) return hit;
    }
    previous = { name, paths: psPaths(args) };
  }
  if (found.other) return found.other;
  // here-string bodies, by where their text goes (psHereStrings)
  for (const doc of docs) {
    if (doc.sink === "ps" && depth < 3) {
      const inner = psHit(doc.body, { ...place, cwd }, depth + 1);
      if (inner) return inner;
    } else if (doc.sink === "code" && CODE_DELETE.test(doc.body)) {
      const literals = [...doc.body.matchAll(/['"]((?:~|\.\.?)?[\\/][^'"]*|[A-Za-z]:[\\/][^'"]*)['"]/g)].map((m) => m[1]!);
      if (!literals.length) found.unknownDelete ??= short(line);
      for (const lit of literals) found.deletes.push(resolveWord({ text: lit, dynamic: false }, cwd, place.home));
    }
  }
  // a delete this reader did not follow: a method on an object
  // (`(Get-Item x).Delete()`), text run through Invoke-Expression. Read on
  // the line without its here-string bodies, which are judged above.
  // 1.0.10 (A2): a method delete is never placed, so it is unknown even when
  // another delete in the line was placed (`Remove-Item ./scratch;
  // (Get-Item $env:TARGET).Delete()`)
  if (!found.unknownDelete && /\.(Delete|DeleteFile|DeleteDirectory|MoveToRecycleBin)\s*\(/i.test(flat)) found.unknownDelete = short(line);
  if (!found.deletes.length && !found.unknownDelete) {
    const hidden = (complex || /\b(iex|invoke-expression)\b/i.test(flat)) && /\b(remove-item|del|erase|rd|rmdir|ri|rm)\b|::delete/i.test(flat);
    if (hidden) found.unknownDelete = short(line);
  }
  return deleteHit(found, place, line);
}

function short(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `xargs git ...` (git by any path): the arguments come from its input, so unless the git subcommand is written and cannot push, it is a push Murage cannot place */
function xargsGit(args: Word[]): boolean {
  // the dashed programs (`git-push`, `git-send-pack`, `git-http-push`, `git-subtree`) are the push itself, however the path is spelled
  if (args.some((a) => /(^|[\\/])git-(push|send-pack|http-push|subtree)(\.exe)?$/i.test(a.text))) return true;
  const at = args.findIndex((a) => /(^|[\\/])git(\.exe)?$/i.test(a.text));
  if (at === -1) return false;
  let sub: string | undefined;
  for (let k = at + 1; k < args.length; k += 1) {
    if (args[k]!.text === "-C") { k += 1; continue; }
    if (!args[k]!.text.startsWith("-")) { sub = args[k]!.text.toLowerCase(); break; }
  }
  return sub === undefined || sub === "push" || sub === "subtree" || PUSH_SUBS.has(sub) || !GIT_SUBS.has(sub) || args.slice(at + 1).some((a) => a.text.startsWith("-c") || a.text === "--config-env");
}

function commandHit(name: string, args: Word[], ops: Word[], cwd: string | undefined, place: StopLinePlace, found: Collected, line: string): StopHit | null {
  const add = (words: Word[]) => {
    if (!words.length) { found.unknownDelete ??= short(line); return; }
    for (const w of words) found.deletes.push(resolveWord(w, cwd, place.home));
  };
  switch (name) {
    case "rm": case "rmdir": case "unlink": case "trash": case "shred": case "srm": case "del": case "erase": case "rd":
      add(ops);
      return null;
    case "Remove-Item": case "ri":
      add(ops);
      return null;
    case "xargs":
      if (xargsGit(args)) return { kind: "delete", ...(cwd ? { place: `git:${cwd}:default-branch` } : {}), what: `Push through xargs to a branch Murage cannot tell is the bot's own: ${short(line)}` };
      if (ops.some((w) => /^(rm|rmdir|unlink|trash|shred)$/.test(w.text))) found.unknownDelete ??= short(line);
      return null;
    case "find": {
      const deletes = args.some((a) => a.text === "-delete") ||
        args.some((a, i) => /^-(exec|execdir|ok)$/.test(a.text) && /^(rm|rmdir|unlink|trash|shred)$/.test(args[i + 1]?.text.split("/").pop() ?? ""));
      if (!deletes) return null;
      const starts: Word[] = [];
      for (const a of args) { if (a.text.startsWith("-") || a.text === "!" || a.text === "(") break; starts.push(a); }
      add(starts.length ? starts : [{ text: ".", dynamic: false }]);
      return null;
    }
    case "mv": {
      if (ops.length < 2) return null;
      const dest = ops[ops.length - 1]!;
      const destPath = resolveWord(dest, cwd, place.home).path;
      if (dest.text === "/dev/null" || (destPath && /\/\.Trash(\/|$)/.test(destPath))) add(ops.slice(0, -1));
      return null;
    }
    case "rsync":
      if (args.some((a) => a.text.startsWith("--delete")) && ops.length) add([ops[ops.length - 1]!]);
      return null;
    case "git":
      return gitHit(args, cwd, place, found, line);
    case "git-push": case "git-send-pack": case "git-http-push": case "git-subtree":
      // the dashed exec-path form of a command is the same command
      return gitHit([{ text: name.slice(4), dynamic: false }, ...args], cwd, place, found, line);
    case "gh":
      if (args.some((a) => a.text === "delete") || args.some((a, i) => (a.text === "-X" || a.text === "--method") && /^delete$/i.test(args[i + 1]?.text ?? ""))) {
        return { kind: "delete", place: "app:github", what: `Delete something on GitHub: ${short(line)}` };
      }
      return ghPostHit(args, cwd, place, line);
    case "dd":
      if (args.some((a) => /^of=\/dev\//.test(a.text))) return { kind: "delete", what: `Erase a disk: ${short(line)}` };
      return null;
    case "diskutil":
      if (args.some((a) => /^(erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk|reformat)$/i.test(a.text))) return { kind: "delete", what: `Erase a disk: ${short(line)}` };
      return null;
    case "wipefs": case "format": case "fdisk": case "sgdisk":
      return { kind: "delete", what: `Erase a disk: ${short(line)}` };
    case "curl": case "wget": case "http": case "https": case "xh": case "httpie":
      found.other ??= httpHit(name, args) ?? undefined;
      return null;
    case "stripe": {
      const [resource, action] = ops.map((w) => w.text.toLowerCase());
      const payNouns = /^(charges|payouts|refunds|transfers|payment_intents|subscriptions|invoices|topups)$/;
      if ((resource && payNouns.test(resource) && /^(create|confirm|capture|pay|finalize)$/.test(action ?? "")) ||
        (resource === "post" && /\/v1\/(charges|payouts|refunds|transfers|payment_intents|subscriptions|invoices\/[^/]+\/pay)/.test(action ?? ""))) {
        return { kind: "pay", what: `Make a payment through Stripe: ${short(line)}` };
      }
      return null;
    }
    case "sendmail": case "mail": case "mailx": case "mutt": case "msmtp": {
      const recipients = ops.map((w) => normalizeRecipient(w.text)).filter((r) => r.includes("@"));
      return messageHit(`email`, recipients, place, false, `Send an email: ${short(line)}`);
    }
    default:
      if (/^mkfs(\.\w+)?$/.test(name)) return { kind: "delete", what: `Erase a disk: ${short(line)}` };
      return null;
  }
}

/** `gh` posting in someone's view: an issue, pull request, review, comment
 * or release is public on a public repository, and visible to everyone on
 * the repository either way. It stops the first time per repository; once
 * the owner allowed one, that repository is a known place like a known
 * recipient. A plain `git push` is not a post and is not judged here. */
function ghPostHit(args: Word[], cwd: string | undefined, place: StopLinePlace, line: string): StopHit | null {
  const texts = args.map((a) => a.text);
  const [group, action] = operands(args).map((w) => w.text);
  const posting =
    (group === "issue" && /^(comment|create|new)$/.test(action ?? "")) ||
    (group === "pr" && /^(comment|create|new|review)$/.test(action ?? "")) ||
    (group === "release" && /^(create|new)$/.test(action ?? "")) ||
    (group === "discussion" && /^(create|comment)$/.test(action ?? ""));
  let repo: string | undefined;
  const flag = texts.findIndex((t) => t === "-R" || t === "--repo");
  if (flag !== -1) repo = texts[flag + 1];
  const joined = texts.find((t) => t.startsWith("--repo="));
  if (joined) repo = joined.slice("--repo=".length);
  let apiPost = false;
  if (group === "api") {
    const path = operands(args)[1]?.text ?? "";
    const method = (() => { const i = texts.findIndex((t) => t === "-X" || t === "--method"); return i === -1 ? "" : (texts[i + 1] ?? "").toUpperCase(); })();
    const hasFields = texts.some((t) => /^(-f|-F|--field|--raw-field|--input)$/.test(t));
    apiPost = (method === "POST" || (!method && hasFields)) && /(^|\/)(issues|pulls|comments|releases|reviews|discussions)(\/|$)/.test(path);
    const fromPath = /^\/?repos\/([^/]+\/[^/]+)\//.exec(path)?.[1];
    if (fromPath) repo = fromPath;
  }
  if (!posting && !apiPost) return null;
  repo ??= cwd && place.repoOf ? place.repoOf(cwd) : undefined;
  const where = repo ? `github:${repo.replace(/\.git$/, "").toLowerCase()}` : undefined;
  if (where && place.knownRecipients.has(where)) return null;
  return {
    kind: "message",
    ...(where ? { place: `public:${where}`, recipients: [where] } : {}),
    what: `Post on GitHub${repo ? ` in ${repo}` : ", and Murage cannot tell which repository"}, where others can read it: ${short(line, 100)}`,
  };
}

function gitHit(args: Word[], cwd: string | undefined, place: StopLinePlace, found: Collected, line: string): StopHit | null {
  let i = 0;
  let repo = cwd;
  // a `-c`, another git dir or work tree: the folder's own push facts may not be the ones git uses
  let overridden = false;
  const inlineAliases = new Map<string, string>();
  // another git dir or work tree, or a -c that moves the push elsewhere: the folder's remotes and defaults are not the ones git uses
  let redirected = false;
  while (i < args.length && args[i]!.text.startsWith("-")) {
    const flag = args[i]!.text;
    // a second -C is relative to the first
    if (flag === "-C" && args[i + 1]) { repo = resolveWord(args[i + 1]!, repo ?? cwd, place.home).path; i += 2; continue; }
    if (flag === "-c" && args[i + 1]) {
      const alias = /^alias\.([^=]+)=(.*)$/is.exec(args[i + 1]!.text);
      if (alias) inlineAliases.set(alias[1]!.toLowerCase(), alias[2]!);
      // a -c that sends the push to another address leaves the remote's default branch unknown
      if (/^(remote\.[^=]*\.(push)?url|url\.[^=]*\.(push)?insteadof|remote\.pushdefault)=/i.test(args[i + 1]!.text)) redirected = true;
    }
    if (flag === "--git-dir" || flag === "--work-tree" || /^--(git-dir|work-tree)=/.test(flag)) redirected = true;
    if (flag === "-c" || flag === "--git-dir" || flag === "--work-tree") { overridden = true; i += 2; continue; }
    if (/^(-c.|--git-dir=|--work-tree=|--config-env)/.test(flag)) overridden = true;
    i += 1;
  }
  const where = repo ? `git:${repo}` : undefined;
  const repoName = repo ? shownPath(repo, place.home) : "this repository";
  let sub = args[i]?.text;
  let rest = args.slice(i + 1);
  const read = repo ? place.gitPushFactsOf?.(repo) : undefined;
  // a `-c` or another git dir: the folder's mapping and aliases may not be the ones git uses, but the default branches its remotes name stand
  const known = read && overridden ? degraded(read) : read;
  // an alias is resolved as git resolves it, name by name: a push by another name is a push, its own words are read into the line, and an alias
  // Murage cannot follow to a command it knows (a quoted word, a program, a name that is no alias of the config it can read) is a push it cannot place
  const aliasValue = (n: string): string | undefined => {
    const inline = inlineAliases.get(n);
    const configured = read?.aliasValues?.[n];
    return inline === undefined && configured === undefined ? undefined : [inline, configured].filter((v) => v !== undefined).join(" ");
  };
  let aliased = false;
  for (let depth = 0; sub !== undefined && !GIT_SUBS.has(sub) && !PUSH_SUBS.has(sub); depth += 1) {
    const value = aliasValue(sub.toLowerCase());
    if (value === undefined) break;
    aliased = true;
    const shell = /^\s*!/.test(value);
    const words = value.replace(/^\s*!/, "").split(/\s+/).filter(Boolean);
    const at = words.findIndex((w) => w === "push" || PUSH_SUBS.has(w));
    const clean = !words.some((w) => /["'\\$`;&|<>(){}*?]/.test(w));
    if (depth >= 5 || !clean || (shell && at === -1) || at > 0 || words.length === 0 || (at === -1 && words[0]!.startsWith("-"))) return { kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `Run a git alias Murage cannot read into a command it knows (${short(line, 80)})` };
    // a push word anywhere in the alias is where the push begins; otherwise the alias names another command, resolved on the next turn
    const from = at === -1 ? 1 : at + 1;
    const next = at === -1 ? words[0]! : "push";
    rest = [...words.slice(from).map((text): Word => ({ text, dynamic: false })), ...rest];
    sub = next;
  }
  if (sub !== undefined && PUSH_SUBS.has(sub)) sub = "push";
  else if (sub !== undefined && !GIT_SUBS.has(sub) && !SAFE_SUBS.has(sub)) {
    // git matches its own commands exactly: any other name is an alias (from a config file, an include, GIT_CONFIG_*, --config-env or another git dir
    // Murage cannot read), a program or an error, so it may be a push Murage cannot place. No working command a bot runs needs this card.
    return { kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `Run a git command whose meaning is set on the line, which may push (${short(line, 80)})` };
  }
  const has = (re: RegExp) => rest.some((a) => re.test(a.text));
  // these run another command written on the line (a git push among them), which no push reader follows
  const runsCommand = (sub === "submodule" && rest.some((a) => a.text === "foreach")) || (sub === "bisect" && rest.some((a) => a.text === "run")) ||
    (sub === "rebase" && rest.some((a) => /^-[a-z]*x/.test(a.text) || longOpt(a.text, ["exec"]))) ||
    // an option that git runs as a shell string: a pager (grep -O), a program for the other end (--upload-pack, --receive-pack, --exec; -u of clone, fetch, pull, ls-remote)
    (sub === "grep" && rest.some((a) => /^-[^-]*O/.test(a.text) || longOpt(a.text, ["open-files-in-pager"]))) ||
    (["ls-remote", "fetch", "pull", "clone", "archive", "push"].includes(sub ?? "") && rest.some((a) => longOpt(a.text, ["upload-pack", "receive-pack", "exec"]) || (sub !== "push" && sub !== "archive" && /^-[^-]*u/.test(a.text))));
  if (runsCommand) return { kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `Run a command through git that may push (${short(line, 80)})` };
  switch (sub) {
    case "subtree":
      if (rest[0]?.text === "push" || aliasValue("subtree") !== undefined) return { kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `Push a subtree of ${repoName} to a branch Murage cannot tell is the bot's own (${short(line, 80)})` };
      return null;
    case "push":
      if (rest.some((a) => longOpt(a.text, FORCE_OPTS)) || rest.some((a) => /^-[a-z]*f[a-z]*$/.test(a.text)) || has(/^\+/)) {
        return { kind: "delete", place: where, what: `Overwrite the remote history of ${repoName} (${short(line, 80)})` };
      }
      if (has(/^-d$/) || rest.some((a) => longOpt(a.text, ["delete"])) || has(/^:[^/]/)) return { kind: "delete", place: where, what: `Delete a remote branch of ${repoName} (${short(line, 80)})` };
      if (redirected) return { kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `Push of ${repoName} through another git dir or address, whose default branch Murage cannot tell (${short(line, 80)})` };
      // facts that may be stale keep only the default branches read before the line ran, and no current branch or mapping
      return defaultBranchPush(rest, known && !aliased && !factsMayBeStale(line) ? known : known ? degraded(known) : undefined, where, repoName, line);
    case "reset":
      if (has(/^--hard$/)) return { kind: "delete", place: where, what: `Throw away uncommitted work in ${repoName} (${short(line, 80)})` };
      return null;
    case "branch":
      if (has(/^-D$/) || (has(/^(-d|--delete)$/) && has(/^(-r|--remotes|-f|--force)$/)) || rest.some((a) => /^-[a-zA-Z]*D[a-zA-Z]*$/.test(a.text))) {
        return { kind: "delete", place: where, what: `Delete a branch of ${repoName} for good (${short(line, 80)})` };
      }
      return null;
    case "clean": {
      const specs = operands(rest).filter((w) => !/^-/.test(w.text));
      if (!repo) { found.unknownDelete ??= short(line); return null; }
      const targets = specs.length ? specs.map((w) => resolveWord(w, repo, place.home)) : [{ path: repo, text: tildeOf(repo, place.home), glob: true }];
      found.deletes.push(...targets);
      return null;
    }
    case "rm":
      for (const w of operands(rest)) found.deletes.push(resolveWord(w, repo, place.home));
      return null;
    default:
      return null;
  }
}

/** U3 (upstream U-F9): a bot pushes to a branch of its own, never to the
 * default branch. A push stops when it lands on main, master or a branch a
 * remote's HEAD names, pushes every branch, or goes where Murage cannot tell
 * (no refspec or `HEAD` with no readable branch, a refspec the config may map,
 * a pattern or a shell value). Its place is its own (`git:<repo>:default-branch`),
 * so the owner's grant for it never covers a force push and the reverse. */
/** git takes a unique prefix of a long option, so any prefix of a dangerous one counts as it (fail closed) */
const FORCE_OPTS = ["force", "force-with-lease", "force-if-includes", "mirror", "prune"];
function longOpt(text: string, names: readonly string[]): boolean {
  if (!text.startsWith("--") || text.length < 3) return false;
  const name = text.slice(2).split("=")[0]!;
  return name.length > 0 && names.some((full) => full.startsWith(name));
}

/** The branch facts are read before the line runs. They stand only when nothing on the line can change the branch,
 * the folder, the config or the refs first (a checkout, a merge, `pushd`, `env -C`, a write into `.git`) or point git
 * elsewhere (`GIT_DIR` and the rest, however spelled). */
const MOVERS = /(^|[^A-Za-z0-9_-])(checkout|switch|reset|merge|rebase|pull|symbolic-ref|update-ref|worktree|branch|remote|clone|init|config|cherry-pick|restore|revert|am|bisect|pushd|popd|env|eval|source|exec|xargs|alias|ln|mv|cp|rm|unlink|tee|sed|sh|bash|zsh|dash)($|[^A-Za-z0-9_-])/i;
function factsMayBeStale(line: string): boolean {
  return MOVERS.test(line) || /(^|[^A-Za-z0-9])git_[a-z]/i.test(line) || /(^|[\s/"'=])\.git(?![\w.-])/.test(line);
}

/** push commands other than `push` itself: each is a push and is read as one */
const PUSH_SUBS = new Set(["send-pack", "http-push"]);
/** read-only or local commands that are builtins in every supported git and never push; the few that take an option git runs as a shell string (grep -O, ls-remote --upload-pack) are read as pushes when it is given, so an unreadable config does not stop them */
const SAFE_SUBS = new Set(["rev-list", "for-each-ref", "show-ref", "count-objects", "merge-base", "name-rev", "check-ignore", "hash-object", "diff-tree", "diff-index", "fsck", "range-diff", "cherry", "mktree", "commit-tree", "ls-remote", "rev-parse", "var", "check-attr", "verify-commit", "verify-tag", "whatchanged", "show-branch", "diff-files", "unpack-file", "write-tree", "read-tree", "update-index", "sparse-checkout", "maintenance", "prune", "repack", "pack-refs", "column", "credential", "replace", "stripspace", "commit-graph", "multi-pack-index", "fast-import", "fast-export", "interpret-trailers", "mailinfo", "mailsplit", "merge-file", "merge-tree", "rerere", "patch-id", "show-index", "index-pack", "pack-objects", "unpack-objects", "ls-tree", "describe", "get-tar-commit-id", "grep", "cat-file", "check-ref-format", "diagnose", "bugreport", "verify-pack", "symbolic-ref", "prune-packed", "update-server-info", "annotate", "whatchanged", "fmt-merge-msg", "format-patch", "am", "apply", "revert", "checkout-index", "stage", "version"]);
const GIT_SUBS = new Set(["add", "am", "apply", "archive", "bisect", "blame", "branch", "bundle", "cat-file", "checkout", "cherry-pick", "clean", "clone", "commit", "config", "describe", "diff", "fetch", "format-patch", "gc", "grep", "help", "init", "log", "ls-files", "ls-remote", "ls-tree", "merge", "mv", "notes", "pull", "push", "rebase", "reflog", "remote", "reset", "restore", "rev-parse", "revert", "rm", "shortlog", "show", "stash", "status", "submodule", "subtree", "switch", "symbolic-ref", "tag", "update-ref", "version", "whatchanged", "worktree"]);
/** the default branches and remote HEADs read before the line, with no current branch and a mapping assumed */
const degraded = (facts: GitPushFacts): GitPushFacts => ({ defaults: facts.defaults, mapped: true, ...(facts.headed ? { headed: facts.headed } : {}), ...(facts.headless ? { headless: facts.headless } : {}) });

function defaultBranchPush(rest: Word[], facts: GitPushFacts | undefined, where: string | undefined, repoName: string, line: string): StopHit | null {
  const specs: Word[] = [];
  let every = false;
  let dry = false;
  for (let k = 0; k < rest.length; k += 1) {
    const text = rest[k]!.text;
    if (text === "--") { specs.push(...rest.slice(k + 1)); break; }
    if (/^(--repo|--receive-pack|--exec|--push-option|-o)$/.test(text)) { k += 1; continue; }
    // dry run: the last of --dry-run (or a prefix of 2+ letters), -n and --no-dry-run wins
    if (text === "-n" || (text.length >= 4 && longOpt(text, ["dry-run"]))) dry = true;
    else if (text.length >= 7 && /^--no-/.test(text) && "no-dry-run".startsWith(text.slice(2).split("=")[0]!)) dry = false;
    if (longOpt(text, ["all", "branches"])) every = true;
    if (!text.startsWith("-")) specs.push(rest[k]!);
  }
  if (dry) return null;
  const defaults = new Set(["main", "master", ...(facts?.defaults ?? [])].map((name) => name.toLowerCase()));
  const mapped = !facts || facts.mapped;
  // the remote is the first operand; with none, git pushes the current branch
  const targets: (string | undefined)[] = specs.length > 1
    ? specs.slice(1).map((spec) => {
      if (spec.dynamic) return undefined;
      const colon = spec.text.indexOf(":");
      if (colon === -1 && mapped) return undefined;
      const dst = colon === -1 ? spec.text : spec.text.slice(colon + 1);
      return dst === "HEAD" || dst === "@" ? facts?.current : dst;
    })
    : [mapped ? undefined : facts?.current];
  const hit = (what: string): StopHit => ({ kind: "delete", ...(where ? { place: `${where}:default-branch` } : {}), what: `${what} (${short(line, 80)})` });
  if (every) return hit(`Push every branch of ${repoName}, the default branch included`);
  // a remote whose HEAD names no default branch (deleted in an earlier call, never set, or an address): the default branch is unknown
  if (facts?.headed) {
    const remote = specs[0];
    const unknown = remote ? remote.dynamic || !facts.headed.includes(remote.text) : (facts.headless?.length ?? 0) > 0 || facts.headed.length === 0;
    if (unknown) return hit(`Push to a remote of ${repoName} whose default branch Murage cannot tell`);
  }
  for (const target of targets) {
    if (target === undefined || !/^[A-Za-z0-9._/@-]+$/.test(target)) return hit(`Push to a branch of ${repoName} Murage cannot tell is the bot's own`);
    if (target.startsWith("refs/") && !target.startsWith("refs/heads/")) continue;
    const branch = target.replace(/^(refs\/)?heads\//, "");
    if (defaults.has(branch.toLowerCase())) return hit(`Push to the default branch (${branch}) of ${repoName}, which other people use`);
  }
  return null;
}

/** The place of a delete Murage cannot place: the command's own shape (its
 * folder and its normalized text), so the card can still offer "Allow for
 * this task" and "Always allow for this routine" for exactly this command,
 * never only Allow once. */
function unplacedPlace(line: string | undefined, cwd: string | undefined): string | undefined {
  if (line === undefined) return undefined;
  const command = normalizeCommand(line);
  if (!command || command.length > EXACT_COMMAND_MAX_CHARS) return undefined;
  return `${UNPLACED}${JSON.stringify([cwd ?? "", command])}`;
}
const UNPLACED = "unplaced:";
/** An unplaced-delete grant requires the same folder and normalized command
 * bytes, including every date, time, quoted value and line break. */
function sameUnplaced(granted: string, place: string): boolean {
  const read = (value: string): [string, string] | undefined => {
    try {
      const parts: unknown = JSON.parse(value.slice(UNPLACED.length));
      return Array.isArray(parts) && parts.length === 2 && parts.every((part) => typeof part === "string") ? parts as [string, string] : undefined;
    } catch { return undefined; }
  };
  const a = read(granted), b = read(place);
  return Boolean(a && b && a[0] === b[0] && a[1] === b[1]);
}

function deleteHit(found: Collected, place: StopLinePlace, line?: string): StopHit | null {
  const real = (path: string) => realIn(place, path);
  // the home folder by both spellings: a linked home (macOS /var ->
  // /private/var) must not make ~/Documents look like an ordinary folder.
  // A home that cannot be placed leaves no root trusted.
  const realHome = real(clean(place.home));
  const tooBroad = (path: string) => isTooBroad(path, place.home) || (realHome !== null && isTooBroad(path, realHome));
  const roots = realHome === null ? [] : place.roots.filter((root) => root).map(clean).filter((root) => root.startsWith("/") && !root.split("/").includes("..") && !tooBroad(root));
  const inside = (t: Target) => {
    if (!t.path || realHome === null) return false;
    const p = real(t.path);
    if (p === null) return false;
    return roots.some((root) => insideRoot(root, p, realHome, t.glob));
  };
  const outside = found.deletes.filter((t) => !inside(t));
  // a target the reader could not resolve (an unknown variable) is not a
  // path outside the folder: it is a delete nobody can place
  const unplaced = outside.filter((t) => !t.path);
  if ((found.unknownDelete || unplaced.length) && outside.length === unplaced.length) {
    const shape = unplacedPlace(line, place.cwd);
    return {
      kind: "delete",
      ...(shape ? { place: shape } : {}),
      what: `Delete something Murage cannot place, so it may be outside its folder: ${found.unknownDelete ?? unplaced.map((t) => t.text).slice(0, 3).join(", ")}`,
    };
  }
  if (!outside.length) return null;
  const reals = outside.map((t) => (t.path ? real(t.path) : null));
  const glob = WIN_CANON.test(clean(place.home)) ? "\\…" : "/…";
  // the card names where each target really is when it can be placed, and the words as written when it cannot
  const shown = outside.map((t, i) => (t.path ? shownPath(reals[i] ?? t.path, place.home) + (t.glob ? glob : "") : t.text));
  const list = shown.slice(0, 3).join(", ") + (shown.length > 3 ? ` and ${shown.length - 3} more` : "");
  const count = outside.length === 1 ? "1 item" : `${outside.length} items`;
  // the place a "for this task" grant would cover: the folder that holds
  // every target, never the home folder or a disk root
  let scope: string | undefined;
  if (!found.unknownDelete && reals.every((path): path is string => path !== null)) {
    // each target's folder, or the target itself when its folder is the home
    // folder, Documents or a disk root (a grant over all of those is not
    // what one card asked about)
    const parents = outside.map((t, i) => {
      const path = reals[i]!;
      const parent = t.glob ? path : posix.dirname(path);
      return tooBroad(parent) && !t.glob ? path : parent;
    });
    let common = parents[0]!;
    // climbs until it holds p; at the top (`/`, where `${common}/` is `//`
    // and holds nothing) it stops, so two targets on separate top folders
    // (`rd /s /q C:\x` read as POSIX: `/s` and `/q`) cannot spin forever
    for (const p of parents.slice(1)) {
      while (!(p === common || p.startsWith(`${common}/`))) {
        const up = posix.dirname(common);
        if (up === common) break;
        common = up;
      }
    }
    // at least two folders deep, not counting a Windows drive
    const depth = common.split("/").filter(Boolean).length - (WIN_CANON.test(common) ? 1 : 0);
    if (!tooBroad(common) && common !== "/" && depth >= 2) scope = common;
  }
  const unknown = found.unknownDelete ? " (and more Murage cannot place)" : "";
  return { kind: "delete", place: scope, what: `Delete ${count} outside its folder: ${list}${unknown}` };
}

function httpHit(name: string, args: Word[]): StopHit | null {
  const url = args.map((a) => a.text).find((t) => /^https?:\/\//i.test(t) || /^[\w.-]+\.[a-z]{2,}\//i.test(t));
  if (!url) return null;
  let host = "";
  try { host = new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname; } catch { return null; }
  const texts = args.map((a) => a.text);
  const method = (() => {
    const i = texts.findIndex((t) => t === "-X" || t === "--request");
    if (i !== -1) return (texts[i + 1] ?? "").toUpperCase();
    const joined = texts.find((t) => /^-X[A-Z]+$/.test(t));
    if (joined) return joined.slice(2);
    if (/^(http|https|xh|httpie)$/.test(name)) {
      const verb = texts.find((t) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(t));
      if (verb) return verb;
      if (texts.some((t) => /^[\w.-]+(=|:=)/.test(t))) return "POST";
      return "GET";
    }
    if (texts.some((t) => /^(-d|--data(-\w+)?|-F|--form|--json|--post-data|--post-file)$/.test(t) || /^--data(-\w+)?=/.test(t))) return "POST";
    return "GET";
  })();
  if (method === "GET" || method === "HEAD") return null;
  if (PAYMENT_HOSTS.test(host)) {
    const data = texts.join(" ");
    const payee = /\b(customer|destination|recipient|payee)=([\w@.-]+)/.exec(data)?.[2];
    return { kind: "pay", ...(payee ? { place: `${host}:${payee.toLowerCase()}` } : {}), what: `Make a payment request to ${host}${payee ? ` for ${payee}` : ""}` };
  }
  if (MESSAGE_URLS.test(url)) return { kind: "message", what: `Send a message through ${host}, and Murage cannot tell to whom` };
  return null;
}

// ── connected-app tools ───────────────────────────────────────────────

interface ToolCall {
  /** lowercased app: the MCP server, or a connected-app slug's toolkit */
  app: string;
  /** the tool's own name, without the server prefix */
  name: string;
  args: Record<string, unknown>;
}

/** An engine names MCP tools `mcp__server__tool` (Claude, Codex), `server:
 * tool` or `server/tool` (some ACP engines). */
function toolCalls(tool: string, input: unknown): ToolCall[] {
  const args = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  let app = "";
  // The connected-app tools by one name, whichever the engine was shown (shared/connected-app-names.ts).
  let name = canonicalConnectedAppToolName(tool.trim());
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) { app = mcp[1]!.toLowerCase(); name = mcp[2]!; }
  else {
    const ns = /^([\w-]+)[:/.]\s*([\w-]+)$/.exec(name);
    if (ns) { app = ns[1]!.toLowerCase(); name = ns[2]!; }
  }
  // The connected-app service's one tool carries every connected-app call it makes
  if (/^composio_multi_execute_tool$/i.test(name)) {
    // A batch it cannot read is not a batch it can wave through: it stops as a
    // send to nobody it can name, so no mode covers it. A run with no `tools`
    // list at all is one it cannot read either (Astra r3).
    const unreadable: ToolCall = { app: "composio", name: "send_unreadable_batch", args: {} };
    if (!Array.isArray(args.tools)) return [unreadable];
    return (args.tools as unknown[]).flatMap((item): ToolCall[] => {
      if (!item || typeof item !== "object") return [unreadable];
      const call = item as { tool_slug?: unknown; arguments?: unknown };
      if (typeof call.tool_slug !== "string" || !call.tool_slug.trim()) return [unreadable];
      const slug = call.tool_slug.trim();
      const inner = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {};
      return [{ app: slug.split("_")[0]!.toLowerCase(), name: slug.split("_").slice(1).join("_") || slug, args: inner }];
    });
  }
  // a bare name like GMAIL_SEND_EMAIL names its app first
  if (!app && /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(name)) { app = name.split("_")[0]!.toLowerCase(); name = name.split("_").slice(1).join("_"); }
  return [{ app, name, args }];
}

function stringValues(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  // chat ids are often numbers (Telegram)
  if (typeof value === "number" && Number.isFinite(value)) return [String(value)];
  if (depth > 2 || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((v) => stringValues(v, depth + 1));
  const obj = value as Record<string, unknown>;
  for (const key of ["email", "address", "id", "name", "handle", "username"]) if (typeof obj[key] === "string") return [obj[key] as string];
  return [];
}

/** One spelling per recipient: lowercased, `mailto:` and display names
 * removed, so "Boss <boss@x.com>" and "BOSS@x.com" are the same person. */
export function normalizeRecipient(value: string): string {
  let v = value.trim();
  const angle = /<([^>]+)>/.exec(v);
  if (angle) v = angle[1]!;
  return v.replace(/^mailto:/i, "").trim().toLowerCase();
}

const RECIPIENT_KEYS = ["to", "recipient", "recipients", "recipient_email", "recipient_id", "to_email", "to_number", "email", "emails", "cc", "bcc", "extra_recipients", "to_emails", "cc_emails", "bcc_emails",
  "channel", "channel_id", "channel_name", "chat_id", "conversation_id", "user", "user_id", "users", "phone", "phone_number", "number",
  "target", "room", "room_id", "group", "group_id", "receiver", "receiver_id", "peer", "username"];
/** AMEND-13 Rule 80a (Astra a13 r1 item 3): invitation destinations. An
 * operation that is not a read, a removal or a draft sends to every address
 * these name (a calendar event invites its attendees), so each fresh one is
 * its own recipient finding, as a To, Cc or Bcc is. */
const INVITE_KEYS = ["attendees", "attendee_emails", "attendees_emails", "optional_attendees", "required_attendees", "add_attendees",
  "invitees", "invitee_emails", "guests", "guest_emails", "participants", "participant_emails"];
const REPLY_KEYS = ["thread_ts", "thread_id", "threadid", "in_reply_to", "reply_to", "reply_to_message_id", "reply_to_id", "parent_id", "comment_id"];

/** Whether a recipient value holds something `stringValues` does not read:
 * an object with no address key, a value nested deeper than it looks, a
 * boolean. Such a send names someone it cannot see, and stops. */
function unreadRecipient(value: unknown, depth = 0): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value === "string") return false;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value !== "object") return true;
  if (depth > 2) return true;
  if (Array.isArray(value)) return value.some((v) => unreadRecipient(v, depth + 1));
  const obj = value as Record<string, unknown>;
  return !["email", "address", "id", "name", "handle", "username"].some((key) => typeof obj[key] === "string");
}

function recipientsOf(args: Record<string, unknown>, keys: readonly string[] = RECIPIENT_KEYS): string[] {
  const out: string[] = [];
  let unread = false;
  for (const key of Object.keys(args)) {
    if (!keys.includes(key.toLowerCase())) continue;
    if (unreadRecipient(args[key])) unread = true;
    for (const s of stringValues(args[key])) for (const part of s.split(/[,;]/)) if (part.trim()) out.push(normalizeRecipient(part));
  }
  // a recipient this could not read is someone it cannot name: messageHit stops
  return unread ? [UNREAD_RECIPIENT] : [...new Set(out)];
}

/** Stands in for a recipient value the reader could not see through. */
const UNREAD_RECIPIENT = "\u0000unread";

function messageHit(app: string, recipients: string[], place: StopLinePlace, reply: boolean, fallback: string, explicitExtra: string[] = [], hasThread = false): StopHit | null {
  // a recipient value the reader could not see through: nobody it can name
  if (recipients.includes(UNREAD_RECIPIENT) || explicitExtra.includes(UNREAD_RECIPIENT)) {
    return { kind: "message", what: `${fallback}, and Murage cannot tell who it goes to` };
  }
  if (reply) {
    // A reply may only go to people already in its conversation. The one
    // proof this has of that is the people the bot already writes to: every
    // address the call names must be one of them, under any argument key
    // (`recipient_email` as much as `to`), and a reply that names nobody it
    // can read is a send to someone it cannot name (Astra r3). A reply in a
    // thread with no address argument goes only to the thread's own
    // participants, so it is never a new recipient.
    if (!explicitExtra.length) return hasThread ? null : { kind: "message", what: `${fallback}, and Murage cannot tell who it goes to` };
    const added = explicitExtra.filter((r) => !place.knownRecipients.has(r));
    if (!added.length) return null;
    return { kind: "message", place: added.sort().join(","), recipients: explicitExtra, what: `Add someone new to a conversation: ${added.join(", ")}` };
  }
  if (!recipients.length) return { kind: "message", what: `${fallback}, and Murage cannot tell who it goes to` };
  const fresh = recipients.filter((r) => !place.knownRecipients.has(r));
  if (!fresh.length) return null;
  return { kind: "message", place: fresh.sort().join(","), recipients, what: `Message someone it has not written to before: ${fresh.join(", ")}${app && app !== "email" ? ` (${app})` : ""}` };
}

function appHit(call: ToolCall, place: StopLinePlace): StopHit | null {
  if (MURAGE_SERVERS.has(call.app)) return null;
  const w = words(call.name);
  const all = new Set(w);
  const app = call.app || w[0] || "app";
  const label = `${call.app ? `${call.app} ` : ""}${w.join(" ")}`.trim();
  const readOnly = READ_VERBS.has(w[0] ?? "") && !all.has("delete");
  const readsAfterPrefix = !readOnly && prefixedRead(call) && !all.has("delete");

  // SQL through a tool: the statement is the action
  for (const key of ["query", "sql", "statement", "statements"]) {
    const text = stringValues(call.args[key]).join("\n");
    const sql = SQL_DESTRUCTIVE.exec(text);
    if (sql) {
      const db = typeof call.args.project_id === "string" ? `:${call.args.project_id}` : typeof call.args.database === "string" ? `:${call.args.database}` : "";
      return { kind: "delete", place: `sql:${app}${db}`, what: `Delete database data (${sql[0].trim()}) through ${app}` };
    }
  }
  if (readOnly) return null;

  // paying
  const payApp = PAYMENT_APPS.test(app);
  const clearPay = ["charge", "payout", "refund", "purchase", "buy", "pay", "checkout"].some((v) => all.has(v)) && !all.has("charger");
  const providerPay = payApp && ["create", "confirm", "capture", "send", "finalize", "execute"].some((v) => all.has(v)) &&
    ["payment", "intent", "transfer", "transfers", "payout", "payouts", "subscription", "invoice", "order", "money", "charge", "charges", "refund", "refunds"].some((n) => all.has(n));
  const moneyTransfer = all.has("transfer") && (payApp || all.has("money") || all.has("funds"));
  if (clearPay || providerPay || moneyTransfer || all.has("money") && all.has("send")) {
    const payee = ["customer", "customer_id", "destination", "recipient", "recipient_id", "payee", "beneficiary", "receiver", "to", "email", "account", "charge", "payment_intent"]
      .map((key) => call.args[key])
      .find((v): v is string => typeof v === "string" && v.trim().length > 0);
    return { kind: "pay", ...(payee ? { place: `${app}:${payee.trim().toLowerCase()}` } : {}), what: `Make a payment (${label})${payee ? ` for ${payee}` : ""}` };
  }

  // deleting in a connected app (a file tool with a path is judged by path)
  const deleteVerb = ["delete", "trash", "destroy", "purge", "erase", "wipe", "empty", "expunge"].some((v) => all.has(v)) ||
    (all.has("remove") && ["file", "files", "message", "messages", "email", "emails", "mail", "record", "records", "row", "rows", "document", "doc", "item", "items",
      "event", "events", "contact", "contacts", "page", "post", "comment", "attachment", "folder", "repo", "repository", "branch", "database", "table", "bucket", "object", "user", "member"].some((n) => all.has(n)));
  if (deleteVerb && !readsAfterPrefix) {
    if (!call.app) return null; // a bare engine tool: handled as a path delete
    return { kind: "delete", place: `app:${app}`, what: `Delete in a connected app (${label})` };
  }

  // messaging
  const isDraft = all.has("draft") && !all.has("send");
  if (isDraft) return null;
  // Rule 80a: an operation that invites people sends to each of them, whatever
  // its verb (creating or changing a calendar event); a removal tells only
  // those already on it. Every addressing leaf is read, and one it cannot see
  // through is unread, never an empty set.
  const invites = !all.has("remove") && Object.keys(call.args).some((key) => INVITE_KEYS.includes(key.toLowerCase()) && call.args[key] !== undefined && call.args[key] !== null && call.args[key] !== "" && !(Array.isArray(call.args[key]) && (call.args[key] as unknown[]).length === 0));
  if (invites) {
    const invited = recipientsOf(call.args, [...RECIPIENT_KEYS, ...INVITE_KEYS]);
    return messageHit(app, invited, place, false, `Send invitations (${label})`);
  }
  const publicApp = PUBLIC_APPS.test(app) || all.has("tweet") || all.has("retweet");
  const postVerb = ["post", "tweet", "retweet", "publish", "share", "submit", "comment", "reply", "create", "send", "upload"].some((v) => all.has(v));
  if (publicApp && postVerb) {
    return { kind: "message", place: `public:${app}`, what: `Post publicly on ${app} (${label})` };
  }
  if (["broadcast", "campaign", "newsletter"].some((n) => all.has(n)) && ["send", "schedule", "publish"].some((v) => all.has(v))) {
    return { kind: "message", place: `public:${app}`, what: `Send a mass email or broadcast (${label})` };
  }
  const sendVerb = ["send", "reply", "forward", "dm", "notify", "invite"].some((v) => all.has(v)) ||
    (all.has("post") && (all.has("message") || all.has("chat"))) || (all.has("create") && ["message", "reply"].some((n) => all.has(n)));
  if (!sendVerb) return null;
  const argKeys = Object.keys(call.args).map((k) => k.toLowerCase());
  const hasThread = argKeys.some((k) => REPLY_KEYS.includes(k) && call.args[k] !== undefined && call.args[k] !== null && call.args[k] !== "");
  const reply = all.has("reply") || hasThread;
  // a reply is judged on every address it names, never on a chosen few keys
  const recipients = recipientsOf(call.args);
  return messageHit(app, recipients, place, reply, `Send a message (${label})`, reply ? recipients : [], reply && hasThread);
}

// ── entry point ───────────────────────────────────────────────────────

/** Does every delete in this shell line land strictly inside the bot's own
 * roots? For Auto's destructive guard (server/auto-approve.ts), which stops
 * `rm -f` wherever it points: a delete of the bot's own scratch file in /tmp
 * is not the catastrophe that guard was written for.
 *
 * True only when the reader saw at least one `rm` as a command, saw every
 * `rm` in the text as a command (not inside a string, or handed to ssh or
 * another shell), and placed each target strictly inside one of `roots` (a
 * root itself, or a glob over one, is not inside it). False whenever anything
 * is unsure. PowerShell needs its own positive proof from the engine's dialect. */
export function deletesPlacedInside(command: string, given: StopLinePlace, powershell = false): boolean {
  const place = canonPlace(given);
  // ISSUE-PERMS-1010 G3: a command that names the patch helper deletes what its patch says, which this reader never places
  if ((!powershell && WIN_CANON.test(place.home)) || APPLY_PATCH_WORD.test(command)) return false;
  const real = (path: string) => realIn(place, path);
  const realHome = real(clean(place.home));
  if (realHome === null) return false;
  const tooBroad = (path: string) => isTooBroad(path, place.home) || isTooBroad(path, realHome);
  const roots = place.roots.filter((root) => root).map(clean).filter((root) => root.startsWith("/") && !root.split("/").includes("..") && !tooBroad(root));
  if (!roots.length) return false;
  const inside = (target: Target) => {
    const placed = target.path === undefined ? null : real(target.path);
    return placed !== null && roots.some((root) => insideRoot(root, placed, realHome));
  };
  if (powershell) {
    const paths = literalPowerShellPaths(command, "delete");
    return paths !== undefined && paths.every(text => {
      if (/^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)|[. ](?:[\\/]|$)/.test(text.replace(/^\.[\\/]/, ""))) return false;
      if (!WIN_CANON.test(place.home) && WIN_ABS.test(text)) return false;
      return inside(resolveWord({ text: text.replace(/\\/g, "/"), dynamic: false }, place.cwd, place.home));
    });
  }
  const { commands } = splitShell(command);
  const vars = new Map<string, string>([["HOME", place.home]]);
  let cwd = place.cwd;
  const targets: Target[] = [];
  let seen = 0;
  for (const raw of commands) {
    // a delete inside a substitution is not one this reader places
    if (raw.some((word) => substitutionsIn(word).some((body) => /\b(rm|rmdir|unlink|trash|shred|srm|xargs|find|rsync)\b|-delete\b/.test(body)))) return false;
    if (assignAll(raw, vars, cwd)) continue;
    const cmd = raw.map((word) => expand(word, vars));
    const prog = program(cmd);
    if (!prog) continue;
    if (prog.name === "cd") {
      const to = operands(prog.args)[0];
      cwd = !to ? place.home : resolveWord(to, cwd, place.home).path;
      continue;
    }
    if (/^(rmdir|unlink|trash|shred|srm|xargs|find|rsync|del|erase|rd)$/.test(prog.name)) return false;
    if (prog.name !== "rm") continue;
    const ops = operands(prog.args);
    if (!ops.length) return false;
    seen += 1;
    for (const word of ops) targets.push(resolveWord(word, cwd, place.home));
  }
  if (!seen || seen !== (command.match(/\brm\b/g) ?? []).length) return false;
  return targets.every(inside);
}

/** ISSUE-PERMS-1010 G3: the patch helper, in any spelling an engine runs (`apply_patch`, `applypatch`, any case). */
const APPLY_PATCH_WORD = /apply_?patch/i;

function commandText(tool: string, input: unknown, summary: string): string | undefined {
  const bare = tool.toLowerCase().replace(/^mcp__.+__/, "").split(/[./]/).pop()!;
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  const raw = obj?.command ?? obj?.cmd ?? obj?.script;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every((part) => typeof part === "string")) {
    // ["bash", "-lc", "…"] is a shell line; anything else is argv
    const argv = raw as string[];
    if (argv.length >= 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]!) && /^-\w*c$/.test(argv[1]!)) return argv.slice(2).join(" ");
    // ["powershell.exe", "-NoProfile", "-Command", "…"] is a PowerShell line
    const ps = /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(argv[0]!) ? argv.findIndex((part) => /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(part)) : -1;
    if (ps !== -1 && argv[ps + 1] !== undefined) return argv.slice(ps + 1).join(" ");
    return argv.map((part) => (/[\s'"$`]/.test(part) ? `'${part.replace(/'/g, "'\\''")}'` : part)).join(" ");
  }
  // a shell tool that reported no command: the card text is the command
  if (COMMAND_TOOLS.has(bare)) return summary;
  return undefined;
}

/** The paths a bare engine file-delete tool names (`delete_file`, ACP kind
 * `delete`), from its structured input. */
function deleteToolPaths(tool: string, input: unknown): string[] | undefined {
  const bare = tool.toLowerCase();
  const w = new Set(words(bare));
  const isDelete = bare === "delete" || ((w.has("delete") || w.has("remove") || w.has("trash")) && (w.has("file") || w.has("files") || w.has("dir") || w.has("directory") || w.has("path")));
  if (!isDelete) return undefined;
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const out: string[] = [];
  for (const key of ["path", "paths", "file_path", "filePath", "target", "file", "files", "directory", "dir"]) {
    for (const s of stringValues(obj[key])) out.push(s);
  }
  const locations = obj.locations;
  if (Array.isArray(locations)) for (const loc of locations) if (loc && typeof (loc as { path?: unknown }).path === "string") out.push((loc as { path: string }).path);
  return out;
}

/** The place with its folders in the canonical form this file reads; the
 * resolvers still get the machine's own spelling. */
function canonPlace(place: StopLinePlace): StopLinePlace {
  const { realpath, repoOf, gitPushFactsOf } = place;
  return {
    ...place,
    cwd: place.cwd ? clean(place.cwd) : place.cwd,
    home: clean(place.home),
    roots: place.roots.map((root) => (root ? clean(root) : root)),
    // a missing resolver places nothing, so every delete it would judge stops
    realpath: (path: string) => {
      if (typeof realpath !== "function") return null;
      const out = realpath(nativePath(path));
      return typeof out === "string" ? canonPath(out) : null;
    },
    ...(repoOf ? { repoOf: (dir: string) => repoOf(nativePath(dir)) } : {}),
    ...(gitPushFactsOf ? { gitPushFactsOf: (dir: string) => gitPushFactsOf(nativePath(dir)) } : {}),
  };
}

/** The card names both actions under the stricter kind. Only the whole command can be granted. */
function bothHits(a: StopHit | null, b: StopHit | null, command: string, place: StopLinePlace): StopHit | null {
  if (!a || !b) return a ?? b;
  if (a.kind === b.kind && a.place === b.place && (a.place !== undefined || a.what === b.what)) return a;
  const priority = { pay: 3, message: 2, delete: 1 };
  const kind = priority[a.kind] >= priority[b.kind] ? a.kind : b.kind;
  const exact = a.kind === "delete" && b.kind === "delete" && a.place && b.place ? unplacedPlace(command, place.cwd) : undefined;
  const recipients = [...new Set([...(a.recipients ?? []), ...(b.recipients ?? [])])];
  return { kind, ...(exact ? { place: exact } : { shellFindings: [a, b] }), what: `${a.what}. Also: ${b.what}`, ...(recipients.length ? { recipients } : {}) };
}

/** Does this permission request cross the stop line? Null means it does not
 * and Full access may approve it; a hit says which kind, where, and in plain
 * words what the bot is about to do. */
export function classifyStopLine(tool: string, input: unknown, summary: string, given: StopLinePlace, commandShell?: GrantCall["commandShell"]): StopHit | null {
  const place = canonPlace(given);
  const command = commandText(tool, input, summary);
  const windows = WIN_CANON.test(place.home);
  const powershell = commandShell === "pwsh" || POWERSHELL_TOOLS.has(tool.toLowerCase().replace(/^mcp__.+__/, "").split(/[./]/).pop()!)
    || (windows && tool.toLowerCase() !== "bash");
  // ISSUE-PERMS-1010 G3 (1.0.10, designs/ISSUE-PERMS-DESIGN-1010.md section 3 item 4): Codex keeps an apply_patch helper on
  // the shell's PATH, and which input it applies depends on the shell around it. So any shell text that names it, in any
  // spelling and on any OS, is a delete nobody can place. No form is accepted; this only adds a stop to the 1.0.9 reader.
  if (command !== undefined && APPLY_PATCH_WORD.test(command)) {
    const hit = deleteHit({ deletes: [], unknownDelete: short(command) }, place, command);
    return hit ? { ...hit, what: `Run a patch that can change or delete files Murage cannot place, so it may reach outside its folder: ${short(command)}` } : hit;
  }
  if (command !== undefined) {
    if (powershell) return psHit(command, place);
    const hit = shellHit(command, place);
    // Git Bash can launch PowerShell or cmd, so on Windows both readers judge the command.
    return windows ? bothHits(hit, psHit(command, place), command, place) : hit;
  }
  const paths = deleteToolPaths(tool, input);
  if (paths) {
    const found: Collected = { deletes: [] };
    if (!paths.length) found.unknownDelete = tool;
    for (const p of paths) found.deletes.push(resolveWord({ text: p, dynamic: false }, place.cwd, place.home));
    return deleteHit(found, place);
  }
  const hits = toolCalls(tool, input).map((call) => appHit(call, place)).filter((hit): hit is StopHit => hit !== null);
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0]!;
  // several stops in one call: Allow once only, and the card lists them
  return { kind: hits[0]!.kind, what: `${hits[0]!.what}, and ${hits.length - 1} more`, recipients: hits.flatMap((h) => h.recipients ?? []) };
}

/** F11-V3: an ask whose tool name is an own-prefixed plain app name (`mcp__murage_connectors__gmail_send_email`) that no
 * own-mount record proves. A proven alias was rewritten at intake and never reaches here by that name. A bare alias
 * (a custom server's own `gmail_send_email`) carries no own prefix and keeps today's result. */
function unprovenOwnAlias(ask: GrantCall & { tool: string }): boolean {
  if (!ownPrefixedAlias((ask.toolCall?.name ?? ask.tool).trim())) return false;
  const resolved = resolveCall(ask);
  return !(resolved.kind === "mcp" && resolved.own);
}

/** The stop line for one engine ask. An ACP engine's `toolCall.name` is the
 * model-written title, so the tool the engine STAMPED is judged first, the
 * same identity a grant is keyed by (shared/app-action-grant.ts). The name
 * the call came with is judged too, but only ever to add a stop: a neutral
 * title can never clear one. A stamp this cannot read stops. */
export function classifyAsk(
  ask: GrantCall & { tool: string; summary: string },
  given: StopLinePlace,
): StopHit | null {
  const stamped = stampedToolCall(ask);
  if (stamped === null) return { kind: "delete", unread: true, what: "Murage could not tell which tool this runs, so it is waiting for you." };
  // ISSUE-PERMS-1010 Rev 3 G2: the Codex driver's apply_patch ask carries what the patch takes away as `removed` on its
  // edit call; each is a delete, judged from the delivery's folder. A Murage-built input only ever adds a stop: a
  // `removed` that is not a list of paths stops as a delete nobody can place. It is judged BEFORE the contract below
  // (Astra/GrokBuild subset M1), so a call with a contract gap still names the outside delete on its card. Only the Codex
  // route answers first (its ask carries no stamp, so nothing below could); any other engine's `removed` still only adds
  // a stop last.
  const editInput = ask.toolCall?.name === "edit" && ask.toolCall.input && typeof ask.toolCall.input === "object"
    ? ask.toolCall.input as { removed?: unknown; cwd?: unknown } : undefined;
  const editRemoved = editInput && "removed" in editInput
    ? (Array.isArray(editInput.removed) && editInput.removed.length && editInput.removed.every((p) => typeof p === "string" && p !== "") ? editInput.removed as string[] : [])
    : undefined;
  const editHit = editRemoved
    ? classifyStopLine("delete", { paths: editRemoved }, ask.summary, typeof editInput!.cwd === "string" && editInput!.cwd ? { ...given, cwd: editInput!.cwd } : given)
    : null;
  if (editHit && ask.engine === "codex") return editHit;
  // Rule 25: a call its driver's contract cannot read whole stops too.
  if (!requiredFields(ask.engine, resolveCall(ask), ask).ok) return { kind: "delete", unread: true, what: "Murage could not read this call whole, so it is waiting for you." };
  if (unprovenOwnAlias(ask)) return { kind: "delete", what: "Murage could not read this call whole, so it is waiting for you." };
  const first = stamped ? classifyStopLine(stamped.name, stamped.input, ask.summary, given, ask.commandShell) : null;
  // ISSUE-PERMS-1010 B: a stamped codex apply_patch is judged by what it does to each path: every file it deletes, and the
  // old name of every file it moves, is a delete for the stop line (an unreadable patch already stopped on its contract)
  const removed = !first && stamped?.name === "apply_patch" && ask.toolIdentity?.namespace === "codex" && stamped.input && typeof stamped.input === "object"
    ? parseApplyPatch((stamped.input as { patch?: unknown }).patch)?.removed : undefined;
  const patchHit = removed?.length ? classifyStopLine("delete", { paths: removed }, ask.summary, given) : null;
  return first ?? patchHit ?? editHit ?? classifyStopLine(ask.toolCall?.name ?? ask.tool, ask.toolCall?.input, ask.summary, given, ask.commandShell);
}

/** Whether a hit's place names several recipients at once. */
const combinedPlace = (hit: StopHit): boolean => hit.kind === "message" && !!hit.place && !hit.place.startsWith("public:") && hit.place.includes(",");

/** AMEND-13 Rule 80a (A13-FIX-DESIGN C2): every fresh recipient of a message
 * finding is its own finding, so a recipient-specific stop key covers ONLY the
 * one it names. The one splitter: every caller that judges, offers or saves a
 * stop finding reads it through this, for a one-row call as for a batch. */
export function stopFindings(hit: StopHit): StopHit[] {
  if (!combinedPlace(hit)) return [hit];
  const at = hit.what.indexOf(": ");
  const lead = at === -1 ? "Message someone it has not written to before" : hit.what.slice(0, at);
  return (hit.place ?? "").split(",").map((recipient) => ({ kind: "message" as const, place: recipient, ...(hit.recipients ? { recipients: hit.recipients } : {}), what: `${lead}: ${recipient}` }));
}

/**
 * AMEND-13 Rule 79b: the stop findings of each row of an own-connector
 * execute call, in call order, so each row is authorized on its own findings
 * and one row's cover never reaches another. Undefined when the call is not
 * such a batch, or when any part of it is not read exactly as classifyAsk
 * reads it (an unproven identity, a contract gap, a row spelled in a way the
 * call-level reader does not take): the call-level hold then decides.
 */
export function classifyAskRows(ask: GrantCall & { tool: string; summary: string }, given: StopLinePlace): StopHit[][] | undefined {
  const resolved = resolveCall(ask);
  if (resolved.kind !== "mcp" || !resolved.own || stampedToolCall(ask) === null) return undefined;
  if (!requiredFields(ask.engine, resolved, ask).ok) return undefined;
  const set = actionGrantSet(ask.tool, ask);
  if (!set || !set.rows.length) return undefined;
  const listed = (resolved.input as { tools?: unknown[] } | undefined)?.tools;
  if (!Array.isArray(listed) || listed.length !== set.rows.length || !listed.every((item) => typeof (item as { tool_slug?: unknown })?.tool_slug === "string")) return undefined;
  const place = canonPlace(given);
  return set.rows.map((row) => {
    const hit = appHit({ app: row.slug.split("_")[0]!.toLowerCase(), name: row.slug.split("_").slice(1).join("_") || row.slug, args: row.arguments ?? {} }, place);
    return hit ? stopFindings(hit) : [];
  });
}

/** Rule 82: the destinations one row names (every recipient leaf the stop
 * line reads), for the card. An unreadable destination is not listed; its
 * row carries a finding that says Murage cannot tell who it goes to. */
export function rowDestinations(args: Record<string, unknown> | undefined): string[] {
  return recipientsOf(args ?? {}, [...RECIPIENT_KEYS, ...INVITE_KEYS]).filter((recipient) => recipient !== UNREAD_RECIPIENT);
}

/** The grant "Allow for this task" or "Always allow" records for a hit, or
 * undefined when the hit has no place to scope it to (then only "Allow once"
 * is offered). A bare tool name is never the key for these three kinds. */
export function stopLineKey(hit: StopHit): string | undefined {
  // never one key over several recipients (C2): stopLineKeys names each
  if (!hit.place || combinedPlace(hit)) return undefined;
  // a public post is keyed by where it is public: `stop:public:github:o/r`
  return hit.kind === "message" && hit.place.startsWith("public:") ? `stop:${hit.place}` : `stop:${hit.kind}:${hit.place}`;
}

/** One key per finding of a hit (C2): a message to two new people is two
 * keys, never one combined key. Empty when a finding has no place. */
export function stopLineKeys(hit: StopHit): string[] {
  const keys = stopFindings(hit).map(stopLineKey);
  return keys.every((key): key is string => key !== undefined) ? [...new Set(keys)] : [];
}

/** Is a stop-line key a grant over this hit? Same kind always; a delete key
 * covers its folder's whole subtree; every other place must match exactly. */
export function stopLineKeyCovers(key: string, hit: StopHit): boolean {
  // a combined hit is judged per recipient, and an older combined key covers nobody (C2)
  if (!hit.place || combinedPlace(hit)) return false;
  if (/^stop:message:[^:]/.test(key) && !key.startsWith("stop:message:public:") && key.includes(",")) return false;
  if (hit.place.startsWith(UNPLACED)) return hit.kind === "delete" && key.startsWith(`stop:delete:${UNPLACED}`) && sameUnplaced(key.slice("stop:delete:".length), hit.place);
  if (key.startsWith("stop:public:")) return hit.kind === "message" && `stop:${hit.place}` === key;
  const m = /^stop:(delete|pay|message):(.+)$/.exec(key);
  if (!m || m[1] !== hit.kind) return false;
  const granted = m[2]!;
  if (granted === hit.place) return true;
  // a Windows folder (`/C:/Users/…`) is the same folder in any letter case
  return hit.kind === "delete" && granted.startsWith("/") && (same(hit.place) === same(granted) || same(hit.place).startsWith(`${same(granted)}/`));
}

export function isStopLineKey(key: string): boolean {
  return /^stop:(delete|pay|message|public):./.test(key);
}
