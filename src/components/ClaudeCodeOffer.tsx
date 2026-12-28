// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { isCloudHome } from "@/lib/cloud-workspace";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";

export const CLAUDE_SETTINGS = { type: "toggleAppSettings", open: true, section: "connections", anchor: "claude-code-import-heading" } as const;

const seen = "murage.claudeCodeOffer";
let shownWithoutStorage = false;

export function ClaudeCodeOffer({ onOpen }: { onOpen(): void }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (shownWithoutStorage || isCloudHome()) return;
    try { if (localStorage.getItem(seen)) return; } catch { /* Use window memory. */ }
    let live = true;
    void api("/api/claude-code-import", { method: "POST", body: JSON.stringify({ checkFolder: true }) })
      .then(result => { if (live && result?.available === true) setAvailable(true); })
      .catch(() => { /* An unavailable folder check leaves manual import in Settings. */ });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!available) return;
    try { localStorage.setItem(seen, "1"); } catch { shownWithoutStorage = true; }
  }, [available]);
  if (!available) return null;
  return <button type="button" className="min-h-11 text-[14px] font-medium text-accent-text hover:underline" onClick={onOpen}>{t("setup.claudeOffer")}</button>;
}
