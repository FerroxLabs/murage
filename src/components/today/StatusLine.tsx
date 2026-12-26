// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's status chips (lane L2A; the one look 1.0.27). A chip with something to open is a button; the rest are plain
// words. The dot repeats what the words say, so it is hidden from readers. On a phone the chips stay on one line and
// scroll sideways.
import { t } from "@/lib/i18n";
import type { TodayTag } from "@/components/shell/shell-contract";
import { Dot } from "@/components/ui/Badge";
import "@/components/ui/look.css";

const TONE = { ok: "ok", warn: "warn", bad: "bad", info: "accent", neutral: undefined } as const;

export function StatusLine({ tags }: { tags: readonly TodayTag[] }) {
  if (tags.length === 0) return null;
  return (
    <ul aria-label={t("ux.l2a.today.statusLabel")} className="lk-chips no-scrollbar-phone" data-today-status>
      {tags.map((tag) => {
        const inner = <><Dot tone={TONE[tag.tone]} /><span>{tag.text}</span></>;
        return (
          <li key={tag.key} data-tag={tag.key} data-tone={tag.tone}>
            {tag.onClick ? <button type="button" className="lk-chip" onClick={tag.onClick}>{inner}</button> : <span className="lk-chip" data-plain="">{inner}</span>}
          </li>
        );
      })}
    </ul>
  );
}
