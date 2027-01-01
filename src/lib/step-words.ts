// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bot did, in plain words (1.0.28, spec/STEPS.md). Loaded with the first steps line, never with the first paint.
//
// Only what the transcript row already holds is read; nothing new is stored. An engine's tool name is never shown: a name the
// table doesn't know reads "Used a tool". The object of a step (a file's name, a search) is shown only for the kinds below and
// only in a shape that can be nothing else: a step that typed something, or whose words were masked, names no object at all.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import en from "@/locales/lazy/steps/en.json";
import { languageCode, localeVersion, subscribeLocale } from "@/lib/i18n";
import type { StepLabel } from "../../shared/step-detail";
import type { Message } from "@/state/store";
import { stepIsOpen } from "@/lib/activity-runs";

export type StepsKey = keyof typeof en;
type Pack = Partial<Record<StepsKey, string>>;
export type StepsCopy = (key: StepsKey, params?: Record<string, string | number>) => string;
const ptBr = () => import("@/locales/lazy/steps/pt-br.json").then((pack) => pack.default as Pack);
export const STEPS_PACK_LOADERS: Record<string, () => Promise<Pack>> = {
  de: () => import("@/locales/lazy/steps/de.json").then((pack) => pack.default as Pack),
  es: () => import("@/locales/lazy/steps/es.json").then((pack) => pack.default as Pack),
  fr: () => import("@/locales/lazy/steps/fr.json").then((pack) => pack.default as Pack),
  hi: () => import("@/locales/lazy/steps/hi.json").then((pack) => pack.default as Pack),
  ja: () => import("@/locales/lazy/steps/ja.json").then((pack) => pack.default as Pack),
  pt: ptBr,
  "pt-br": ptBr,
  zh: () => import("@/locales/lazy/steps/zh.json").then((pack) => pack.default as Pack),
};
export function stepsCopy(pack: Pack = {}): StepsCopy {
  return (key, params) => (pack[key] ?? en[key]).replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match));
}
/** The words in the app language. English shows while a pack loads or if it fails. */
export function useStepsCopy(): StepsCopy {
  const version = useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const code = languageCode();
  const [loaded, setLoaded] = useState<{ code: string; pack: Pack }>({ code: "en", pack: {} });
  useEffect(() => {
    let live = true;
    const load = Object.hasOwn(STEPS_PACK_LOADERS, code) ? STEPS_PACK_LOADERS[code] : undefined;
    if (!load) { setLoaded({ code, pack: {} }); return; }
    load().then((pack) => { if (live) setLoaded({ code, pack }); }, () => { if (live) setLoaded({ code, pack: {} }); });
    return () => { live = false; };
  }, [code, version]);
  const pack = loaded.code === code ? loaded.pack : undefined;
  return useCallback((key, params) => stepsCopy(pack)(key, params), [pack]);
}

export type StepKind = "read" | "list" | "search" | "webSearch" | "webPage" | "write" | "edit" | "delete" | "move" | "command" | "email" | "app" | "ask" | "browser" | "computer" | "plan" | "other";
export type StepStatus = "waiting" | "running" | "done" | "failed" | "denied" | "blocked" | "notRun" | "unfinished" | /** it did not work out, and nobody recorded how it ended */ "didntWork";
export interface Step { kind: StepKind; object?: string }
/** What the server keeps of a step beside its name, on rows that have it (1.0.28). Every part may be missing: then nothing is said. */
type StepFacts = { step?: { kind?: "read" | "list" | "search"; endedAt?: number; ended?: string } };
const factsOf = (message: Message) => message.tool as NonNullable<Message["tool"]> & StepFacts;
/** How long the step ran, when its end is known. */
export function stepMs(message: Message): number | undefined {
  const endedAt = factsOf(message).step?.endedAt;
  return typeof endedAt === "number" && endedAt >= message.at ? endedAt - message.at : undefined;
}

