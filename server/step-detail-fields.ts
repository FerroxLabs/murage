// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a step's detail may hold. The rule is a list of what is allowed, never a list of what is hidden: a call becomes a detail only when
// the name its engine gave the tool is one of those below, and only the named fields of that kind are read. The words a row shows for a
// step (a title, a command, a protocol's kind) are never read as a name; a call whose driver has no name for it gives nothing, and so does
// a tool that types into a page, a phone or a computer. A text any redaction rule would touch gives nothing either, and takes the whole
// detail with it, so no detail ever holds a masked value or the rest of a line that had one.
import { toolAction } from "./reply-action-guard.ts";
import { ENGINE_OWN_NAMESPACES } from "./outside-wire.ts";
import { redactText, redactToolErrorText, scanTurnText } from "./redact.ts";
import { connectedAppNames } from "../shared/connected-app-calls.ts";
import { canonicalConnectedAppToolName } from "../shared/connected-app-names.ts";
import { stampedToolCall } from "../shared/app-action-grant.ts";
import type { StepDetail, StepDetailKind, StepDetailLabel, StepText } from "../shared/step-detail.ts";

/** Longer than this is not checked, so it is not kept. */
export const CHECK_MAX = 256 * 1024;
const REQUEST_KEPT = 8 * 1024, RESULT_HEAD = 4 * 1024, RESULT_TAIL = 12 * 1024;

/** One call as its driver read it off the engine's own message: the tool's own name (with its server, `server__tool`, when it has one)
 * and what it was asked. */
export interface StepCall { tool: string; input: unknown }

const NAMES: Record<Exclude<StepDetailKind, "app">, string> = {
  command: "bash shell runcommand runterminalcommand runterminalcmd execute exec execcommand shellcommand runshellcommand localshell",
  read: "read readfile viewfile view",
  write: "write writefile createfile",
  edit: "edit multiedit notebookedit editfile applypatch strreplace searchreplace replace",
  search: "grep rg searchfiles searchfilecontent codebasesearch",
  list: "glob ls find listfiles listdir listdirectory findfiles",
  webSearch: "websearch googlewebsearch",
  webPage: "webfetch fetchurl",
};
const KIND_OF = new Map(Object.entries(NAMES).flatMap(([kind, names]) => names.split(" ").map((name) => [name, kind as Exclude<StepDetailKind, "app">] as const)));

const FILE = ["file_path", "path", "filePath", "absolute_path", "target_file", "notebook_path", "file"];
const FOLDER = ["path", "dir_path", "directory", "target_directory", "folder"];
type Field = { label: StepDetailLabel; keys: string[]; required?: true };
/** Per kind: the fields, and the keys the engines name them by. A kind without its required field is not that kind of call. */
const FIELDS: Record<Exclude<StepDetailKind, "app">, Field[]> = {
  read: [{ label: "file", keys: FILE, required: true }],
  list: [{ label: "folder", keys: FOLDER }, { label: "words", keys: ["pattern", "glob"] }],
  search: [{ label: "words", keys: ["pattern", "query", "regex"], required: true }, { label: "folder", keys: FOLDER }],
  webSearch: [{ label: "words", keys: ["query", "q"], required: true }],
  webPage: [{ label: "page", keys: ["url"], required: true }],
  write: [{ label: "file", keys: FILE, required: true }, { label: "text", keys: ["content", "contents", "file_text"] }],
  edit: [{ label: "file", keys: FILE, required: true }, { label: "before", keys: ["old_string", "oldText", "oldString", "old_str"] }, { label: "after", keys: ["new_string", "newText", "newString", "new_str"] }],
  command: [{ label: "command", keys: ["command"], required: true }, { label: "folder", keys: ["cwd", "workdir"] }],
};
/** The kinds whose result is worth reading. A write or an edit answers with its own request again. */
const HAS_RESULT = new Set<StepDetailKind>(["read", "list", "search", "webSearch", "webPage", "command"]);

