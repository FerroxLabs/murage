// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 H98 SMALL (MAIN-RULING H98 SMALL; owner of this side: q1026-owedreboot; the full step is parked as q1027 H98b; OPEN NO-OWNER none).
// A turn answered right before a crash keeps its clean-up owed ('release' among it) and send-store.ts drainable() holds that chat's queue
// for ever. This file answers one question at start: has the COMPUTER restarted since Murage last ran on this data folder? Proven by the
// system's own boot id (Linux /proc/sys/kernel/random/boot_id, macOS kern.bootsessionuuid), never by a clock: a stored id that differs from
// the current one. After a restart no process from before lives, so the chat may be freed. No stored id (first start), no readable id
// (Windows), no stored id written or an earlier owner's lease record naming the current boot: held, exactly as in 1.0.25. No new table,
// record or card.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CleanupEffect } from "./send-attempt-state.ts";
import { bootSession, validBoot } from "../electron/data-dir-lease.mjs";

/** Start-up note naming the boot of this computer Murage last started on (data-dir-inventory.ts: not restored, not backed up). */
export const LAST_BOOT_FILE = "last-boot.json";

/** Capture eligible releases before admission. Defer cleanup and the boot note until after listen.
 * A 1.0.25 crash leaves the older note untouched, so the lease this claim retired must also allow recovery. */
export function prepareRebootRelease(dataDir: string, earlierOwner: string | null | undefined, pending: () => CleanupEffect[],
  current: string | null = bootSession()) {
  const file = join(dataDir, LAST_BOOT_FILE);
  let stored: unknown = null;
  try { stored = (JSON.parse(readFileSync(file, "utf8")) as { boot?: unknown } | null)?.boot; } catch { /* no note yet, or unreadable: held */ }
  const knownBoot = validBoot(current);
  let releases: CleanupEffect[] = [];
  const rebooted = knownBoot && validBoot(stored) && stored !== current && earlierOwner !== undefined && earlierOwner !== current;
  if (rebooted) {
    try { releases = pending(); } catch { /* fail closed, never rescan after admission */ }
  }
  return Object.assign((free: (release: CleanupEffect) => void) => {
    try {
      if (!knownBoot) throw new Error("no boot id");
      for (const release of releases) free(release);
      writeFileSync(file, `${JSON.stringify({ v: 1, boot: current })}\n`, { mode: 0o600 });
    } catch {
      try { rmSync(file, { force: true }); } catch { /* the next start reads what is left */ }
    } finally { releases = []; }
  }, { rebooted });
}
