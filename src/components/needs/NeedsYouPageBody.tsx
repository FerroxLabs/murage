// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Needs you door's page (UX L2B), loaded on first use. The Inbox's data
// path (GET /api/inbox, cursors, the seven tabs and their purpose lines) in
// door mode: one line per owed row, the card opening in place, keys, bot
// chips and snooze with Undo. Health stays one quiet click away above it.
import { useState } from "react";
import { useStore } from "@/state/store";
import { openInboxLink } from "@/lib/open-inbox-link";
import { openFiles } from "@/components/Files";
import { Inbox } from "@/components/Inbox";
import { t } from "@/lib/i18n";
import { OpenBotListButton } from "@/components/OpenBotListButton";
import { healthLevelWords } from "@/components/shell/StatusDot";
import { Chip } from "@/components/ui/Chip";
import { Notice } from "@/components/ui/Notice";
import { OtherWorkspacesStrip } from "@/components/shell/lane-slots";
import { MonthNeedsRow } from "@/components/today/MonthCardView";
import { RemoteControlNotice } from "@/components/RemoteControlNotice";
import type { HealthLevel, NeedsYouPageProps } from "@/components/shell/shell-contract";

/** The Health chip's dot. A level that is not known is grey, never green. */
const HEALTH_DOT = { ok: "ok", watch: "warn", act: "bad", unknown: "plain" } as const satisfies Record<HealthLevel, string>;

export function NeedsYouPageBody({ tab, item, onTabChange, health }: NeedsYouPageProps) {
  const { state, dispatch } = useStore();
  const [error, setError] = useState<string>();
  // One quiet chip in the page's head, which never scrolls, so Health is one click away (Sean 11-01).
  const healthLink = (
    <Chip data-needs-health-link dot={HEALTH_DOT[health?.level ?? "unknown"]} onClick={() => dispatch({ type: "showHealth" })}
      aria-label={t("ux.l2b.health.linkLabel", { level: healthLevelWords(health?.level ?? "unknown") })}>{t("ux.l2b.health.link")}</Chip>
  );
  return (
    <main aria-label={t("ux.l2a.door.needsYou")} className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-app text-ink">
      <Inbox
        door
        notices={<>
          <OtherWorkspacesStrip onOpenWorkspace={() => onTabChange("decisions")} />
          <MonthNeedsRow onOpenUsage={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })} />
          {error && <div role="alert"><Notice tone="bad" title={error} /></div>}
        </>}
        foot={<div className="max-h-[40vh] overflow-y-auto overscroll-contain empty:hidden"><RemoteControlNotice /></div>}
        headStart={<div className="empty:hidden md:hidden [&>button]:-mx-3 [&>button]:flex [&>button]:size-11 [&>button]:items-center [&>button]:justify-center"><OpenBotListButton /></div>}
        headEnd={healthLink}
        initialView={tab}
        initialItem={item}
        onViewChange={onTabChange}
        refreshKey={state.routineRuns.length}
        onOpen={(link) => {
          // The Files pane lives in the chat view: go back to the open chat first.
          if (link.artifactId) { dispatch({ type: "select", id: state.selectedId }); openFiles({ artifactId: link.artifactId }); return; }
          setError(undefined);
          void openInboxLink(link, state, dispatch).catch((cause) => setError(cause instanceof Error ? cause.message : t("inbox.openResultError")));
        }}
        onOpenBackups={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups" })}
        onOpenSettingsPage={(section, anchor) => dispatch({ type: "toggleAppSettings", open: true, section, ...(anchor ? { anchor } : {}) })}
        onOpenLearning={(botId) => { dispatch({ type: "select", id: botId }); dispatch({ type: "toggleSettings", open: true, intent: { section: "learning" } }); }}
      />
    </main>
  );
}