const plain = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const own = (value: Record<string, unknown>, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/** The kind of the engine's own tool of that name. A name with a server in it (`acme__read`, `acme/read`) is that server's tool, whatever it
 * is called. */
const kindOf = (tool: string): Exclude<StepDetailKind, "app"> | undefined =>
  /^[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*$/.test(tool) ? KIND_OF.get(tool.toLowerCase().replace(/[^a-z0-9]/g, "")) : undefined;
/** Murage's own tool that runs an action in a connected app. */
const runsApp = (tool: string): boolean => /^(?:mcp__composio__|composio__)?COMPOSIO_(?:MULTI_)?EXECUTE_TOOL$/i.test(canonicalConnectedAppToolName(tool));
/** Whether a call of this tool may have a detail at all. */
export const knownTool = (tool: string): boolean => kindOf(tool) !== undefined || runsApp(tool);

/** An ACP call by its engine's own stamp (`fuigo/tool`; Grok Build's is read as that one). A wrapper is named by the tool it runs, and what
 * it hands that tool is the call. ACP itself carries no tool name, only a title and a kind, so an engine without a stamp gives nothing. */
export function acpStepCall(stamp: unknown, rawInput: unknown, toolKind?: string): StepCall | undefined {
  const { version, namespace, name } = plain(stamp) ?? {};
  if (version !== 1 || typeof namespace !== "string" || typeof name !== "string") return undefined;
  if (!ENGINE_OWN_NAMESPACES.has(namespace)) {
    // Engine presets can carry a vendor stamp; the exact name and ACP kind must agree.
    const builtin = stampedToolCall({ engine: "acp", toolKind, toolIdentity: { namespace, name }, toolCall: { name, input: rawInput } });
    return { tool: builtin?.name ?? `${namespace}__${name}`, input: rawInput };
  }
  if (name !== "use_tool") return { tool: name, input: rawInput };
  const wrapped = plain(rawInput);
  return typeof wrapped?.tool_name === "string" ? { tool: wrapped.tool_name, input: wrapped.tool_input } : undefined;
}

/** The address of a page without who asked or what they asked it: no user, no query, no fragment. */
function pageOf(url: string): string | undefined {
  try { const page = new URL(url); return /^https?:$/.test(page.protocol) ? `${page.origin}${page.pathname}` : undefined; } catch { return undefined; }
}

type RequestField = { label: StepDetailLabel; text: string; commandString?: true };
function fieldsOf(kind: Exclude<StepDetailKind, "app">, input: unknown): RequestField[] | undefined {
  const args = plain(input);
  if (!args) return undefined;
  // Codex names an edit by its changes: each file with its own diff
  if (kind === "edit" && Array.isArray(own(args, "changes"))) {
    const changes = (args.changes as unknown[]).map(plain).filter((change) => typeof change?.path === "string") as Array<{ path: string; diff?: unknown }>;
    if (!changes.length) return undefined;
    const diff = changes.map((change) => change.diff).filter((text): text is string => typeof text === "string" && text !== "").join("\n");
    return [{ label: "file", text: changes.map((change) => change.path).join("\n") }, ...(diff ? [{ label: "change" as const, text: diff }] : [])];
  }
  const out: RequestField[] = [];
  for (const { label, keys, required } of FIELDS[kind]) {
    const value = keys.map((key) => own(args, key)).find((candidate) => candidate !== undefined);
    const words = Array.isArray(value) && label === "command" && value.every((word) => typeof word === "string") ? value.join(" ") : value;
    const text = typeof words !== "string" ? undefined : label === "page" ? pageOf(words) : words;
    if (text?.trim()) out.push({ label, text, ...(label === "command" && typeof value === "string" ? { commandString: true } : {}) });
    else if (required) return undefined;
  }
  return out.length ? out : undefined;
}

/** `curl -u user:pass` holds a bare password no other rule knows. */
const USER_PASSWORD = /\s(?:-u|--user|--proxy-user)[\s=]+['"]?[^\s:'"]+:[^\s'"]/;
/** Commands that take a password as a bare word behind a short flag: a call of one with that flag is not kept, whatever stands there. */
const FLAG_PASSWORD = new RegExp(["sshpass\\b", ...[
  ["(?:mysql|mariadb)[\\w-]*", "p"], ["(?:docker|podman|helm|oc|az)\\b.{0,80}?\\blogin", "p"], ["mongo\\w*", "p"], ["redis-cli", "a"], ["(?:7z\\w?|7za)", "p"], ["(?:un)?zip", "P"],
  ["(?:sqlcmd|bcp)", "P"], ["ldap\\w+", "w"], ["(?:smbclient|rpcclient|net)", "U"], ["htpasswd", "\\w*b"],
].map(([program, flag]) => `${program}\\b[^\\n;|&]{0,300}?\\s-${flag}`)].map((one) => `(?<![\\w.-])${one}`).join("|"));
const MASKED = /«redacted|•{3,}|\*{4,}|\[forgotten\]/;
/** True when no rule of the redaction would change `text`. A text that can't be checked whole is not untouched. */
export function untouched(text: string): boolean {
  if (text.length > CHECK_MAX || text.includes("\0") || MASKED.test(text) || USER_PASSWORD.test(text) || FLAG_PASSWORD.test(text)) return false;
  try {
    // "owner" also knows a long random word with no name beside it
    if (redactText(text, "shared") !== text || redactText(text, "owner") !== text) return false;
    const scanned = scanTurnText(text);
    if (scanned.exhausted || scanned.detected || scanned.text !== text) return false;
    // JSON: a value is also judged by the name it stands under
    if (!/^\s*[[{]/.test(text)) return true;
    let json: unknown;
    try { json = JSON.parse(text); } catch { return true; }
    return redactToolErrorText(text) === JSON.stringify(json);
  } catch { return false; }
}

/** An ALREADY CHECKED text cut to its first `head` and last `tail` bytes, on line ends where there are any. */
export function cut(text: string, head: number, tail: number): StepText {
  const bytes = Buffer.from(text);
  if (bytes.length <= head + tail) return { text };
  const start = (at: number) => { while (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at--; return at; };
  let from = start(head), to = tail ? start(bytes.length - tail) : bytes.length;
  const lineEnd = bytes.lastIndexOf(10, from - 1);
  if (lineEnd > 0) from = lineEnd;
  if (tail) { const lineStart = bytes.indexOf(10, to); if (lineStart >= 0 && lineStart < bytes.length - 1) to = lineStart + 1; }
  const middle = bytes.subarray(from, to).toString("utf8").replace(/^\n|\n$/g, "");
  return { text: bytes.subarray(0, from).toString("utf8"), left: middle.split("\n").length, ...(tail ? { tail: bytes.subarray(to).toString("utf8") } : {}) };
}

const identifier = (name: string | undefined): string | undefined => (name && /^[A-Za-z][\w.-]{0,80}$/.test(name) ? name : undefined);

/** The detail a started call may have, or nothing. */
export function detailOfCall({ tool, input }: StepCall): StepDetail | undefined {
  if (runsApp(tool)) {
    const app = connectedAppNames(input), actions = (toolAction(tool, undefined, input).operations ?? []).map((operation) => identifier(operation.name));
    if (!app || !actions.length) return undefined;
    const named = actions.every(Boolean) ? actions.join(", ") : undefined;
    return checked({ kind: "app", ...(named ? { tool: named } : {}), request: [{ label: "app", value: { text: app } }] });
  }
  // Codex: a page its web search opened is the same item with an address and no words
  const args = plain(input), known = kindOf(tool), kind = known === "webSearch" && args && typeof own(args, "url") === "string" && !own(args, "query") ? "webPage" : known;
  const fields = kind && fieldsOf(kind, input);
  if (!kind || !fields || !untouched(tool) || !fields.every((field) => untouched(field.text))) return undefined;
  const description = kind === "command" && args && own(args, "description");
  let purpose: string | undefined;
  if (typeof description === "string") {
    const line = description.split(/[\r\n\u0085\u2028\u2029]/, 1)[0]!;
    if (!untouched(line)) return undefined;
    const clean = line.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
    purpose = [...clean].slice(0, 200).join("");
    if (!untouched(clean) || !untouched(purpose)) return undefined;
  }
  return { kind, tool, ...(purpose ? { purpose } : {}), request: fields.map(({ text, ...field }) => ({ ...field, value: cut(text, REQUEST_KEPT, 0) })) };
}

/** The words of a result in the shapes the engines send: a text, text blocks, or an object that names its output. */
function resultText(result: unknown, depth = 0): string | undefined {
  if (typeof result === "string") return result;
  if (depth > 3) return undefined;
  if (Array.isArray(result)) {
    const parts = result.map((block) => { const part = plain(block); return part?.type === "text" && typeof part.text === "string" ? part.text : part?.type === "content" ? resultText([part.content], depth + 1) : undefined; });
    const said = parts.filter((part): part is string => part !== undefined);
    return said.length ? said.join("\n") : undefined;
  }
  const value = plain(result);
  if (!value) return undefined;
  const streams = ["stdout", "stderr"].map((key) => own(value, key)).filter((part): part is string => typeof part === "string" && part !== "");
  if (streams.length) return streams.join("\n");
  for (const key of ["output", "aggregatedOutput", "content"]) { const said = resultText(own(value, key), depth + 1); if (said !== undefined) return said; }
  return undefined;
}

/** What is held of a result until its step ends: its words, or only that they are too long to be checked. */
export const TOO_LONG = Symbol("too long");
export function resultWords(result: unknown): string | typeof TOO_LONG | undefined {
  const text = result === TOO_LONG ? TOO_LONG : resultText(result)?.trimEnd();
  return typeof text === "string" && text.length > CHECK_MAX ? TOO_LONG : text;
}

/** `detail` with what came back, or nothing at all when the result holds a value that is masked. */
export function withResult(detail: StepDetail, result: unknown): StepDetail | undefined {
  if (!HAS_RESULT.has(detail.kind)) return detail;
  const text = resultWords(result);
  if (!text) return detail;
  if (text === TOO_LONG) return { ...detail, tooLong: true };
  return untouched(text) ? { ...detail, result: cut(text, RESULT_HEAD, RESULT_TAIL) } : undefined;
}

/** Every text of a detail, the tool's name with them. */
export const textsOf = (detail: StepDetail): string[] => [...(detail.purpose ? [detail.purpose] : []), ...(detail.tool ? [detail.tool] : []), ...[...detail.request.map((field) => field.value), ...(detail.result ? [detail.result] : [])]
  .flatMap((value) => [value.text, ...(value.tail ? [value.tail] : [])])];
/** `detail` when each of its texts is one no rule would touch. */
const checked = (detail: StepDetail): StepDetail | undefined => (textsOf(detail).every(untouched) ? detail : undefined);
