// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "New chat": pick any bot and a fresh conversation with it opens, without finding the bot in the list first.
// Idea from OpenMaus (Apache-2.0, SidebarNewChatPanel.tsx). The list is the Chief first, then recent bots; arrow keys and
// Enter work from the filter box.
import { imeComposing } from "@/lib/composer-enter";
import { useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";

import { BotAvatar } from "@/components/Avatar";
import { Field } from "./ui/Field";
import "./ui/look-more.css";
import { canHandleLayerEscape } from "@/lib/focus-trap";
import { t } from "@/lib/i18n";
import { newChatBots } from "@/lib/new-chat-bots";
import type { Bot } from "@/state/store";

export function SidebarNewChatPanel({ bots, onPick, onClose }: { bots: readonly Bot[]; onPick: (bot: Bot) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => newChatBots(bots, query), [bots, query]);
  const at = Math.min(cursor, Math.max(rows.length - 1, 0));
  const move = (next: number) => {
    const clamped = Math.max(0, Math.min(rows.length - 1, next));
    setCursor(clamped);
    listRef.current?.querySelectorAll<HTMLElement>("[data-new-chat-row]")[clamped]?.scrollIntoView({ block: "nearest" });
  };
  return (
    <div data-testid="new-chat-panel" className="p-1.5">
      <Field
        icon={Search}
        label={t("nav.newChatAria")}
        className="mb-1.5 max-[519px]:h-11"
        autoFocus
        value={query}
        onChange={(event) => { setQuery(event.target.value); setCursor(0); }}
        onKeyDown={(event) => {
          if (imeComposing(event.nativeEvent)) return;
          if (event.key === "ArrowDown") { event.preventDefault(); move(at + 1); }
          else if (event.key === "ArrowUp") { event.preventDefault(); move(at - 1); }
          else if (event.key === "Enter" && rows[at]) { event.preventDefault(); onPick(rows[at]!); }
          // Astra r3 High 2: an open layer above (the empty palette among them) keeps its Esc.
          else if (event.key === "Escape" && canHandleLayerEscape(null, event.nativeEvent)) { event.stopPropagation(); onClose(); }
        }}
        placeholder={t("nav.newChatFilter")}
        role="combobox"
        aria-expanded="true"
        aria-controls="new-chat-list"
        aria-activedescendant={rows[at] ? `new-chat-${rows[at]!.id}` : undefined}
      />
      <div ref={listRef} id="new-chat-list" role="listbox" aria-label={t("nav.newChatAria")} className="max-h-72 overflow-y-auto">
        {rows.length === 0 && <p className="lk-meta px-2.5 py-2">{t("nav.newChatNone")}</p>}
        {rows.map((bot, index) => (
          <button
            key={bot.id}
            id={`new-chat-${bot.id}`}
            role="option"
            aria-selected={index === at}
            tabIndex={-1}
            type="button"
            data-new-chat-row
            onClick={() => onPick(bot)}
            onMouseMove={() => setCursor(index)}
            className="lk-menu-row aria-selected:bg-(--sel) aria-selected:[box-shadow:inset_0_0_0_1px_var(--sel-line)] max-[519px]:min-h-11"
          >
            <BotAvatar bot={bot} size={28} />
            <span className="lk-menu-label min-w-0 truncate">{bot.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
