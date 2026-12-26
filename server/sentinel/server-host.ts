// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The server's Sentinel wiring (1.0.9, GAP-SENTINEL-109 sections 3.3, 6.4, 8 and 9): one call from server/index.ts at
// the data owner's initialization boundary, one stop() from the orderly shutdown list.
//
//   start   right after the data-dir lease and ensureDirs(), before any backup capture can be admitted (captures need the
//           running server's idle claim, or the lease this process now holds): HealthPublisher.initialize() creates the
//           fixed health/ root; startHealthProducer() starts the unref'd minute roll-up (off every turn path).
//   stats   every 15 min (first after 1 min), one sealed statistics generation from storageObservation(); the build runs
//           in the stats publisher's worker.
//   backup  the backup status manifest is published by the coordinator that commits backups. On the desktop that is the
//           Electron backup host (electron/main.mjs), which passes createBackupStatusProducer().onCommitted to its
//           BackupCoordinator; the server has no committing coordinator of its own.
//   deliver every minute: read the published view (<= 16 KiB), take new page intents into the delivery ledger when the
//           view moved (or every 10 min), deliver ready pages to a connected owner stream, and make the digest when due.
//   stop    stopHealthProducer() flushes the open window with a `stopping` lifecycle; timers are cleared.
//
// Initialization failure affects health coverage only: nothing here throws into startup, a turn, a backup or shutdown.
import { BackupCoordinator } from "../backup-coordinator.ts";
import { realpathSync } from "node:fs";
import { sentinelInstallationIdOf } from "../../shared/sentinel-installation.mjs";
import type { HealthPageNotification } from "../../shared/notification-preferences.ts";
import { foldHealthRows, strongestHealthLevel } from "../../shared/health-levels.ts";
import type { HealthDigest, HealthInbox, SentinelView } from "../../shared/sentinel-view.ts";
import { HealthPublisher, startHealthProducer, stopHealthProducer, type ProducerRuntime } from "../health/publisher.ts";
import { StatsPublisher, type DbStatsObservationRow } from "../health/stats-publisher.ts";
import { HealthDelivery, deliverPages } from "./delivery.ts";
import { locateSentinel, readOwnerView, type LocateResult } from "./owner-api.ts";
import { readPageIntents, readPublishedView } from "./publication.ts";

export const STATS_INTERVAL_MS = 15 * 60_000;
export const STATS_FIRST_DELAY_MS = 60_000;
export const DELIVERY_INTERVAL_MS = 60_000;
export const INTENT_RESYNC_MS = 10 * 60_000;
export const LOCATE_CACHE_MS = 60_000;

/** Coordinator phases during which a capture holds the installation's membership. */
const CAPTURE_PHASES = new Set(["claiming", "capturing", "offline-claimed"]);

/** Whether the desktop backup host's coordinator says a capture is under way (unknown counts as active). */
export function captureActiveFromControl(controlDirectory: string | undefined): boolean {
  if (!controlDirectory) return false;
  try { return CAPTURE_PHASES.has(new BackupCoordinator({ stateDirectory: controlDirectory }).status().phase); }
  catch { return true; }
}

export interface ServerSentinelOptions {
  dataDir: string;
  captureActive: () => boolean;
  /** The messages database observation (database.ts storageObservation), or null when closed. */
  observe: () => DbStatsObservationRow | null;
  /** cfg.notifications, live. */
  prefs: () => unknown;
  /** The digest's time zone: the host's on desktop and self-host, owner.timeZone on Cloud. */
  timeZone: () => string;
  /** An owner stream (unscoped SSE client) is connected. */
  ownerStreams: () => boolean;
  /** Broadcasts the page on the existing notify path; true when an owner stream received it. */
  send: (notification: HealthPageNotification) => boolean;
  /** A new digest was made (the Inbox re-reads). */
  onDigest?: (digest: HealthDigest) => void;
  now?: () => number;
  /** Tests: no timers. */
  timers?: boolean;
  locate?: () => LocateResult;
  /** A read-only start (a nearly full disk): nothing is published and the delivery ledger is never opened, so the start writes no health file. */
  readOnly?: boolean;
  /** The delivery ledger's generation is written by `beginDelivery()`, called after the database opened, not here: a start that dies at the open leaves the data dir as it found it. */
  deferDelivery?: boolean;
}

export interface ServerSentinel {
  installationId: string | null;
  publisher: HealthPublisher | null;
  runtime: ProducerRuntime | null;
  delivery: HealthDelivery | null;
  /** Opens the delivery ledger (a new owner generation). Once; a no-op when read-only. */
  beginDelivery(): void;
  /** One delivery pass (the minute timer's body). */
  tick(): void;
  /** One statistics publication (the 15-minute timer's body). */
  publishStats(): Promise<void>;
  /** Health for an owner's Inbox read. Never attach this to a less privileged response. */
  inbox(): HealthInbox;
  /** The latest daily summary, for the Health screen. */
  digest(): HealthDigest | null;
  /** Where the owner API reads from (cached for a minute). */
  locate(): LocateResult;
  stop(): Promise<void>;
}

