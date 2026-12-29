// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One quiet, dismissible line when update checks have been failing for a day or more (the main process sets
// `staleCheckSince`; electron/updater-health.mjs). Dismissal is remembered per streak in this browser only.
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Band, useBandOutlet } from "./ui/Band";
import { Button } from "./ui/Button";
import { Download, X } from "lucide-react";
import { useClearOfComposer, useNoticeTurn } from "@/lib/notice-lane";
import { composerNoticeSlot } from "@/lib/slot";
import { useUpdaterState } from "@/lib/updater";
import { cn } from "@/lib/cn";

const DISMISSED_KEY = "murage.updateStaleNotice.dismissed";

export function staleNoticeText(since: string, locale?: string): string {
  const date = new Date(since);
  const when = Number.isNaN(date.getTime())
    ? "a while"
    : date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  return `Murage couldn't check for updates since ${when}.`;
}

function readDismissed(): string | null {
  try { return window.localStorage.getItem(DISMISSED_KEY); } catch { return null; }
}

export function UpdateStaleNotice() {
  const band = useBandOutlet();
  const s = useUpdaterState();
  const [dismissed, setDismissed] = useState<string | null>(readDismissed);
  const since = s?.staleCheckSince;
  const bannerOpen = Boolean(s && s.status !== "idle" && s.status !== "checking");
  // UpdateBanner sits in the same corner; it has priority while it is open. Any other corner notice goes first too (lib/notice-lane.ts).
  const wants = Boolean(s && since && dismissed !== since && !bannerOpen);
  const turn = useNoticeTurn("update-stale", wants);
  const frame = useRef<HTMLDivElement>(null);
  // With a message box on screen it sits above the box, in the page's own flow. Without one (Today) it keeps the corner.
  const above = composerNoticeSlot.use();
  const clear = useClearOfComposer(frame, wants && turn && !above);
  if (!s || !since || !wants || !turn) return null;
  const updater = window.muragebox!.updater!;
  const dismiss = () => {
    setDismissed(since);
    try { window.localStorage.setItem(DISMISSED_KEY, since); } catch { /* remembered for this session only */ }
  };
  if (band) return <Band priority="update" icon={Download} data-testid="update-stale-notice" title={staleNoticeText(since)}
    action={<Button onClick={() => void updater.check()}>Check now</Button>} onClose={dismiss} />;
  const notice = (
    <div
      ref={frame}
      role="status"
      data-testid="update-stale-notice"
      style={above ? undefined : clear}
      className={cn("flex items-center gap-3 rounded-lg border border-hairline/40 bg-panel px-3 py-2 text-[12px] text-ink-secondary", above ? "mb-2" : "fixed bottom-4 left-4 z-40 max-w-sm shadow-lg")}
    >
      <span className="min-w-0 flex-1">{staleNoticeText(since)}</span>
      <button onClick={() => void updater.check()} className="shrink-0 whitespace-nowrap text-ink underline underline-offset-2 hover:text-accent">
        Check now
      </button>
      <button
        aria-label="Dismiss"
        onClick={dismiss}
        className="shrink-0 rounded p-0.5 text-ink-secondary hover:text-ink"
      >
        <X size={12} />
      </button>
    </div>
  );
  return above ? createPortal(notice, above) : notice;
}
