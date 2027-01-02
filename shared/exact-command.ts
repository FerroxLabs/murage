// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Always allow this exact command here": a remembered grant keyed by the
// command's own text, the folder it runs in and the engine that asks. It is
// the narrow sibling of the per-program grant (`Bash:git`, see
// server/auto-approve.ts approvalKey), and it covers complex shell syntax
// that has no per-program key at all, because nothing is inferred from the
// text: the grant matches the same command, in the same folder, on the same
// engine, and nothing else.
//
// The grant rides in the bot's existing `alwaysAllow` list as one string,
// `exact:` + a JSON array [engine, folder, command], so every place that
// already scopes, copies, clears or refuses remembered grants (tasks, rooms,
// restore, channel people, question tools) treats it the same way. Guards
// still outrank it: server/auto-approve.ts consults it exactly where it
// consults the per-program grant.
//
// Shared with the renderer, so no node: imports here.

export const EXACT_COMMAND_PREFIX = "exact:";
export const EXACT_COMMAND_MAX_CHARS = 4_000;
const EXACT_CWD_MAX_CHARS = 1_024;
const EXACT_ENGINE_MAX_CHARS = 200;

export interface ExactCommand {
  /** the engine instance that asked (a provider instance id) */
  engine: string;
  /** the absolute folder the command runs in, spelled as reported */
  cwd: string;
  /** the command text, normalized by `normalizeCommand` */
  command: string;
}

/** Trim the ends and collapse runs of spaces and tabs between words to one
 * space. Nothing else changes: whitespace inside quotes, after a backslash
 * (or a Windows `^`) and every line break stays exactly as written, and a
 * here-doc or nested substitution is only trimmed. Anything the scan is unsure
 * of is left alone, so two commands that differ in meaning never normalize to
 * the same text. */
