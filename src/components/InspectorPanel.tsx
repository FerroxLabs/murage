// The raw event inspector: what a thread's turns actually looked like on
// the wire, for the moment a bot misbehaves and the chat view can't say
// why. Two lenses over the same thread:
//
//   Events — the harness's normalized RuntimeEvent stream: turns, tool
//            items, requests, token usage, errors. Follows live over SSE.
//   Raw    — the provider's own protocol messages, verbatim (the native
//            tee). Read from disk; refreshed when a turn settles.
//
// Nothing here is captured for the panel's sake — both logs already exist
// under ~/.murage (server/harness/bus.ts, server/drivers/native.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bug, ChevronDown, ChevronRight, RefreshCw, X } from "lucide-react";
import { useStore, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { appendInspectorRuntime, createInspectorBuffer, formatTime, INSPECTOR_ENTRY_LIMIT, inspectorCountLabel, retainInspectorPage, toRows, withClaimRows, type ClaimInspectorRow, type InspectorPage, type InspectorRow } from "@/lib/inspector";
import { unmatchedClaims } from "../../shared/chat-engine-notes";
import { UNMATCHED_ACTION_EXPLANATION, unmatchedActionLabel } from "../../shared/reply-action-claims";
import { desktopSurfaceHeaders, ensureDesktopSurfaceSecret, openLiveEvents } from "@/lib/live-events";
import type { RuntimeEvent } from "../../server/contracts.ts";
import { useWindowDrag } from "@/hooks/use-window-drag";

import { useSidePanelRoom } from "@/lib/side-panel-room";
import { t } from "@/lib/i18n";
import { Segmented } from "./ui/Segmented";
import { EmptyState } from "./ui/EmptyState";
import { IconButton } from "./ui/Button";
import { PANEL_OVER } from "./SidePanelHead";

type Lens = "events" | "raw";

export function InspectorPanel({ bot }: { bot: Bot }) {
  const windowDrag = useWindowDrag();
  const { dispatch } = useStore();
  const close = () => dispatch({ type: "toggleInspector", open: false });
  const { over, props } = useSidePanelRoom(460, true, "inspector");
  const threadId = bot.threadId;
  const [lens, setLens] = useState<Lens>("events");
  const [page, setPage] = useState<InspectorPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const loadAbort = useRef<AbortController | null>(null);
  const managedRefresh = useRef<() => void>(() => {});

  const load = useCallback(async (): Promise<boolean> => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    try {
      // A raw fetch, so it carries the desktop surface itself — the inspector
      // serves prompts and tool traffic, which is exactly what the scoped
      // default withholds.
      await ensureDesktopSurfaceSecret();
      const res = await fetch(`/api/threads/${threadId}/events?limit=${INSPECTOR_ENTRY_LIMIT}`, {
        signal: controller.signal,
        // The marker alone is a forgery the harness now refuses; the
        // per-launch secret is what makes it the desktop.
        redirect: "error",
        headers: { "x-murage-surface": "desktop", ...desktopSurfaceHeaders() },
      });
      if (!res.ok) throw new Error(`${res.status}`);
      // SAFETY: this same-version renderer calls the harness's typed
      // inspector endpoint; malformed transport data is handled by catch.
      const next = (await res.json()) as InspectorPage;
      if (controller.signal.aborted) return false;
      setPage(retainInspectorPage(next));
      setError(null);
      return true;
    } catch (e) {
      if (controller.signal.aborted) return false;
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (loadAbort.current === controller) loadAbort.current = null;
    }
  }, [threadId]);

  // history from disk on open / thread change
  useEffect(() => {
    setPage(null);
    setExpanded(new Set());
    stickToBottom.current = true;
    return () => loadAbort.current?.abort();
  }, [load]);

  // live: append this thread's runtime events as they stream, and re-read
  // the disk when a turn settles so the native tee (not on the SSE) catches
  // up. Own EventSource on purpose: the store folds runtime events into
  // chat state and does not re-emit them.
  useEffect(() => {
    let alive = true;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let refreshGeneration = 0;
    let refreshing = false;
    const pendingRuntime = createInspectorBuffer();

    const appendRuntime = (runtime: RuntimeEvent) => {
      setPage((prev) => appendInspectorRuntime(prev, runtime));
    };

    const flushPendingRuntime = () => {
      setPage(pendingRuntime.drain());
    };

    const refresh = async (flushLiveOnFailure: boolean): Promise<boolean> => {
      const generation = ++refreshGeneration;
      refreshing = true;
      const loaded = await load();
      // A later refresh aborts the earlier fetch. Only its completion owns
      // the buffered live tail, otherwise the earlier finally can flush
      // frames immediately before the newer snapshot overwrites them.
      if (!alive || generation !== refreshGeneration) return false;
      refreshing = false;
      // An ordinary Reload keeps the previous page when its fetch fails, so
      // live frames buffered during that request still belong on that page.
      // A replacement snapshot must not expose them: its caller will close
      // and replay the stream from the last acknowledged cursor instead.
      if (!loaded) {
        if (flushLiveOnFailure) flushPendingRuntime();
        return false;
      }
      flushPendingRuntime();
      return true;
    };
    const requestRefresh = () => void refresh(true);
    const refreshFromSnapshot = (): Promise<boolean> => {
      // A refused resume starts a new stream generation. Frames retained by
      // an earlier failed refresh will be present in the new disk snapshot or
      // replayed again, so do not carry them across the generation boundary.
      pendingRuntime.clear();
      return refresh(false);
    };
    managedRefresh.current = requestRefresh;
    void refresh(true);

    const stopLive = openLiveEvents({
      screens: false,
      onSnapshotRequired: refreshFromSnapshot,
      onFrame: (frame) => {
        if (frame.kind !== "runtime") return;
        const event = frame.event;
        if (!event || Array.isArray(event) || Object(event) !== event) return;
        // SAFETY: runtime stream frames are produced from the typed harness
        // bus; this guard rejects non-object transport corruption.
        const runtime = event as RuntimeEvent;
        if (runtime.threadId !== threadId) return;
        if (refreshing) pendingRuntime.push(runtime);
        else appendRuntime(runtime);
        if (runtime.type === "turn.completed" || runtime.type === "runtime.error") {
          if (settle) clearTimeout(settle);
          settle = setTimeout(requestRefresh, 400);
        }
      },
    });
    return () => {
      alive = false;
      if (managedRefresh.current === requestRefresh) managedRefresh.current = () => {};
      stopLive();
      if (settle) clearTimeout(settle);
    };
  }, [threadId, load]);

  const entries = useMemo(
    () => (page ? page.entries.filter((e) => (lens === "raw" ? e.kind === "native" : e.kind === "runtime")) : []),
    [page, lens],
  );
  const eventRows = useMemo(() => toRows(entries), [entries]);
  const claims = useMemo(() => unmatchedClaims(bot.messages), [bot.messages]);
  const rows = useMemo(() => (lens === "events" ? withClaimRows(eventRows, claims) : eventRows), [eventRows, claims, lens]);

  useEffect(() => {
    setExpanded((previous) => {
      if (!previous.size) return previous;
      const otherEntries = page?.entries.filter((entry) => entry.kind === (lens === "raw" ? "runtime" : "native")) ?? [];
      const otherRows = toRows(otherEntries);
      const otherLens = lens === "raw" ? withClaimRows(otherRows, claims) : otherRows;
      const retained = new Set([...rows, ...otherLens].map((row) => row.key));
      const next = new Set([...previous].filter((key) => retained.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [rows, page, lens, claims]);

  // follow the tail unless the user has scrolled up to read
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [page?.entries.length, rows.length, rows.at(-1)?.key, lens]);
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const shown = entries.length;
  const total = lens === "raw" ? (page?.total.native ?? 0) : (page?.total.runtime ?? 0);
  const countComplete = page?.totalComplete?.[lens === "raw" ? "native" : "runtime"] ?? true;

  return (
    <aside {...props}
      className={cn(
        "animate-panel-in flex h-full flex-col border-l border-hairline/40 bg-panel",
        "md:w-[460px] md:shrink-0 max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full",
        over && PANEL_OVER,
        // Covering the chat means covering its header's status-bar inset too.
        "max-md:pt-[var(--inset-top)] max-md:pb-[var(--inset-bottom)]",
      )}
    >
      <div {...windowDrag} className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-2 px-3 py-1">
        <h2 className="flex min-w-0 flex-1 max-[520px]:basis-full items-center gap-2 text-[14.5px] font-semibold text-ink">
          <Bug size={16} aria-hidden="true" /><span className="truncate">{t("chatHeader.inspector")}</span>
        </h2>
        <Segmented<Lens> label={t("chatHeader.inspector")} options={[
          { value: "events", label: t("ux.face-g4.events") }, { value: "raw", label: t("ux.face-g4.raw") },
        ]} value={lens} onPick={setLens} />
        <IconButton icon={RefreshCw} name={t("ux.face-g4.reload")} onClick={() => managedRefresh.current()} />
        <IconButton icon={X} name={t("ux.face-g4.closeInspector")} onClick={close} />
      </div>
      <div ref={listRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-2 text-[13px]">
        {(!page || shown > 0) && !error && <div role="status" className="lk-meta px-2 py-1 text-right">
          {page ? inspectorCountLabel(shown, total, countComplete) : "loading…"}
        </div>}
        {error && <div className="px-4 py-3 text-danger">couldn't load: {error}</div>}
        {page && rows.length === 0 && !error && (
          <EmptyState icon={Bug} title={t("ux.face-g4.nothing")} text={t("ux.face-g4.steps", { bot: bot.name })} />
        )}
        {rows.map((row) => row.kind === "claim" ? (
          <ClaimRow key={row.key} row={row}
            onJump={() => dispatch({ type: "focusMessage", threadId, messageId: row.messageId, sentence: row.sentence })} />
        ) : (
          <Row key={row.key} row={row} open={expanded.has(row.key)} onToggle={() => toggle(row.key)} />
        ))}
      </div>
    </aside>
  );
}

/** One quiet row: the sentence the reply said, with no matching action. Clicking it
 * takes the reader to that sentence in the chat. */
export function ClaimRow({ row, onJump }: { row: ClaimInspectorRow; onJump: () => void }) {
  return (
    <button data-testid="claim-row" onClick={onJump} className="block w-full border-b border-hairline/20 px-3 py-1.5 text-left font-sans text-[12px] text-ink-secondary hover:bg-raised/60">
      <span className="block text-ink">{unmatchedActionLabel(row.sentence)}</span>
      <span className="mt-0.5 block">{UNMATCHED_ACTION_EXPLANATION}</span>
    </button>
  );
}

function Row({ row, open, onToggle }: { row: InspectorRow; open: boolean; onToggle: () => void }) {
  return (
    <div
      className={cn(
        "border-b border-hairline/20",
        row.tone === "boundary" && "bg-raised/40",
        row.tone === "error" && "bg-danger/10",
      )}
    >
      <button onClick={onToggle} aria-expanded={open} className="lk-menu-row">
        <span className="mt-[1px] shrink-0 text-ink-secondary">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <span className="order-last shrink-0 tabular-nums text-ink-secondary">{formatTime(row.at)}</span>
        <span
          className={cn(
            "shrink-0 rounded px-1 text-[10.5px]",
            row.kind === "native" ? "bg-accent/15 text-accent" : row.tone === "error" ? "bg-danger/20 text-danger" : "bg-inset text-ink-secondary",
          )}
        >
          {row.tag}
          {row.count > 1 ? ` ×${row.count}` : ""}
        </span>
        <span className={cn("min-w-0 flex-1 truncate", row.tone === "error" ? "text-danger" : "text-ink")}>{row.summary}</span>
      </button>
      {open && (
        <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-inset px-3 py-2 font-mono text-[12px] leading-relaxed text-ink">
          {JSON.stringify(row.data, null, 2)}
        </pre>
      )}
    </div>
  );
}
