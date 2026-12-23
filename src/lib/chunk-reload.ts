// A lazy chunk that 404s because the computer updated Murage while this page
// stayed open. Vite reports it as `vite:preloadError` on window; one reload
// fetches the new shell and its new chunk names.
//
// ONE reload. The stamp lives in sessionStorage, and a failure within the
// window after it is left to throw — a chunk that is broken for real must
// reach RootErrorBoundary, not spin the page. No storage, no reload, for
// the same reason.

import { hasPendingDrafts, persistPendingDrafts } from "./drafts";
import { readOnline } from "./first-run";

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

export function installChunkReload(deps: ChunkReloadDeps): () => void {
  const reload = (event: Event, missingChatChunk = false) => {
    if (!readOnline()) return;
    try {
      const store = deps.storage();
      const now = deps.now();
      if (!store || !shouldReloadForChunk(store.getItem(CHUNK_RELOAD_KEY), now)) return;
      store.setItem(CHUNK_RELOAD_KEY, String(now));
      const chat = missingChatChunk ? readOpenChat?.() : undefined;
      if (chat) store.setItem(chatKey(chat.workspace), chat.id);
    } catch {
      return;
    }
    event.preventDefault();
    deps.reload();
  };
  const onPreloadError = (event: Event) => {
    // Let Vite reject into the card boundary while offline or on an unproven network failure.
    const { retryInChat, missingChatChunk } = event as Event & { retryInChat?: boolean; missingChatChunk?: boolean };
    if (retryInChat) return;
    if (missingChatChunk) {
      void persistPendingDrafts().then(() => {
        if (!hasPendingDrafts()) reload(event, true);
      }, () => {});
    } else {
      reload(event);
    }
  };
  deps.target.addEventListener("vite:preloadError", onPreloadError);
  return () => deps.target.removeEventListener("vite:preloadError", onPreloadError);
}

export function browserChunkReloadDeps(): ChunkReloadDeps {
  return {
    target: window,
    storage: () => sessionStorage,
    reload: () => window.location.reload(),
    now: () => Date.now(),
  };
}
