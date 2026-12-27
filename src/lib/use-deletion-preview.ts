// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { api } from "@/state/store";

type DeletionCounts = { savedFiles: number; messages: number | null; engines: string[] };
type DeletionEmail = { address: string; confirm?: string };
/** How long a Delete waits for its preview before it goes ahead without the email line. */
export const DELETION_PREVIEW_WAIT_MS = 3000;

type PreviewSnap = { key: string; counts: DeletionCounts | null; email: DeletionEmail | null; ready: boolean };
const NO_PREVIEW: PreviewSnap = { key: "", counts: null, email: null, ready: false };

/** The preview of a Delete: counts, plus the bot's email address when it has one. `ready` is true once the preview answered or
 * DELETION_PREVIEW_WAIT_MS passed; an answer after that never adds an address or a token. The result is stored with the query it
 * answered, and read only while the query is the same: asked about another target, it is empty and not ready at once. */
export function useDeletionPreview(preview: { botId?: string; groupId?: string; threadId?: string } | undefined): { counts: DeletionCounts | null; email: DeletionEmail | null; ready: boolean } {
  const query = preview ? new URLSearchParams(Object.entries(preview).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString() : "";
  const [snap, setSnap] = useState<PreviewSnap>({ ...NO_PREVIEW, key: query });
  // Render-time adjustment: a new query (including a return to an earlier one) drops the stored answer before anything is shown.
  if (snap.key !== query) setSnap({ ...NO_PREVIEW, key: query });
  useEffect(() => {
    if (!query) return;
    let live = true;
    let waiting = true;
    const update = (patch: Partial<PreviewSnap>) => setSnap((prev) => ({ ...(prev.key === query ? prev : { ...NO_PREVIEW, key: query }), ...patch }));
    const timer = setTimeout(() => { waiting = false; if (live) update({ ready: true }); }, DELETION_PREVIEW_WAIT_MS);
    api(`/api/deletion-preview?${query}`).then((body: { savedFiles?: unknown; messages?: unknown; engines?: unknown; email?: unknown }) => {
      if (!live) return;
      const patch: Partial<PreviewSnap> = {};
      if (typeof body?.savedFiles === "number") patch.counts = { savedFiles: body.savedFiles, messages: typeof body.messages === "number" ? body.messages : null, engines: Array.isArray(body.engines) ? body.engines.filter((item): item is string => typeof item === "string") : [] };
      const found = body?.email as { address?: unknown; confirm?: unknown } | null | undefined;
      if (waiting && typeof found?.address === "string" && found.address) patch.email = { address: found.address, ...(typeof found.confirm === "string" ? { confirm: found.confirm } : {}) };
      if (waiting) { waiting = false; clearTimeout(timer); patch.ready = true; }
      update(patch);
    }).catch(() => {
      if (waiting) { waiting = false; clearTimeout(timer); if (live) update({ ready: true }); }
    });
    return () => { live = false; clearTimeout(timer); };
  }, [query]);
  if (!query) return { counts: null, email: null, ready: true };
  return snap.key === query ? { counts: snap.counts, email: snap.email, ready: snap.ready } : { counts: null, email: null, ready: false };
}

/** How many messages and saved files a Delete takes with it; null until known. */
export function useDeletionCounts(preview: { botId?: string; groupId?: string; threadId?: string } | undefined): DeletionCounts | null {
  return useDeletionPreview(preview).counts;
}
