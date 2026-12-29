import "@/lib/face-g5-words";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { t } from "@/lib/i18n";
import { useChatResource, type HitsPage } from "@/lib/chat-previews";
// Message hits under the sidebar's search box. The box already filters bots
// by name; from MIN_QUERY characters on it also asks the server for messages
// across every bot task and room, and a click lands on the message — right
// bot, right task, right branch — rather than just opening the chat.
import { openFiles } from "@/lib/open-files";
import { useDesktopSurface } from "@/lib/use-surface";
import { useEffect } from "react";
import { GitBranch, Loader2, Wrench } from "lucide-react";
import { useStore, formatTime } from "@/state/store";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { SearchMatch } from "./ui/Field";
import { Notice } from "./ui/Notice";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { cn } from "@/lib/cn";
import { MIN_QUERY, type SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { FOLDER_TRUST_PROCESS_NAME } from "../../shared/folder-trust";

const DEBOUNCE_MS = 250;
const LIMIT = 40;

export function SearchResults({ query, onLanded }: { query: string; onLanded: () => void }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const q = query.trim();
  const held = useChatResource<HitsPage>(q.length < MIN_QUERY ? null : `/api/search?view=chats&q=${encodeURIComponent(q)}&limit=${LIMIT}`, undefined, DEBOUNCE_MS);
  const hits = held.eligible
    ? held.data?.hits.filter(hit => hit.kind !== "activity" || hit.snippet !== FOLDER_TRUST_PROCESS_NAME) ?? null
    : null;
  const error = !!held.error && !held.loading;
  useEffect(() => {
    if (held.error) console.warn("Message search failed", held.error);
  }, [held.error]);
  const partial = held.data?.partial;

  if (q.length < MIN_QUERY) return null;

  const land = async (hit: SearchHit) => {
    try {
      await landOnSearchHit(hit, state, dispatch);
      onLanded();
    } catch (e) {
      dispatch({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div className="mt-2">
      <h3 className="flex min-h-7 items-center gap-1.5 px-2 text-[12px] font-semibold text-ink-secondary">
        {t("ux.face-g5.search.messages")}
        {hits && <span className="font-normal">{hits.length}{hits.length === LIMIT && "+"}</span>}
      </h3>
      {partial && hits && <p className="lk-meta px-2 py-1">{t("ux.face-g5.search.partial")}</p>}
      {error ? (
        <Notice tone="bad" title={t("ux.face-g5.search.failed")}
          action={<Button onClick={held.refresh}>{t("gatewayBusy.tryAgain")}</Button>} />
      ) : !hits ? (
        <p role="status" className="lk-meta flex items-center gap-2 p-2">
          <Loader2 aria-hidden size={16} className="animate-spin" />
          {held.loading ? t("ux.face-g5.search.loading") : t("chats.previews.checking")}
        </p>
      ) : !hits.length && <p role="status" className="lk-meta p-2">{t("ux.face-g5.search.none", { q })}</p>}
      {hits?.map((hit) => {
        const bot = hit.botId ? state.bots.find((b) => b.id === hit.botId) : undefined;
        const own = hit.role === "user";
        const sender = own ? state.config?.profile?.name?.trim() || t("nav.you") : hit.from || hit.name;
        const chat = [hit.name !== sender && hit.name, hit.task].filter(Boolean).join(" · ");
        const before = hit.snippet.slice(0, hit.matchStart);
        const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
        const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
        return (
          <button
            key={`${hit.threadId}:${hit.messageId}`}
            type="button" data-message-result
            onClick={() => leaveSettingsPage(() => void land(hit))}
            className="flex w-full items-start gap-2.5 rounded-[10px] p-2 text-left hover:bg-[var(--tile)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          >
            {own && (!hit.botId || bot) ? (
              <InitialsAvatar initials={Array.from(sender)[0]!.toUpperCase()} size={28} />
            ) : bot ? (
              <BotAvatar bot={bot} state="idle" size={28} animated={false} />
            ) : (
              <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-raised text-[12px] text-ink-secondary">#</span>
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-1.5 text-[12px] leading-[18px] text-ink-secondary">
                <span className="truncate text-[13px] font-semibold text-ink">{sender}</span>
                {chat && <span className="truncate">· {chat}</span>}
                <span className="ml-auto shrink-0 text-[11.5px] tabular-nums">{formatTime(hit.at)}</span>
              </span>
              <span dir="auto" className={cn("mt-0.5 line-clamp-2 text-[12.5px] leading-[18px]", own ? "text-ink" : "text-ink-secondary")}>
                {hit.kind === "activity" && <Wrench size={11} className="mr-1 inline text-ink-secondary" />}
                {before}
                <SearchMatch>{match}</SearchMatch>
                {after}
              </span>
              {!hit.onActivePath && <Badge icon={GitBranch}>{t("ux.face-g5.search.other")}</Badge>}
            </span>
          </button>
        );
      })}
      {hits?.length === LIMIT && <Button kind="quiet" onClick={() => leaveSettingsPage(() => {
        dispatch({ type: "showAllChats", query: q });
        onLanded();
      })}>{t("ux.face-g5.search.all")}</Button>}
      {desktop === true && <Button kind="quiet" onClick={() => leaveSettingsPage(() => {
        openFiles({ query: q.slice(0, 200) });
        onLanded();
      })}>{t("ux.face-g5.search.files")}</Button>}
    </div>
  );
}
