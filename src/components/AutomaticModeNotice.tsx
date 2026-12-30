// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F33 (Sean 2026-11-27): the one screen a fresh install shows about Full access. The server marks it pending only on a fresh
// install (server/automatic-default.ts); an upgraded install never has the mark, so it never sees this. Got it answers it for good,
// across restarts and updates.
import { t } from "@/lib/i18n";
import { en } from "@/locales";
import { useState } from "react";
import { api, useStore } from "@/state/store";
import { useDesktopSurface } from "@/lib/use-surface";

const articleKeys = ["automaticNotice.intro", "automaticNotice.question", "automaticNotice.choose", "automaticNotice.levels"] as const;
const exampleKeys = ["automaticNotice.wipe", "automaticNotice.payments", "automaticNotice.messages", "automaticNotice.posts"] as const;

export const AUTOMATIC_ALWAYS_ASKS: readonly string[] = exampleKeys.map(key => en[key]);
export const AUTOMATIC_NOTICE_LEAD = en["automaticNotice.lead"];
export const AUTOMATIC_NOTICE_BODY = en["automaticNotice.body"];
export const AUTOMATIC_HELP_ARTICLE: readonly string[] = articleKeys.map(key => en[key]);

/** Only a pending mark on the desktop shows it; the phone and an upgraded install never do. */
export const automaticNoticePending = (config: { automaticNotice?: { pending: boolean } } | null | undefined): boolean =>
  config?.automaticNotice?.pending === true;

/** Inline above the message box (Composer.tsx), never a modal. Learn more only opens the article; Got it is the one answer, and
 * it closes the card only once the server has stored it, so the mark is never left pending behind a closed card. `held`: the
 * first start is asking something in this chat, and on a phone this card lay over its buttons; it waits, still pending. */
export function AutomaticModeNotice({ held = false }: { held?: boolean }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [article, setArticle] = useState(false);
  const [saving, setSaving] = useState(false);
  if (held || desktop !== true || !automaticNoticePending(state.config)) return null;
  const gotIt = async () => {
    setSaving(true);
    try {
      await api("/api/automatic-notice", { method: "POST", body: JSON.stringify({ acknowledged: true }) });
      dispatch({ type: "automaticNoticeAnswered" });
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div role="region" aria-label={t("slik.levelFull")} data-automatic-notice
      className="pointer-events-auto mb-2 w-full rounded-xl border border-hairline/60 bg-card px-4 py-3 text-[13px] text-ink-secondary">
      <p><strong className="font-semibold text-ink">{t("automaticNotice.lead")}</strong> {t("automaticNotice.body")}{" "}
        <a href="#automatic-help" aria-expanded={article} aria-controls="automatic-help" onClick={(event) => { event.preventDefault(); setArticle((open) => !open); }}
          className="text-ink underline underline-offset-2 hover:text-accent">{t("automaticNotice.more")}</a>
      </p>
      {article && (
        <div id="automatic-help" data-automatic-help className="mt-2 rounded-lg bg-inset px-3 py-2">
          {articleKeys.map((line, index) => (
            <div key={line}>
              <p className="mt-1">{t(line)}</p>
              {index === 1 && <ul className="mt-1 list-disc pl-5">{exampleKeys.map((item) => <li key={item}>{t(item)}</li>)}</ul>}
            </div>
          ))}
        </div>
      )}
      <button type="button" disabled={saving} onClick={() => void gotIt()}
        className="mt-2 rounded-md bg-control px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-inset disabled:opacity-60">{t("automaticNotice.done")}</button>
    </div>
  );
}