/** What the Inbox read carries from a view: the strongest open level, and the issues the owner must act on, folded. */
export function inboxHealth(status: HealthInbox["status"], view: SentinelView | null): HealthInbox {
  const open = view ? view.rows.filter(row => row.state !== "resolved") : [];
  const needs = foldHealthRows(open).filter(fold => fold.level === "act").map(fold => ({ titleKey: fold.titleKey, issues: fold.issues, lastSeenAt: fold.lastSeenAt }));
  return { status, level: strongestHealthLevel(open), needs };
}

export function startServerSentinel(options: ServerSentinelOptions): ServerSentinel {
  const now = options.now ?? Date.now;
  const timers: ReturnType<typeof setInterval>[] = [];
  let installationId: string | null = null;
  let publisher: HealthPublisher | null = null;
  let runtime: ProducerRuntime | null = null;
  let stats: StatsPublisher | null = null;
  let delivery: HealthDelivery | null = null;
  let deliveryOpen = false;
  try {
    // The running server's data directory exists: one that does not resolve costs health coverage only.
    let canonical: string | null = null;
    try { canonical = realpathSync.native(options.dataDir); } catch { canonical = null; }
    installationId = canonical ? sentinelInstallationIdOf(canonical) : null;
    if (installationId && !options.readOnly) {
      publisher = new HealthPublisher({ dataDir: options.dataDir, deferWhileCaptureActive: options.captureActive });
      runtime = startHealthProducer({ publisher, installationId });
      stats = new StatsPublisher({ publisher, installationId });
      delivery = new HealthDelivery({ dataDir: options.dataDir, installationId, now });
      if (!options.deferDelivery) { delivery.start(); deliveryOpen = true; }
    }
  } catch (error) {
    console.warn("health checks: setup did not finish; Murage runs as usual and Health reports waiting coverage", error instanceof Error ? error.name : "");
  }

  let located: { at: number; result: LocateResult } | null = null;
  const locate = (): LocateResult => {
    if (options.locate) return options.locate();
    const at = now();
    // A missing descriptor is looked for again each time: a remembered absence beside files setup has written since reads as lost.
    if (!located || at - located.at > LOCATE_CACHE_MS || (!located.result.ok && located.result.reason === "descriptor-missing")) located = { at, result: locateSentinel(options.dataDir) };
    return located.result;
  };

  let syncedRevision: number | null = null;
  let syncedAt = 0;
  const tick = () => {
    if (!delivery || !installationId || !deliveryOpen) return;
    try {
      const where = locate();
      if (!where.ok) return;
      const view = readPublishedView(where.value.outputRoot);
      const at = now();
      if (view && (view.storeRevision !== syncedRevision || at - syncedAt > INTENT_RESYNC_MS)) {
        delivery.sync(() => readPageIntents(where.value.outputRoot, where.value.installationId));
        syncedRevision = view.storeRevision;
        syncedAt = at;
      }
      deliverPages(delivery, { prefs: options.prefs, now: () => new Date(now()), ownerSessionPresent: options.ownerStreams, send: options.send });
      const digest = delivery.maybeDigest(view, options.timeZone());
      if (digest) options.onDigest?.(digest);
    } catch { /* delivery never throws into the server */ }
  };

  const publishStats = async () => {
    if (!stats) return;
    try {
      const row = options.observe();
      if (row) await stats.publishStatsGeneration({ at: now(), rows: [row] });
    } catch { /* coverage only */ }
  };

  if (options.timers !== false && installationId) {
    const statsTimer = setInterval(() => { void publishStats(); }, STATS_INTERVAL_MS);
    statsTimer.unref?.();
    timers.push(statsTimer);
    const first = setTimeout(() => { void publishStats(); }, STATS_FIRST_DELAY_MS);
    first.unref?.();
    timers.push(first as unknown as ReturnType<typeof setInterval>);
    const deliveryTimer = setInterval(tick, DELIVERY_INTERVAL_MS);
    deliveryTimer.unref?.();
    timers.push(deliveryTimer);
  }

  return {
    installationId, publisher, runtime, delivery, tick,
    beginDelivery() { if (!delivery || deliveryOpen) return; try { delivery.start(); deliveryOpen = true; } catch (error) { console.warn("health checks: delivery ledger did not open", error instanceof Error ? error.name : ""); } },
    publishStats, locate,
    inbox(): HealthInbox {
      try {
        const where = locate();
        if (!where.ok) return inboxHealth(where.reason === "descriptor-missing" || where.reason === "output-root" ? "waiting" : "unavailable", null);
        // The owner's view: the host's stale heartbeat or registration-needed reads as waiting coverage.
        const view = readOwnerView(where.value);
        return inboxHealth(view ? "ready" : "waiting", view);
      } catch { return inboxHealth("unavailable", null); }
    },
    digest(): HealthDigest | null { try { return deliveryOpen ? delivery?.currentDigest() ?? null : null; } catch { return null; } },
    async stop() {
      for (const timer of timers.splice(0)) { clearInterval(timer); clearTimeout(timer as unknown as ReturnType<typeof setTimeout>); }
      if (runtime) await stopHealthProducer(runtime);
    },
  };
}