export function normalizeCommand(text: string): string {
  const trimmed = text.trim();
  // Here-doc bodies are data, and quotes nested inside `$(…)`, `${…}`,
  // backticks or `$'…'` do not pair up the way a flat scan reads them, so
  // those commands are only trimmed.
  if (/<<|\$\(|\$\{|`|\$'/.test(trimmed)) return trimmed;
  let out = "";
  let quote: "'" | '"' | undefined;
  let space = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      out += ch;
      if (quote === '"' && ch === "\\" && i + 1 < trimmed.length) out += trimmed[++i];
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === " " || ch === "\t") {
      space = true;
      continue;
    }
    if (space) {
      // a space next to a line break separates nothing
      if (ch !== "\n" && out.length > 0 && !out.endsWith("\n")) out += " ";
      space = false;
    }
    out += ch;
    if ((ch === "\\" || ch === "^") && i + 1 < trimmed.length) out += trimmed[++i];
    else if (ch === "'" || ch === '"') quote = ch;
  }
  return out;
}

function isAbsoluteFolder(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path);
}

function usableFolder(cwd: unknown): cwd is string {
  return typeof cwd === "string" && cwd.length > 0 && cwd.length <= EXACT_CWD_MAX_CHARS &&
    !/[\u0000-\u001f\u007f]/.test(cwd) && isAbsoluteFolder(cwd) && !cwd.split(/[\\/]/).includes("..");
}

function usableCommand(command: string): boolean {
  return command.length > 0 && command.length <= EXACT_COMMAND_MAX_CHARS &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(command);
}

function usableEngine(engine: unknown): engine is string {
  return typeof engine === "string" && engine.length > 0 && engine.length <= EXACT_ENGINE_MAX_CHARS &&
    engine.trim() === engine && !/[\u0000-\u001f\u007f]/.test(engine);
}

/** The remembered key, or undefined when the command, folder or engine
 * cannot name one exact place (then the card offers no exact grant). */
export function exactCommandKey(input: ExactCommand): string | undefined {
  if (!usableEngine(input.engine) || !usableFolder(input.cwd) || typeof input.command !== "string") return undefined;
  const command = normalizeCommand(input.command);
  if (!usableCommand(command)) return undefined;
  return `${EXACT_COMMAND_PREFIX}${JSON.stringify([input.engine, input.cwd, command])}`;
}

export function isExactCommandKey(key: string): boolean {
  return key.startsWith(EXACT_COMMAND_PREFIX);
}

/** Read a remembered key back, for display. Only a key this module would
 * have written parses; anything else is undefined. */
export function parseExactCommandKey(key: string): ExactCommand | undefined {
  if (!isExactCommandKey(key)) return undefined;
  let parts: unknown;
  try { parts = JSON.parse(key.slice(EXACT_COMMAND_PREFIX.length)); } catch { return undefined; }
  if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === "string")) return undefined;
  const [engine, cwd, command] = parts as [string, string, string];
  const parsed = { engine, cwd, command };
  return exactCommandKey(parsed) === key ? parsed : undefined;
}

const PLAIN_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((part) => typeof part === "string");

/** The arguments an engine sent BESIDE its command (`{command: "npm", args: ["test"]}`): undefined when it sent none, the text
 * that ends the line, or null when any part of them is not text. `exact`: the whole line can stand for this one call and no
 * other, so it may be remembered; one text, or a list after a command that is itself several words, could be read two ways. */
export function commandArguments(input: unknown): { text: string; exact: boolean } | null | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { args, command } = input as { args?: unknown; command?: unknown };
  if (args === undefined || args === null || args === "" || (Array.isArray(args) && args.length === 0)) return undefined;
  if (typeof args === "string") return { text: args, exact: false };
  if (!isTextList(args)) return null;
  return { text: args.map(quoteArg).join(" "), exact: Array.isArray(command) || (typeof command === "string" && PLAIN_ARG.test(command)) };
}

/** True when a part of the command or its arguments is not text: nobody can say what would run, so nothing is remembered. */
export function commandPartsUnread(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const { command } = input as { command?: unknown };
  return (Array.isArray(command) && !isTextList(command)) || (command !== undefined && commandArguments(input) === null);
}

const quoteArg = (part: string): string => PLAIN_ARG.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`;

/** The command as the ENGINE reported it in its structured tool input, never
 * the card's display text. A string is taken as is; an argument list is
 * quoted so two different lists can never read as the same command. */
export function commandFromToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const command = (input as { command?: unknown }).command;
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string")) return undefined;
  return (command as string[]).map(quoteArg).join(" ");
}

/** The folder the engine says this one command runs in: undefined when it
 * names none (the turn's folder applies), null when what it names cannot be
 * placed (relative, or two fields that disagree), which offers no grant. */
export function commandCwdFromToolInput(input: unknown): string | null | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const named = ["cwd", "workdir", "working_directory", "directory", "dir"]
    .filter((field) => record[field] !== undefined)
    .map((field) => record[field]);
  if (named.length === 0) return undefined;
  if (!named.every(usableFolder) || new Set(named).size > 1) return null;
  return named[0] as string;
}

// Date patterns used by unplaced-delete stop-line grants in server/stop-line.ts.

/** Letters in either case, without the `i` flag: a time zone must stay
 * upper case, so "13:25 tick" never reads as a zone. */
const anyCase = (pattern: string) => pattern.replace(/[a-z]/g, (ch) => `[${ch}${ch.toUpperCase()}]`);
const MONTH = anyCase("(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)");
const WEEKDAY = anyCase("(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)");
const HOUR = "(?:[01]?\\d|2[0-3])";
const MIN = "[0-5]\\d";
const TIME = `${HOUR}:${MIN}(?::${MIN}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?`;
const YMD = "\\d{4}([-/.])(?:0[1-9]|1[0-2])\\1(?:0[1-9]|[12]\\d|3[01])";
const TZ = "(?:Z|[+-]\\d{2}:?\\d{2}|[A-Z]{2,5})";
const AMPM = "(?:\\s?[aApP]\\.?[mM]\\.?)?";
/** Dates, each replaced by the placeholder first. */
const DATE_PATTERNS: readonly RegExp[] = [
  // `date` output: Fri Sep 25 13:25:07 ICT 2026
  new RegExp(`(?<![\\w])${WEEKDAY}\\s+${MONTH}\\s+\\d{1,2}\\s+${TIME}(?:\\s+${TZ})?\\s+\\d{4}(?![\\w])`, "g"),
  // 2026-09-25, 2026/09/25, 2026-09-25T13:25:07Z (an ISO timestamp)
  new RegExp(`(?<![\\w.])${YMD}(?:T${TIME})?(?![\\w])`, "g"),
  // 20260925T130500Z
  /(?<![\w.])\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])T\d{4,6}Z?(?![\w])/g,
  // 25/09/2026, 9/25/2026
  /(?<![\w./])\d{1,2}([/.-])\d{1,2}\1\d{4}(?![\w/])/g,
  // 25 Sep 2026, Sep 25, 2026, September 25
  new RegExp(`(?<![\\w])(?:\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\.?(?:,?\\s+\\d{4})?|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)(?![\\w])`, "g"),
];
/** Then a time of day, but only right beside a date (13:25 after
 * 2026-09-25, or before one): a time on its own (a port mapping 22:22, "at
 * 13:25") is part of the command. Then a weekday beside a date. */
