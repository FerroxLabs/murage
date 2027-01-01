// A lazy chunk that 404s because the computer updated Murage while this page
// stayed open. Vite reports it as `vite:preloadError` on window; one reload
// fetches the new shell and its new chunk names.
//
// ONE reload. The stamp lives in sessionStorage, and a failure within the
// window after it is left to throw — a chunk that is broken for real must
// reach its error boundary, not spin the page. No storage, no reload, for
// the same reason.

import { currentCall } from "./call";
import { anyComposerUploadsPending } from "./composer-uploads";
import { getDictationState } from "./dictation-session";
import { hasPendingDrafts, hasUnstoredFailedSends, persistPendingDrafts } from "./drafts";
import { editDraftStore } from "./edit-drafts";
import { readOnline } from "./first-run";
import { desktopCallerHeaders, desktopSurfaceSecret } from "./live-events";
import { hasSettingsDrafts, settingsDrafts } from "./settings-drafts";

export const CHUNK_RELOAD_KEY = "murage-chunk-reload-at";
export const CHUNK_RELOAD_WINDOW_MS = 60_000;

const chatKey = (workspace: string) => "murage-chunk-reload-chat:" + workspace;
let readOpenChat: (() => { workspace: string; id: string } | undefined) | undefined;

export function watchChunkReloadChat(read: NonNullable<typeof readOpenChat>): () => void {
  readOpenChat = read;
  return () => { if (readOpenChat === read) readOpenChat = undefined; };
}

export function takeChunkReloadChat(workspace: string): string | undefined {
  try {
    const key = chatKey(workspace);
    const id = sessionStorage.getItem(key);
    if (id) sessionStorage.removeItem(key);
    return id || undefined;
  } catch {
    return undefined;
  }
}

export interface ChunkReloadDeps {
  target: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  storage: () => Pick<Storage, "getItem" | "setItem"> | undefined;
  reload: () => void;
  now: () => number;
}

export function shouldReloadForChunk(lastAt: string | null, now: number): boolean {
  if (!lastAt) return true;
  const last = Number(lastAt);
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= CHUNK_RELOAD_WINDOW_MS;
}

// The browser door admits config but not health. Locally, health works even
// after an update has replaced the desktop proof held by this document.
async function murageAnswers(): Promise<boolean> {
  const local = !!desktopSurfaceSecret();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const response = await fetch(local ? "/api/health" : "/api/config", {
      headers: desktopCallerHeaders(), mode: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal,
    });
    if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json")) return false;
    const body = await response.json();
    return local ? body?.app === "murage"
      : (body?.surface === "remote" || body?.surface === "desktop") && typeof body.composio?.configured === "boolean";
  } finally {
    clearTimeout(timer);
  }
}

// A reload replaces every chat, including work started while the computer was answering.
function hasUnsentWork(): boolean {
  return hasPendingDrafts() || anyComposerUploadsPending() || hasUnstoredFailedSends()
    || editDraftStore.some(drafts => Object.keys(drafts).length > 0) || settingsDrafts.anyUnsaved() || hasSettingsDrafts()
    || getDictationState().kind !== "idle" || currentCall() !== null;
}

const reloadPage = () => window.location.reload();
let checking = false;

export async function reloadForChunk(reload = reloadPage, automatic?: ChunkReloadDeps): Promise<void> {
  if (checking || !readOnline()) return;
  checking = true;
  try {
    const store = automatic?.storage();
    if (automatic && (!store || !shouldReloadForChunk(store.getItem(CHUNK_RELOAD_KEY), automatic.now()))) return;
    await persistPendingDrafts();
    if (!await murageAnswers()) return;
    if (!readOnline() || hasUnsentWork()) return;
    const chat = readOpenChat?.();
    if (chat) (store ?? sessionStorage).setItem(chatKey(chat.workspace), chat.id);
    if (automatic) store?.setItem(CHUNK_RELOAD_KEY, String(automatic.now()));
    reload();
  } catch {
    // A failed request or save leaves the working page and its retry intact.
  } finally {
    checking = false;
  }
}

export function installChunkReload(deps: ChunkReloadDeps): () => void {
  const onPreloadError = (event: Event) => {
    // Vite checks preventDefault synchronously. Let the boundary draw while we check.
    if (!(event as Event & { retryInChat?: boolean }).retryInChat) return reloadForChunk(deps.reload, deps);
  };
  deps.target.addEventListener("vite:preloadError", onPreloadError);
  return () => deps.target.removeEventListener("vite:preloadError", onPreloadError);
}

export function browserChunkReloadDeps(): ChunkReloadDeps {
  return {
    target: window,
    storage: () => sessionStorage,
    reload: reloadPage,
    now: () => Date.now(),
  };
}
