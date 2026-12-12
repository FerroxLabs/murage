// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// 1.0.26 projects D9: "Suggested next · <bot>" above the composer, 2-4 chips
// from GET /api/threads/:id/suggested-next (a local rule, no model call). A
// chip is sent only by the owner's tap, through the composer's own send.
import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { api } from "@/state/store";

interface Suggested { messageId?: string; suggestions: string[] }

/** The steps for the newest settled reply; none while a turn runs. Asked again whenever the newest row or the answering bot's
 * setting changes; what was shown is dropped at once, so an opt-out never leaves a chip to tap. */
export function useSuggestedNext(threadId: string, newestId: string | undefined, busy: boolean, setting?: boolean): string[] {
  const [got, setGot] = useState<Suggested | null>(null);
  useEffect(() => {
    setGot(null);
    // an owner's "off" is final here: no new ask (it could reach the server before the setting's PATCH lands), and the cleanup drops any answer in flight
    if (!threadId || !newestId || busy || setting === false) return;
    let live = true;
    api(`/api/threads/${encodeURIComponent(threadId)}/suggested-next`)
      .then((body: Suggested) => { if (live) setGot(body); })
      .catch(() => { /* no chips is a fine answer */ });
    return () => { live = false; };
  }, [threadId, newestId, busy, setting]);
  return got && got.messageId === newestId ? got.suggestions : [];
}

export function SuggestedNext({ botName, steps, disabled, onPick }: { botName: string; steps: string[]; disabled?: boolean; onPick: (step: string) => void }) {
  if (!steps.length) return null;
  return (
    <div data-suggested-next className="pointer-events-auto mb-2">
      <div className="mb-1 text-[11px] text-ink-secondary">{t("ux.projsuggest.head", { bot: botName })}</div>
      <div className="flex flex-wrap gap-1.5">
        {steps.map(step => (
          <button key={step} type="button" disabled={disabled} onClick={() => onPick(step)}
            className="rounded-full border border-dashed border-hairline px-2.5 py-1 text-[12px] text-ink-secondary hover:border-accent hover:text-ink disabled:opacity-50">
            {step}
          </button>
        ))}
      </div>
    </div>
  );
}
