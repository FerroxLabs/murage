// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FuigoOmissions } from "../../shared/message-visibility";
import { t } from "@/lib/i18n";
import { servedModelLine, type ServedModel } from "@/lib/served-model";
import { useKnownModels } from "@/lib/use-known-models";

/** Engine notices stay outside the answer text. */
export function ServedModelNote({ served, omissions }: { served?: ServedModel | null; omissions: FuigoOmissions }) {
  useKnownModels();
  const line = servedModelLine(served);
  const { questionImagesLeftOut, historyLeftOut, unansweredMessageLeftOut } = omissions;
  return <>
    {questionImagesLeftOut && <p className="mt-1 text-xs text-ink-secondary">{t("chat.questionImagesLeftOut")}</p>}
    {(historyLeftOut || unansweredMessageLeftOut) && <p className="mt-1 text-xs text-ink-secondary">
      {historyLeftOut && unansweredMessageLeftOut ? t("chat.historyAndMessageLeftOut")
        : historyLeftOut ? t("chat.historyLeftOut") : t("chat.unansweredMessageLeftOut")}
    </p>}
    {line && <div className="mt-1 text-[11px] text-ink-secondary/70" data-testid="served-model-note">{line}</div>}
  </>;
}
