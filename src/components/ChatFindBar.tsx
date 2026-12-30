import { useChatResource, type HitsPage } from "@/lib/chat-previews";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { landOnSearchHit } from "@/lib/focus-message";
import { imeComposing } from "@/lib/composer-enter";
import { t } from "@/lib/i18n";
import { IconButton } from "./ui/Button";
import { useStore } from "@/state/store";

const EMPTY_HITS: import("@/lib/search-hit").SearchHit[] = [];

export function ChatFindBar({ threadId, onClose, onFocus }: { threadId: string; onClose: () => void; onFocus?: () => void }) {
  const { state, dispatch } = useStore();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");

  const [index, setIndex] = useState(0);
  const trimmed = query.trim();
  const resource = useChatResource<HitsPage>(trimmed ? `/api/search?q=${encodeURIComponent(trimmed)}&limit=100&threadId=${encodeURIComponent(threadId)}` : null, undefined, 180);
  const hits = resource.eligible ? resource.data?.hits ?? EMPTY_HITS : EMPTY_HITS;
  const loading = !!trimmed && resource.loading;

  useEffect(() => {
    if (resource.error) {
      dispatch({ type: "error", message: resource.error instanceof Error ? resource.error.message : "Search failed" });
    }
  }, [dispatch, resource.error]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const land = (next: number) => {
    const hit = hits[next];
    if (!hit) return;
    setIndex(next);
    void landOnSearchHit(hit, state, dispatch, resource.listGen).catch((error) =>
      dispatch({ type: "error", message: error instanceof Error ? error.message : "That message is unavailable" }),
    );
  };
  const move = (delta: number) => {
    if (!hits.length) return;
    land((index + delta + hits.length) % hits.length);
  };

  // Jump to the first match as soon as a new result set arrives.
  useEffect(() => {
    if (hits[0]) land(0);
    // `land` intentionally reads the state that produced this result set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits]);

  return (
    <div className="@container/find flex shrink-0 justify-end px-3 pt-2 [anchor-name:--chat-find]" onFocus={onFocus}>
      <div className="flex max-w-full items-center gap-1 rounded-xl border border-(--lk-line) bg-card p-1.5 shadow-sm @max-[380px]/find:w-full @max-[380px]/find:flex-wrap">
        <label className="lk-field h-8 w-[240px] max-[520px]:h-11 @max-[380px]/find:flex-1">
          <Search aria-hidden="true" className="lk-ico" />
          <input dir="auto" aria-label={t("chatFind.label")}
            data-chat-find
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (imeComposing(event.nativeEvent)) return;
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              } else if (event.key === "Enter") {
                event.preventDefault();
                move(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder={t("chatFind.label")}
          />
        </label>
        <span role="status" className="min-w-[58px] text-right text-[12.5px] tabular-nums text-ink-secondary @max-[380px]/find:order-last @max-[380px]/find:basis-full @max-[380px]/find:empty:hidden">
          {loading ? t("chatFind.searching") : resource.error ? "" : query.trim() ? (hits.length ? t("chatFind.position", { index: index + 1, count: hits.length }) : t("chatFind.none")) : ""}
        </span>
        <IconButton icon={ChevronUp} name={t("chatFind.previous")} onClick={() => move(-1)} disabled={!hits.length} />
        <IconButton icon={ChevronDown} name={t("chatFind.next")} onClick={() => move(1)} disabled={!hits.length} />
        <IconButton icon={X} name={t("chatFind.close")} onClick={onClose} />
      </div>
    </div>
  );
}