const BESIDE_DATE: readonly RegExp[] = [
  new RegExp(`(?<=\\u0000[ ,T]{0,3})${TIME}${AMPM}(?:\\s+${TZ})?(?![\\w:])`, "g"),
  new RegExp(`(?<![\\w:.])${TIME}${AMPM}(?:\\s+${TZ})?(?=[ ,]{1,3}\\u0000)`, "g"),
  new RegExp(`(?<![\\w])${WEEKDAY}\\.?,?(?=\\s+\\u0000)`, "g"),
];

/** The command with every date (and time beside a date) replaced by one
 * placeholder. */
export function commandWithoutDateTimes(command: string): string {
  let out = normalizeCommand(command).replace(/\u0000/g, "");
  for (const pattern of [...DATE_PATTERNS, ...BESIDE_DATE]) out = out.replace(pattern, "\u0000");
  return out;
}

/** A routine's exact grant names the same engine, folder and normalized command. */
export function routineExactGrantCovers(grantKey: string, exact: ExactCommand): boolean {
  const granted = parseExactCommandKey(grantKey);
  if (!granted || granted.engine !== exact.engine || granted.cwd !== exact.cwd) return false;
  return exactCommandKey(exact) === grantKey;
}

// A separate format keeps older command grants and bot grants from implying mail consent.
const SCRIPT_PREFIX = "routine-script-mail-v1:";
export interface RoutineScript extends ExactCommand {
  folderId: string;
  digest: string;
}

// No general expansion. Both operands must name the same desk.
export function homeDeskRunner(command: string): string | undefined {
  return /^(?:~\/RebelTradingDesk\/(python\/bin\/python3|python\/python\.exe)|(python3|py -3)) "\$HOME\/RebelTradingDesk\/go\.py" (?:start|check|finish)$/.exec(command)?.slice(1).find(Boolean);
}

export function privatePythonRunner(command: string): string | undefined {
  const desk = homeDeskRunner(command);
  if (desk?.startsWith("python/")) return desk;
  return /^(python\/bin\/python3|python\\python\.exe) intake\/desk\.py (?:start|check|finish)$/.exec(command)?.[1];
}

export function routineScriptPath(command: string): string | undefined {
  if (homeDeskRunner(command)) return "go.py";
  if (privatePythonRunner(command)) return "intake/desk.py";
  return /^(?:python3?|py -3) ((?:[\w][\w.-]*\/)*[\w][\w.-]*\.py)(?: [\w-][\w.:-]*)*$/.exec(command)?.[1];
}

export function routineScriptKey(script: RoutineScript): string | undefined {
  const { engine, cwd, command, folderId, digest } = script;
  if (!exactCommandKey(script) || !routineScriptPath(command) || !/^\d+:\d+$/.test(folderId) || !/^[a-f0-9]{64}$/.test(digest)) return;
  const key = SCRIPT_PREFIX + JSON.stringify([engine, cwd, command, folderId, digest]);
  return key.length <= 6_000 ? key : undefined;
}

export function parseRoutineScriptKey(key?: string): RoutineScript | undefined {
  if (!key?.startsWith(SCRIPT_PREFIX) || key.length > 6_000) return;
  try {
    const parts = JSON.parse(key.slice(SCRIPT_PREFIX.length));
    if (!Array.isArray(parts) || parts.length !== 5 || !parts.every(value => typeof value === "string")) return;
    const [engine, cwd, command, folderId, digest] = parts as [string, string, string, string, string];
    const script = { engine, cwd, command, folderId, digest };
    if (routineScriptKey(script) === key) return script;
  } catch { return; }
}
