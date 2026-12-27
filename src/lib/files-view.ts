// Files view helpers (R3-T2). The Workspace view shows a bot's files as they
// are right now; Saved versions shows verified copies that never change.
// Kept free of React and the DOM so the node renderer suite can test them.
import type { Artifact, ArtifactKind } from "../../shared/artifacts";
import {
  WORKSPACE_FILES_ROUTES,
  type WorkspaceEntry, type WorkspaceRootState, type WorkspaceSaveVersionResponse, type WorkspaceScopeRef,
} from "../../shared/workspace-files";
import { localeCode, t } from "@/lib/i18n";
import { findTask } from "@/lib/task-window";
import { runNativeAction } from "@/lib/native-action-error";
import type { LocaleKey } from "@/locales";

export type ApiCall = (path: string, init?: RequestInit) => Promise<unknown>;

/** Query URL for one workspace route. The client names a scope only, never
 * a root; undefined extras are left out. */
export function workspaceUrl(route: string, scope: WorkspaceScopeRef, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams({ botId: scope.botId, threadId: scope.threadId });
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) params.set(key, value);
  return `${route}?${params}`;
}

export interface WorkspaceCrumb { label: string; path: string }
export function workspaceCrumbs(directory: string, rootLabel: string): WorkspaceCrumb[] {
  const crumbs: WorkspaceCrumb[] = [{ label: rootLabel, path: "" }];
  let path = "";
  for (const part of directory ? directory.split("/") : []) { path = path ? `${path}/${part}` : part; crumbs.push({ label: part, path }); }
  return crumbs;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.trunc(bytes || 0))} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

// Kind words for a file row. A known ending gets a plain word; anything else is a file, never a guess.
const ENTRY_KINDS: ReadonlyArray<readonly [string, string]> = [
  ["document", "md markdown doc docx odt rtf pages"], ["pdf", "pdf"], ["webPage", "html htm"], ["picture", "png jpg jpeg gif webp bmp tif tiff svg"],
  ["spreadsheet", "csv tsv xls xlsx ods numbers"], ["presentation", "ppt pptx odp"], ["sound", "mp3 wav ogg m4a flac aac"], ["video", "mp4 webm mov mkv avi"],
  ["archive", "zip gz tgz tar bz2 xz 7z rar"], ["text", "txt log"], ["code", "js mjs cjs ts tsx jsx py rb go rs java c h cpp cs php swift kt sh ps1 sql css json yaml yml toml xml"],
];
export function entryKindKey(entry: WorkspaceEntry): LocaleKey {
  if (entry.kind === "directory") return "filesWorkspace.folder";
  const ending = /\.([^.]+)$/.exec(entry.name)?.[1]?.toLowerCase() ?? "";
  const kind = ENTRY_KINDS.find(([, endings]) => endings.split(" ").includes(ending))?.[0] ?? "file";
  return `workspacePane.kind.${kind}` as LocaleKey;
}

/** A name in two parts, so a narrow row can cut the middle and keep the start and the ending. The parts always join back to
 * the name, and a cut never falls inside a character. Only a name that fits the narrowest row in any script is one part: how
 * wide a longer one draws is the row's to find out. */
export function splitFileName(name: string): [start: string, end: string] {
  const characters = [...new Intl.Segmenter().segment(name)].map(part => part.segment);
  if (characters.length <= 12) return [name, ""];
  const ending = /\.[^.\s]{1,10}$/.exec(name)?.[0];
  const keep = ending ? [...new Intl.Segmenter().segment(ending)].length + 5 : 8;
  return [characters.slice(0, -keep).join(""), characters.slice(-keep).join("")];
}

/** About how many "0" widths the ending takes, so the start knows what to leave free: CJK, full-width, emoji and the widest
 * Latin capitals take two. */
export function endingColumns(end: string): number {
  return [...end].reduce((width, character) => width + (/[MW@%\u1100-\u115f\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]|\p{Extended_Pictographic}/u.test(character) ? 2 : 1), 0);
}

/** The time for a file changed today, otherwise the day, with the year when it is not this one. */
export function formatFileWhen(at: number, now = Date.now()): string {
  const date = new Date(at), today = new Date(now);
  const options: Intl.DateTimeFormatOptions = date.toDateString() === today.toDateString()
    ? { hour: "numeric", minute: "2-digit" }
    : { day: "numeric", month: "short", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) };
  return date.toLocaleString(localeCode(), options);
}

export const isHtmlPath = (relativePath: string) => /\.html?$/i.test(relativePath);

/** Only a regular, singly linked file the server issued a revision for can be
 * viewed or saved. Links, hard links and special files cannot. */
export function canSaveEntry(entry: WorkspaceEntry): boolean {
  return entry.kind === "file" && entry.state === "local" && typeof entry.revision === "string";
}

