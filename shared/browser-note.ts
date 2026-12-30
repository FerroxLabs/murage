// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What Murage says once in the chat about a browser step (DESIGN browser-1028 1.5): the screen took over a page, the screen is set to
// Never, and what became of files the bot attached. Like a "browser unavailable:" row it is one settled activity whose tool name carries
// it; an older Murage shows the name as it is.
const PREFIX = "browser note:";

/** `other`: refused for a reason only the bot can act on (which field, which site); its own tool row says that, not this line. */
export type UploadRefusal = "outside" | "not_file" | "murage" | "extension" | "other";
/** What the upload tool answers beside its words: the site of the field, the names asked for, the names the page holds (read back). */
export type UploadFacts = { site?: string; asked: string[]; held: string[]; code?: UploadRefusal };
export type BrowserNote = { kind: "screen" } | { kind: "screen_never" } | ({ kind: "upload" } & UploadFacts);

const SAID = {
  "browser.screen.takeover": "The browser tools couldn't do this step, so I'm using your screen for this page. There I see what you see, tabs of my other chats too.",
  "browser.screen.off": "This step needs your screen, and you set that to Never for me. You can change it in my Browser tab.",
  "browser.upload.attached": "Attached to {site}: {files}",
  "browser.upload.some": "Attached {n} of {total} to {site}: {files}. Not attached: {missing}.",
  "browser.upload.outside": "Not attached: {files} is outside the folders {name} may use.",
  "browser.upload.notFile": "Not attached: that is not a file.",
  "browser.upload.murage": "Murage's own data, keys and sign-in files are never attached.",
  "browser.upload.extension": "I can't attach files through the Chrome extension yet. Attach them on the page yourself, or switch me to My Chrome in my Browser tab.",
} as const;
/** The English of every line, mirrored by the locale packs. */
export const BROWSER_NOTE_ENGLISH: Readonly<Record<BrowserNoteKey, string>> = SAID;
export type BrowserNoteKey = keyof typeof SAID;

const REFUSED: Readonly<Record<Exclude<UploadRefusal, "other">, BrowserNoteKey>> = { outside: "browser.upload.outside", not_file: "browser.upload.notFile", murage: "browser.upload.murage", extension: "browser.upload.extension" };
/** The upload tool's facts from the read-back: a file counts as held by its name and its size, so one the page swapped or shrank is not
 *  "attached". Nothing to say when the page holds anything that was not handed over. */
export function uploadFacts(site: string, asked: readonly { name: string; size: number }[], now: readonly { name: string; size: number }[]): UploadFacts | undefined {
  const left = [...asked];
  for (const file of now) { const at = left.findIndex(item => item.name === file.name && item.size === file.size); if (at < 0) return undefined; left.splice(at, 1); }
  return { site, asked: asked.map(file => file.name), held: now.map(file => file.name) };
}
const names = (value: unknown): string[] | undefined => Array.isArray(value) && value.length <= 20 && value.every(item => typeof item === "string") ? value as string[] : undefined;
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim().slice(0, 120);

/** The line for a note, or nothing when Murage has nothing true to say: "Attached" only with a site and names read back from the page. */
export function browserNoteLine(note: BrowserNote, botName: string): { key: BrowserNoteKey; vars: Record<string, string> } | undefined {
  if (note.kind === "screen") return { key: "browser.screen.takeover", vars: {} };
  if (note.kind === "screen_never") return { key: "browser.screen.off", vars: {} };
  if (note.held.length) {
    if (!note.site) return undefined;
    const left = [...note.held], missing = note.asked.filter(file => { const at = left.indexOf(file); if (at >= 0) left.splice(at, 1); return at < 0; });
    // A page that holds something else than what was asked for is not described as done.
    if (left.length || note.held.length + missing.length !== note.asked.length) return undefined;
    const vars = { site: note.site, files: note.held.join(", ") };
    return missing.length ? { key: "browser.upload.some", vars: { ...vars, n: String(note.held.length), total: String(note.asked.length), missing: missing.join(", ") } } : { key: "browser.upload.attached", vars };
  }
  return note.code && note.code !== "other" ? { key: REFUSED[note.code], vars: note.code === "outside" ? { files: note.asked.join(", "), name: botName } : {} } : undefined;
}

export function browserNoteActivityName(note: BrowserNote): string {
  return `${PREFIX} ${JSON.stringify(note.kind === "upload" ? { ...note, ...(note.site ? { site: oneLine(note.site) } : {}), asked: note.asked.map(oneLine), held: note.held.map(oneLine) } : note)}`;
}

type NoteRow = { murageLine?: unknown; tool?: { name: string }; from?: { botId: string } };
/** The note a row carries. Only a row Murage wrote itself: an engine names a tool row after the command it runs, so a name proves nothing. */
export function readBrowserNote(row: NoteRow | undefined | null): BrowserNote | undefined {
  const name = row?.tool?.name;
  if (row?.murageLine !== true || typeof name !== "string" || !name.startsWith(PREFIX)) return undefined;
  let value: { kind?: unknown; site?: unknown; asked?: unknown; held?: unknown; code?: unknown };
  try { value = JSON.parse(name.slice(PREFIX.length)); } catch { return undefined; }
  if (value?.kind === "screen" || value?.kind === "screen_never") return { kind: value.kind };
  const asked = names(value?.asked), held = names(value?.held);
  if (value?.kind !== "upload" || !asked || !held) return undefined;
  const code = typeof value.code === "string" && (value.code === "other" || Object.hasOwn(REFUSED, value.code)) ? value.code as UploadRefusal : undefined;
  return { kind: "upload", asked, held, ...(typeof value.site === "string" ? { site: value.site } : {}), ...(code ? { code } : {}) };
}

/** The plain sentence where there is no renderer locale (the Markdown export, the task timeline). */
export function browserNoteDisplayName(row: NoteRow | undefined | null, botName: string): string | undefined {
  const note = readBrowserNote(row), line = note && browserNoteLine(note, botName);
  return line && SAID[line.key].replace(/\{(\w+)\}/gu, (_, slot: string) => line.vars[slot] ?? "");
}
/** Whether `row` already says this of the same bot: in a room each bot says it for itself. */
export const sameBrowserNote = (row: NoteRow, next: NoteRow, botName: string): boolean =>
  row.from?.botId === next.from?.botId && browserNoteDisplayName(row, botName) === browserNoteDisplayName(next, botName);

/** The title of the owner's card for an upload (U1): the files by name and where they go. */
export function uploadCardTitle(botName: string, files: readonly string[], site: string): string {
  return `${botName} wants to attach ${files.length === 1 ? "a file" : `${files.length} files`} to ${site}: ${files.map(oneLine).join(", ")}`;
}
