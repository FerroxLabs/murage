import { waitingCount } from "../../shared/inbox";
import { useEffect, useState } from "react";
import { api } from "@/state/store";
import { grokMoveOwed } from "../../shared/setup";
import { signedOutEngineIds, signedOutEngineRows } from "@/lib/signed-out-engines";
import { engineNeed } from "@/lib/engine-need";
import { firstRunOwnsMainView } from "@/lib/first-run";
import { useEngineReading } from "@/components/today/use-engine-health";
import type { HealthIssueLevel } from "../../shared/health-levels";
import { useSetupView } from "./FirstRunChrome";
import { refreshThreadSnoozes, setQuestionThreads } from "@/lib/thread-attention";
import { FALLBACK_POLL_MS, onInboxChanged, serialRefresh } from "@/lib/inbox-changed";

/** A snapshot of canonical cards, never notification history. Failed reads retain
 * the last count; reconnect and foregrounding request a fresh snapshot. */
export function usePendingApprovals(enabled: boolean, connected: boolean) {
  const [hiddenFailures, setHiddenFailures] = useState<Record<string, string>>();
  const [count, setCount] = useState<number>();
  // Everything waiting on the person, not only tool approvals: the sidebar's
  // "Needs you" row counts the same items its Inbox view lists, so the number
  // on the row and the number inside the dialog can never disagree.
  const [decisions, setDecisions] = useState<number>();
  const [stale, setStale] = useState(true);
  // The Health level rides on this read, so the dot needs no poll of its own.
  const [healthLevel, setHealthLevel] = useState<HealthIssueLevel | null>();
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();
    // A change notice that lands while a read is out gets one more read after
    // it (serialRefresh), so an approval written mid-read is never missed.
    const refresh = serialRefresh(async () => {
      try {
        const result = await api("/api/inbox?view=decisions&pageSize=1", { signal: controller.signal });
        // Still getting ready (once, after an upgrade): its zeros are not the answer, so the last badge stays, marked stale.
        if (!disposed && result.preparing) setStale(true);
        else if (!disposed) { setCount(result.total); setDecisions(waitingCount(result)); setHealthLevel(result.health?.level); setStale(false); setQuestionThreads(result.questionThreads); setHiddenFailures(result.hiddenFailures); }
        // The same beat reads conversation snoozes, and that read is what
        // wakes a snooze whose time has come (server/thread-snooze.ts).
        if (!disposed) await refreshThreadSnoozes(api, controller.signal).catch(() => undefined);
      } catch { if (!disposed) setStale(true); }
    });
    setStale(true);
    void refresh();
    // The server announces changes (`inbox.changed`) and this re-reads then.
    // The timer is only the safety net for a missed frame, so it is slow. It
    // stays that slow however busy the server is: the push frame is the update.
    let timer = 0;
    const arm = () => { timer = window.setTimeout(() => { void refresh().finally(() => { if (!disposed) arm(); }); }, FALLBACK_POLL_MS); };
    arm();
    const stopListening = onInboxChanged(() => { void refresh(); });
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      disposed = true; controller.abort(); window.clearTimeout(timer); stopListening();
      window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh);
    };
  }, [enabled, connected]);
  // THE ROW AND THE DIALOG COUNT THE SAME THINGS OR THEY ARE BOTH WRONG.
  //
  // An engine nobody is signed in to is owed and has no message behind it,
  // so the Inbox folds it in on the client. If this row did not, the badge
  // would say two, the Inbox would open saying three, and the number nobody
  // can reconcile is the number nobody reads.
  const { view } = useSetupView();
  const signedOutRows = signedOutEngineRows(view);
  const reading = useEngineReading();
  const owed = signedOutRows.length + (engineNeed({ engine: reading.health, flux: reading.flux }, signedOutEngineIds(view), Boolean(view && firstRunOwnsMainView(view))) ? 1 : 0)
    + Number(Boolean(view && !firstRunOwnsMainView(view)) && grokMoveOwed(view?.grokMove));
  return {
    count,
    decisions: decisions === undefined ? decisions : decisions + owed,
    stale: stale || !connected,
    healthLevel, hiddenFailures,
  };
}