const NAMES: Partial<Record<StepKind, string>> = {
  command: "bash shell runcommand execute terminal exec execcommand shellcommand runshellcommand localshell bashoutput killshell",
  read: "read readfile readfiles readmanyfiles view viewfile openfile cat",
  write: "write writefile createfile",
  edit: "edit multiedit notebookedit editfile applypatch patch strreplace strreplaceeditor replace",
  search: "grep rg search searchfiles searchfilecontent codebasesearch",
  list: "glob ls find listfiles listdir listdirectory findfiles",
  delete: "delete deletefile remove removefile",
  move: "move movefile rename renamefile",
  webSearch: "websearch searchweb googlewebsearch",
  webPage: "webfetch fetch fetchurl openpage openwebpage browse webread",
  computer: "computer computeruse screenshot takescreenshot screen lookatscreen computerexec computerbatch click typetext presskey scroll",
  browser: "browser openurl",
  plan: "todowrite todoread todo updateplan plan exitplanmode",
  ask: "task agent askbot delegate delegatebot delegatetask messageagent",
};
const KIND_OF = new Map<string, StepKind>();
for (const [kind, names] of Object.entries(NAMES) as Array<[StepKind, string]>) for (const name of names.split(" ")) KIND_OF.set(name, kind);
const CONNECTED_APPS = /^(?:mcp__)?(?:composio|murage_connectors)|__(?:composio|murage_connectors)__|^COMPOSIO_|^APPS_[A-Z_]+$/i;
const MASKED = /«redacted|•{3,}|\*{4,}/;
export const OBJECT_MAX = 60;

