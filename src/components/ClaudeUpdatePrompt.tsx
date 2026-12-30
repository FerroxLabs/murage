// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Adapted from OpenMausBot 95a94daa (#1840, Apache-2.0). Offered under a
// failed turn whose Claude Code is too old for the model: Murage installs a verified copy, or the person copies the command and runs it. Retry
// follows either path, because the update alone does not resend the message.
// Loaded on first use.
import { Check, Copy, Download, RefreshCw, X } from "lucide-react";
import { EngineInstallStop } from "./EngineInstallStop";
import { useState } from "react";

import { claudeUpdateCommand } from "@/lib/claude-update";
import { api, useStore, type InstanceInfo } from "@/state/store";
import type { ListOrder } from "@/state/hydrate-bodies";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";


type Phase = { kind: "ask" } | { kind: "updating" } | { kind: "updated"; version: string; native?: boolean } | { kind: "manual" } | { kind: "failed"; error: string; notStartable?: boolean };

const pill = "flex min-h-9 items-center gap-1.5 rounded-full border border-hairline/40 px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink";

export default function ClaudeUpdatePrompt({ instance, onRetry }: { instance: InstanceInfo; onRetry?: () => void }) {
  // The engine's own executable, for a manual update (audit, Kimi 5).
  const updateCommand = claudeUpdateCommand(instance.cli);
  const { dispatch } = useStore();
  const [phase, setPhase] = useState<Phase>({ kind: "ask" });
  const { mark: copyMark, copy: copyCommand } = useCopyFeedback();

  const update = () => {
    if (phase.kind === "updating") return;
    setPhase({ kind: "updating" });
    void (async () => {
      try {
        const { version, native } = (await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/claude-update`, { method: "POST", body: "{}" })) as { version: string; native?: boolean };
        setPhase({ kind: "updated", version, native });
        try {
          const { instances, listed } = (await api("/api/instances")) as { instances: InstanceInfo[]; listed?: ListOrder };
          dispatch({ type: "instances", instances, listed });
        } catch { /* the Engines list refreshes on its own later */ }
      } catch (error) {
        // The route's CLAUDE_NOT_STARTABLE (server/claude-update.ts): Murage could not start Claude Code at all, so the
        // same command typed by hand fails the same way. The card offers the install page instead (SWEEP-1210 SE19).
        const notStartable = (error as { body?: { code?: unknown } } | null)?.body?.code === "CLAUDE_NOT_STARTABLE";
        setPhase({ kind: "failed", error: error instanceof Error ? error.message : String(error), notStartable });
      }
    })();
  };

  const retry = onRetry && <button type="button" onClick={onRetry} className={pill}><RefreshCw size={12} aria-hidden="true" /> Retry</button>;

  return (
    <div className="mt-3 text-[13px] text-ink" role="group" aria-label="Update Claude Code">
      {phase.kind === "ask" && (
        <>
          <p className="leading-relaxed">This model needs a newer Claude Code. Murage can update it for you.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" onClick={update} className="flex min-h-9 items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-[12.5px] font-medium text-white hover:brightness-110">
              <Download size={12} aria-hidden="true" /> Update Claude for me
            </button>
            <button type="button" onClick={() => setPhase({ kind: "manual" })} className={pill}>I'll do it myself</button>
          </div>
        </>
      )}
      {phase.kind === "updating" && (
        <EngineInstallStop instanceId={instance.instanceId} onError={error => setPhase({ kind: "failed", error })} />
      )}
      {phase.kind === "updated" && (
        <>
          <p className="flex items-center gap-1.5" aria-live="polite"><Check size={13} aria-hidden="true" /> Claude Code is now {phase.version}{phase.native ? " from Murage’s managed folder" : ""}.</p>
          {retry && <div className="mt-2">{retry}</div>}
        </>
      )}
      {phase.kind === "failed" && phase.notStartable && (
        <>
          <p className="mb-1.5 break-words text-danger">{phase.error}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })} className={pill}>Open Models & engines</button>
            {retry}
          </div>
        </>
      )}
      {(phase.kind === "manual" || (phase.kind === "failed" && !phase.notStartable)) && (
        <>
          {phase.kind === "failed" && <p className="mb-1.5 break-words text-danger">{phase.error}</p>}
          <p className="leading-relaxed text-ink-secondary">Run this in a terminal window (Command Prompt on Windows), then retry:</p>
          <div className="mt-1.5 flex items-center gap-1 rounded-md bg-inset px-2 py-1 font-mono text-[12px]">
            <span className="flex-1 select-all">{updateCommand}</span>
            <button type="button" aria-label={copyMark === "failed" ? t("copy.failed") : "Copy command"} title={copyMark === "failed" ? t("copy.failed") : "Copy command"} className={`rounded-md p-1 hover:bg-raised hover:text-ink ${copyMark === "failed" ? "text-danger" : "text-ink-secondary"}`}
              onClick={() => void copyCommand(updateCommand)}>
              {copyMark === "copied" ? <Check size={13} /> : copyMark === "failed" ? <X size={13} /> : <Copy size={13} />}
            </button>
            {copyMark === "failed" && <span role="status" className="sr-only">{t("copy.failed")}</span>}
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {retry}
            {phase.kind === "failed" && <button type="button" onClick={update} className={pill}>Try updating again</button>}
          </div>
        </>
      )}
    </div>
  );
}
