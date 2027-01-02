// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first-run backup step itself, kept in the always-loaded code. Only the
// row that reports it (FirstRunBackupsRow) loads on first use.
//
// SET UP ON MOUNT, NO BACKUP ON MOUNT (MAIN 2026-12-07 11:15Z, q1025-
// firstrunbackup). The closing card turns daily backups on, but takes no
// backup itself: every in-app backup closes the window and reopens it, and a
// new user saw the app vanish right after setup, with no press and no
// warning. The desktop waits for setup to finish and the owner to be idle.
import { incompleteBackup } from "../../shared/backup-skipped.mjs";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { FIRST_RUN_BACKUP_COPY, ensureFirstRunBackup, type BackupScheduleBridge, type FirstRunBackupResult } from "./backups-section-ui";
import { t } from "@/lib/i18n";

/** No window at all is the server-render and unit-test case, and it answers
 *  the same as a browser with no desktop bridge: we cannot see this machine's
 *  backups, so we say nothing about them. */
export function firstRunBackupBridge(): BackupScheduleBridge | null {
  if (typeof window === "undefined") return null;
  const desktop = window.muragebox?.backupSchedule;
  return desktop ? (desktop as BackupScheduleBridge) : null;
}

export type FirstRunBackupRowResult = FirstRunBackupResult | "working" | "idle";

export interface FirstRunBackupRun {
  result: FirstRunBackupRowResult;
  /** The recovery key made for this backup, when one was. */
  keyName: string;
  /** Why the first backup is not confirmed yet, in the words the page uses. */
  why: string;
  run: () => void;
  /** Present only when the desktop can record "Keep backups off". */
  keepOff: (() => void) | null;
}

export function useFirstRunBackupRun(settingsOpen = false): FirstRunBackupRun {
  const [result, setResult] = useState<FirstRunBackupRowResult>("idle");
  const [keyName, setKeyName] = useState("");
  const [why, setWhy] = useState("");
  const mounted = useRef(true);
  const generation = useRef(0);
  const cancelWait = useRef<(() => void) | undefined>(undefined);

  const run = useCallback(() => {
    const host = firstRunBackupBridge();
    if (!host) return;
    const current = ++generation.current;
    setResult("working");
    setWhy("");
    void (async () => {
      let reason = "";
      try {
        const outcome = await ensureFirstRunBackup(host, {
          active: () => mounted.current && generation.current === current,
          applyStatus: status => { reason = incompleteBackup(status.lastSkipped) ?? ""; },
          createdKey: (note) => { if (mounted.current) setKeyName(note.label); },
        }, { reason: (text) => { reason = text; }, sleep: ms => new Promise(resolve => {
          const timer = setTimeout(resolve, ms);
          cancelWait.current = () => { clearTimeout(timer); resolve(); };
        }) });
        if (!mounted.current || generation.current !== current) return;
        setWhy(outcome === "unverified" || outcome === "verified" ? reason : "");
        setResult(outcome);
      } catch {
        if (mounted.current && generation.current === current) { setWhy(FIRST_RUN_BACKUP_COPY.failed); setResult("unverified"); }
      }
    })();
  }, []);

  useLayoutEffect(() => {
    mounted.current = !settingsOpen;
    if (!settingsOpen) run();
    return () => { mounted.current = false; generation.current++; cancelWait.current?.(); };
  }, [run, settingsOpen]);

  // The person's own choice, recorded by the desktop, so setup ends saying so.
  const keepOffNow = useCallback(() => {
    const host = firstRunBackupBridge();
    if (!host?.finishFirstRun) return;
    setResult("working");
    void host.finishFirstRun("off").then(
      () => { if (mounted.current) { setWhy(""); setResult("off"); } },
      () => { if (mounted.current) { setWhy(t("settings.l5.firstRun.offFailed")); setResult("unverified"); } },
    );
  }, []);

  return { result, keyName, why, run, keepOff: firstRunBackupBridge()?.finishFirstRun ? keepOffNow : null };
}