export function entryNotice(entry: WorkspaceEntry): LocaleKey | undefined {
  if (entry.kind === "link") return "filesWorkspace.entry.link";
  if (entry.state === "missing") return "filesWorkspace.entry.missing";
  if (entry.state === "unsupported") return entry.kind === "file" ? "filesWorkspace.entry.unsupportedFile" : "filesWorkspace.entry.unsupported";
  if (entry.kind === "other") return "filesWorkspace.entry.other";
  return undefined;
}

/** Legacy (cwd null) and remote conversations answer a state, never a listing
 * of HOME or a path on another computer. */
export function rootStateNotice(state: WorkspaceRootState): LocaleKey | undefined {
  if (state === "no-dedicated-workspace") return "filesWorkspace.state.legacy";
  if (state === "remote") return "filesWorkspace.state.remote";
  if (state === "unavailable") return "filesWorkspace.state.unavailable";
  return undefined;
}

/** Native open/reveal of one live workspace file (F4-T5). The renderer
 * names the conversation and the entry's relative path only; the Electron
 * main process authorizes the file through the server, applies the extension
 * allowlist, warns before a browser opens HTML/SVG, and revalidates the path
 * immediately before the OS call. Absent outside the desktop shell. */
export type WorkspaceNativeAction = (scope: WorkspaceScopeRef, entry: WorkspaceEntry, action: "open" | "reveal") => Promise<void>;

export function workspaceNativeAction(): WorkspaceNativeAction | undefined {
  const bridge = typeof window === "undefined" ? undefined : window.muragebox;
  if (typeof bridge?.workspaceFileAction !== "function") return undefined;
  const act = bridge.workspaceFileAction;
  return (scope, entry, action) => {
    if (!canSaveEntry(entry)) return Promise.reject(new Error(t("filesWorkspace.nativeUnavailable")));
    return runNativeAction(() => act({ botId: scope.botId, threadId: scope.threadId }, entry.relativePath, action), t("filesWorkspace.nativeError"));
  };
}

export interface SavedVersionResult { artifact: Artifact; pinnedRevision: boolean }

/** Save the exact revision the owner picked (F4-T1 `save-version`). Only when
 * that route is absent from this build (501) does it fall back to the
 * existing exact-path registration, which re-verifies the file on the server
 * but cannot pin the listed revision. A conflict, or any other refusal, is
 * surfaced as is and never retried another way. */
export async function saveWorkspaceVersion(call: ApiCall, scope: WorkspaceScopeRef, entry: WorkspaceEntry): Promise<SavedVersionResult> {
  if (!canSaveEntry(entry)) throw new Error(t("filesWorkspace.saveUnavailable"));
  const exactScope = { botId: scope.botId, threadId: scope.threadId };
  try {
    const response = await call(WORKSPACE_FILES_ROUTES.saveVersion, {
      method: "POST", body: JSON.stringify({ scope: exactScope, relativePath: entry.relativePath, revision: entry.revision }),
    }) as WorkspaceSaveVersionResponse;
    return { artifact: response.artifact, pinnedRevision: true };
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status !== 501) throw error;
  }
  const response = await call("/api/artifacts/register", {
    method: "POST", body: JSON.stringify({ ...exactScope, relativePath: entry.relativePath }),
  }) as { artifact: Artifact };
  return { artifact: response.artifact, pinnedRevision: false };
}

export interface SavedFilters { botId: string; threadId: string; kind: ArtifactKind | ""; since: string; until: string; query: string }
export const NO_SAVED_FILTERS: SavedFilters = { botId: "", threadId: "", kind: "", since: "", until: "", query: "" };

const KIND_LABEL: Record<ArtifactKind, LocaleKey> = {
  html: "filesWorkspace.kind.html", text: "filesWorkspace.kind.text", image: "filesWorkspace.kind.image", other: "filesWorkspace.kind.other",
};

export interface FilterBot { id: string; name: string; tasks?: { threadId: string; title: string }[]; extraTasks?: { threadId: string; title: string }[] }

/** Human labels for every saved-version filter currently narrowing the list,
 * so an empty result can never hide why it is empty. */
export function activeSavedFilters(filters: SavedFilters, bots: FilterBot[]): string[] {
  const bot = bots.find(item => item.id === filters.botId), labels: string[] = [];
  if (filters.botId) labels.push(t("filesWorkspace.filter.bot", { value: bot?.name ?? filters.botId }));
  if (filters.threadId) labels.push(t("filesWorkspace.filter.task", { value: findTask(bot, filters.threadId)?.title ?? t("filesWorkspace.currentTask") }));
  if (filters.kind) labels.push(t("filesWorkspace.filter.type", { value: t(KIND_LABEL[filters.kind]) }));
  if (filters.since) labels.push(t("filesWorkspace.filter.since", { value: filters.since }));
  if (filters.until) labels.push(t("filesWorkspace.filter.until", { value: filters.until }));
  if (filters.query) labels.push(t("filesWorkspace.filter.name", { value: filters.query }));
  return labels;
}