function shown(text: string | undefined): string | undefined {
  const line = text?.replace(/\s+/g, " ").trim();
  if (!line || MASKED.test(line)) return undefined;
  return line.length > OBJECT_MAX ? `${line.slice(0, OBJECT_MAX - 1).trimEnd()}…` : line;
}
/** "Read /a/b/brief.md" and "Read `brief.md`" name a file: one path, nothing else in the title. */
function fileIn(rest: string): string | undefined {
  const path = rest.trim().replace(/^(?:file|folder)\s+/i, "").replace(/^[`'"]|[`'"]$/g, "");
  if (!path || /\s|:\/\//.test(path) || !/[./\\]/.test(path)) return undefined;
  return shown(path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1));
}

type Action = { name?: string; operations?: Array<{ name?: string; outcome?: string }> };
function read(message: Message): Step {
  const tool = message.tool!;
  const action = (tool as { action?: Action }).action;
  const name = tool.name.trim();
  const app = /^working in (.+)$/.exec(tool.spoken ?? "")?.[1];
  if (CONNECTED_APPS.test(name) || app) {
    const ops = action?.operations ?? [];
    // "Sent" is claimed only for a send the app itself confirmed
    if (ops.length === 1 && ops[0]!.outcome === "completed" && /^(?:GMAIL|OUTLOOK)_(?:OUTLOOK_)?(?:SEND|REPLY_TO)_(?:EMAIL|THREAD)$/i.test(ops[0]!.name ?? "")) return { kind: "email" };
    return { kind: "app", object: app && app !== "your connected apps" ? shown(app) : undefined };
  }
  const who = /^(?:asking|messaging|handing work to) (.+)$/.exec(tool.spoken ?? "")?.[1];
  if (who) return { kind: "ask", object: who === "a teammate" ? undefined : shown(who) };
  // an engine that titles the call with the command itself still says it ran one, or what it read the command as (Codex)
  if (action?.name === "shell") return { kind: factsOf(message).step?.kind ?? "command" };
  const bare = (name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name);
  const exact = KIND_OF.get(bare.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const facts = factsOf(message).step;
  if (exact) {
    // a shell command the engine itself read as a look at files
    const kind = exact === "command" && facts?.kind ? facts.kind : exact;
    if (kind === "webSearch") return { kind, object: shown(tool.summary) };
    return { kind };
  }
  if (/^(?:agent_)?browser[_-]/i.test(bare)) return { kind: "browser" };
  // "Read brief.md": the engine's title is a verb of the table and one file. Anything else in it is not read
  const title = /^(\w+)\s+(\S.*)$/.exec(name);
  const verb = title && KIND_OF.get(title[1]!.toLowerCase());
  const file = title && (verb === "read" || verb === "write" || verb === "edit" || verb === "list" || verb === "delete") ? fileIn(title[2]!) : undefined;
  return file ? { kind: verb!, object: file } : { kind: "other" };
}
// the row's tool object is replaced whole whenever the row changes, so a 5,000-step turn reads each row once
const known = new WeakMap<object, Step>();
export function stepOf(message: Message): Step {
  const tool = message.tool!;
  let step = known.get(tool);
  if (!step) known.set(tool, (step = read(message)));
  return step;
}

export interface TurnState { live: boolean; waiting: boolean; waitingId?: string }
/** Derived from the row and from whether its turn runs. Nothing reads a Stop: its own row says that. */
export function statusesOf(steps: readonly Message[], turn: TurnState): StepStatus[] {
  const open = turn.waiting ? steps.filter((step) => stepIsOpen(step, turn.live)) : [];
  return steps.map((step) => {
    const tool = factsOf(step), ended = tool.step?.ended;
    // Only a gate denial could also carry a failed end on older rows. Engine declines had no such end.
    if (ended === "failed" && tool.ok === false && tool.denied === true) return "blocked";
    if (ended === "denied" || ended === "blocked" || ended === "failed" || ended === "unfinished") return ended;
    if (tool.ok === true) return "done";
    // only what the server stored says that a step was refused; without it (every older row) nobody knows, and no text is read for it
    if (tool.ok === false) return tool.denied ? "notRun" : "didntWork";
    if (!stepIsOpen(step, turn.live)) return "unfinished";
    // With several open steps only an explicit card link identifies the one that asked.
    return open.length === 1 || turn.waitingId === step.id ? "waiting" : "running";
  });
}

/** One step or one kind of step in words, split around its object so the object can be drawn in full ink. */
export interface Words { before: string; object: string; after: string }
export type Form = "past" | "present" | "do";
export function words(copy: StepsCopy, kind: StepKind, form: Form, options: { object?: string; n?: number } = {}): Words {
  const { object, n = 1 } = options;
  const searched = object !== undefined && (kind === "search" || kind === "webSearch");
  const parts = copy(`steps.kind.${kind}${searched ? "For" : ""}` as StepsKey).split("|");
  const template = parts[form === "past" ? 0 : form === "present" ? 1 : 2]!;
  const noun = object !== undefined ? (searched ? copy("steps.quote", { text: object }) : object) : n > 1 ? parts[4]!.replace("{n}", String(n)) : parts[3]!;
  const [before = "", after = ""] = template.split("{o}");
  return noun ? { before, object: noun, after } : { before: `${before}${after}`.replace(/ {2,}/g, " ").trim(), object: "", after: "" };
}
export const plain = (part: Words): string => `${part.before}${part.object}${part.after}`.trim();
export function capital(text: string): string {
  const first = [...text][0] ?? "";
  return first.toLocaleUpperCase() + text.slice(first.length);
}
/** The row's own words. A step that did not finish never reads as done. */
export function stepWords(copy: StepsCopy, step: Step, status: StepStatus, n = 1): Words {
  return inflect(copy, status, form => words(copy, step.kind, form, { object: step.object, n }), !!step.object);
}

function inflect(copy: StepsCopy, status: StepStatus, say: (form: Form) => Words, named: boolean): Words {
  const wrap = (key: StepsKey, slot: string, form: Form): Words => {
    const inner = say(form);
    const [before = "", after = ""] = copy(key).split(slot);
    return { ...inner, before: before + inner.before, after: inner.after + after };
  };
  const said = status === "failed" || status === "didntWork" ? wrap("steps.tried", "{do}", "do")
    : status === "denied" || status === "blocked" || status === "notRun" ? wrap("steps.wanted", "{do}", "do")
    : status === "waiting" ? wrap("steps.wants", "{do}", "do")
      : status === "unfinished" ? wrap("steps.started", "{doing}", "present")
        : say(status === "running" ? "present" : "past");
  return said.before ? { ...said, before: capital(said.before) } : { ...said, object: named ? said.object : capital(said.object) };
}

export function labelText(copy: StepsCopy, label: StepLabel, status: StepStatus | "do"): string {
  const { action, text = "", n = 1 } = label;
  if (action === "purpose") return text;
  if (action === "cleared") return copy("steps.label.cleared");
  const program = action === "program" || action === "script" || action === "pipeline";
  const object = action === "script" ? copy("steps.label.script", { text })
    : action === "pipeline" ? copy(n === 1 ? "steps.label.pipelineOne" : "steps.label.pipeline", { text, n }) : text;
  const say = (form: Form): Words => {
    if (program) return words(copy, "command", form, { object });
    if (action === "read" || action === "write" || action === "edit") return words(copy, action, form, { object });
    if (action === "delete" || action === "deleteFiles") return words(copy, "delete", form, { n });
    const parts = copy(`steps.action.${action}`, { n }).split("|");
    const [before = "", after = ""] = parts[form === "past" ? 0 : form === "present" ? 1 : 2]!.split("{o}");
    return { before, object, after };
  };
  if (status === "do") {
    const part = say("do");
    return plain({ ...part, before: capital(part.before) });
  }
  // The program ran even if it exited with an error.
  return plain(inflect(copy, program && status === "failed" ? "done" : status, say, true));
}

export function labelHint(copy: StepsCopy, label: StepLabel): string | undefined {
  if (label.folder) return copy("steps.label.folder", { text: label.folder });
  if (label.lines) return copy(label.lines === 1 ? "steps.label.oneLine" : "steps.label.lines", { n: label.lines });
  return label.hint;
}

/** What changed something: always named, however small its count. */
const OUTWARD = new Set<StepKind>(["email", "delete", "move", "write", "edit"]);

export interface LineSummary { text: string; total: number; showTotal: boolean; failed: number; denied: number; blocked: number; notRun: number; unfinished: number; didntWork: number }
/** The closed line: what was done, in run order. Counts only steps that finished; the rest is counted after the words. */
export function summarise(copy: StepsCopy, steps: readonly Message[], turn: TurnState, options: { narrow?: boolean; complete?: boolean } = {}): LineSummary {
  const statuses = statusesOf(steps, turn);
  const count = (status: StepStatus) => statuses.filter((other) => other === status).length;
  const base = { total: steps.length, failed: count("failed"), denied: count("denied"), blocked: count("blocked"), notRun: count("notRun"), unfinished: count("unfinished"), didntWork: count("didntWork") };
  if (base.failed && steps.some(step => step.tool?.step?.invalidArgs)) {
    // Only the closed count changes. Never infer a refusal from the tool's words.
    const succeeded = new Set<string>();
    for (let i = steps.length - 1; i >= 0; i--) {
      const { turnId, tool } = steps[i]!;
      if (!turnId || !tool?.name || tool.name === "Tool details withheld") continue;
      const key = JSON.stringify([turnId, tool.name]);
      if (statuses[i] === "done" && tool.ok === true) succeeded.add(key);
      if (statuses[i] === "failed" && tool.step?.invalidArgs && succeeded.has(key)) base.failed--;
    }
  }
  const told = base.failed + base.denied + base.blocked + base.notRun + base.unfinished + base.didntWork;
  if (turn.live) {
    // the last two kinds so far, in the order they were taken up
    const seen = new Map<StepKind, number>();
    steps.forEach((step, i) => {
      if (statuses[i] !== "done" && statuses[i] !== "running" && statuses[i] !== "waiting") return;
      const { kind } = stepOf(step), n = seen.get(kind) ?? 0;
      seen.delete(kind);
      seen.set(kind, n + 1);
    });
    const parts = [...seen].slice(-2).map(([kind, n]) => plain(words(copy, kind, "present", { n })));
    return { ...base, text: capital(parts.length ? joined(copy, parts) : copy("steps.none", { n: steps.length })), showTotal: false };
  }
  if (options.complete === false) return { ...base, text: copy("steps.atLeast", { n: steps.length }), showTotal: false };
  const counts = new Map<StepKind, number>();
  steps.forEach((step, i) => { if (statuses[i] === "done") counts.set(stepOf(step).kind, (counts.get(stepOf(step).kind) ?? 0) + 1); });
  const room = options.narrow ? 2 : 3;
  const named = new Set([...counts.keys()].filter((kind) => OUTWARD.has(kind)));
  for (const [kind] of [...counts].sort((a, b) => b[1] - a[1])) if (named.size < room) named.add(kind);
  const parts = [...counts].filter(([kind]) => named.has(kind)).map(([kind, n]) => plain(words(copy, kind, "past", { n })));
  const covered = [...counts].reduce((sum, [kind, n]) => sum + (named.has(kind) ? n : 0), 0);
  // one step beside a note: its own words, never "1 steps"
  if (!parts.length) return { ...base, text: steps.length === 1 ? plain(stepWords(copy, stepOf(steps[0]!), statuses[0]!)) : copy("steps.none", { n: steps.length }), showTotal: false };
  return { ...base, text: capital(joined(copy, parts)), showTotal: !options.narrow && covered + told < steps.length };
}
function joined(copy: StepsCopy, parts: string[]): string {
  return parts.reduce((a, b) => copy("steps.join", { a, b }));
}

/** One drawn row: a note, one step, or a stretch of finished steps of one kind that reads as one ("Read 12 files"). */
export type StepRow =
  | { kind: "note"; message: Message }
  | { kind: "step"; message: Message; step: Step; status: StepStatus }
  | { kind: "fold"; id: string; step: Step; rows: Array<Extract<StepRow, { kind: "step" }>> };
export const FOLD_MIN = 4;
export function rowsOf(messages: readonly Message[], turn: TurnState): StepRow[] {
  const steps = messages.filter((message) => message.kind === "activity");
  const statuses = new Map(statusesOf(steps, turn).map((status, i) => [steps[i]!.id, status]));
  const out: StepRow[] = [];
  let run: Array<Extract<StepRow, { kind: "step" }>> = [];
  const fold = (rows: typeof run) => out.push({ kind: "fold", id: `fold:${rows[0]!.message.id}`, step: { kind: rows[0]!.step.kind }, rows });
  const said = (row: (typeof run)[number]) => row.message.tool?.kept || row.status !== "done" ? row.message.id : row.step.object;
  const flush = () => {
    // A group of otherwise unnamed steps can show its last step in full on the closed line.
    const last = run.at(-1);
    if (run.length >= FOLD_MIN || (run.length > 1 && last?.status === "done" && last.message.tool?.kept && run.slice(0, -1).every(row => !said(row)))) fold(run);
    else for (let i = 0; i < run.length;) {
      let end = i + 1;
      while (end < run.length && said(run[end]!) === said(run[i]!)) end += 1;
      if (end - i > 1 && said(run[i]!) === undefined) fold(run.slice(i, end));
      else out.push(...run.slice(i, end));
      i = end;
    }
    run = [];
  };
  for (const message of messages) {
    if (message.kind !== "activity") { flush(); out.push({ kind: "note", message }); continue; }
    const status = statuses.get(message.id)!;
    const row = { kind: "step" as const, message, step: stepOf(message),
      status: status === "failed" && message.tool?.step?.invalidArgs ? "notRun" as const : status };
    if (row.status !== "done" && row.status !== "waiting" && row.status !== "running" && !(row.status === "failed" && message.tool?.kept)) {
      flush(); out.push(row); continue;
    }
    if (run.length && run[0]!.step.kind !== row.step.kind) flush();
    run.push(row);
  }
  flush();
  return out;
}
export const stepsIn = (row: StepRow): number => (row.kind === "fold" ? row.rows.length : row.kind === "step" ? 1 : 0);
