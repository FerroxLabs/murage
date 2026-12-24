// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";
import { ALERT_BACKLOG_HUGE_ALERT, ALERT_BACKLOG_HUGE_AT, PROVIDER_ACTION_OPEN_MS, PROVIDER_ACTION_UNEXPECTED_ALERT, isPageKind } from "./alert-tiers";
import { agedOutLines, clearAgedOut, handleDigestRows, needsYouLines, openDigestLines, sweepPages, weeklyReviewLines } from "./alert-pages";

export const HEARTBEAT_MISS_MS = 5 * 60 * 1000;
export const DISK_ALERT_PERCENT = 85;
export const BACKUP_STALE_MS = 26 * 60 * 60 * 1000;
const SUMMARY_HOUR_UTC = 7;
const ALERT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_DELIVERY_ATTEMPTS = 20;

/** Events a home may report. One name per event; lane 1's CPU-mining flag is abuse.mining_suspected. */
export const HOME_EVENT_TYPES = ["abuse.mining_suspected", "restore.aborted", "restore.stuck", "home.event_spool_failed", "restore.finished", "restore.failed"] as const;
/** Advertise extensions in a header: deployed homes require the existing strict ack body. */
export const EVENT_TYPES_HEADER = "x-murage-event-types";
export function heartbeatAckHeaders(): Record<string, string> {
  return { [EVENT_TYPES_HEADER]: HOME_EVENT_TYPES.filter((name) => name !== "abuse.mining_suspected").join(",") };
}


/** The app's process id on /api/health ("instance": a random 16-byte base64url token minted at process start), on the heartbeat
 *  (checks.uiInstance) and on the public probe alike. */
export const UI_INSTANCE = /^[A-Za-z0-9_-]{16,64}$/;
/** How far ahead of the clock that judges it a render time (uiAt) may be (Astra AUTOCANARY-6 P1): murage-control refuses a render
 *  finished more than this ahead of its own wall clock (checks.uiReason "clock_ahead"), and the control plane rejects, at its first
 *  observation and for good, a (uiInstance, uiAt) pair more than this ahead of its own clock (recordHealth: ui_rejected_at). */
export const UI_AT_FUTURE_MAX_MS = 2 * 60_000;
/** One webhook send's bound (Astra AUTOCANARY-6 P2): a webhook holding its response is a failed delivery, retried by the next sweep. */
export const ALERT_POST_TIMEOUT_MS = 10_000;
/** The monitoring sweep's delivery stage (Astra AUTOCANARY-7): at most this many sends at once, and no send started once the stage has
 *  run this long, so a stalled webhook costs the sweep at most ALERT_STAGE_MS + ALERT_POST_TIMEOUT_MS; what is left waits, claimed or
 *  not, for the next sweep. */
export const ALERT_SEND_CONCURRENCY = 10;
export const ALERT_STAGE_MS = 30_000;
/** Per-run send limits of the monitoring sweep's delivery stage (Astra AUTOCANARY-8 P2): resolution notices go first, at most
 *  RESOLUTION_SEND_LIMIT a run and none started after RESOLUTION_STAGE_MS; then alerts, at most ALERT_SEND_LIMIT a run and none started
 *  after ALERT_STAGE_MS from the start of the stage. A backlog of either can never take the whole stage from the other. */
export const RESOLUTION_SEND_LIMIT = 20;
export const RESOLUTION_STAGE_MS = ALERT_STAGE_MS / 2;
export const ALERT_SEND_LIMIT = 60;
/** Of each run's ALERT_SEND_LIMIT, the share reserved for the oldest non-urgent alerts (Astra AUTOCANARY-10 P2). */
export const ALERT_OLDEST_SHARE = 20;
/** Raised (one open) when more undelivered alerts wait than one sweep sends (Astra AUTOCANARY-9 P2); resolved once the queue fits. */
export const ALERT_BACKLOG_ALERT = "alerts.backlog";
/** Optional block on the existing heartbeat body. Older homes that send only {generation} keep working. */
export const healthSchema = z.object({
  diskUsedPercent: z.number().int().min(0).max(100).optional(),
  lastBackupAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // The Murage app itself answered a local request through the home's front door this minute (murage-control's probe). Health is the
  // app answering, not the root daemon being alive (self-service.ts liveAt).
  appResponding: z.boolean().optional(),
  // The home's own readiness checks, sampled with the app report (murage-control collect_health): every file of the built web UI's
  // manifest is on the image (uiBundle), the data volume takes a durable write (dataWritable) and the UI really rendered (uiRenders: the
  // app's own /api/health "ui" field, set only after it rendered its built UI in its sandboxed browser; absent while the app has no
  // self-render, which the automatic canary treats as not ready). Stored only together with an app report (recordHealth). There is no
  // scheduler check: the home has no scheduler heartbeat signal to report (none exists in the tree), so the automatic canary does not claim one.
  // uiAt and uiInstance (Astra AUTOCANARY-5 P1) date the render and name the app process that did it, copied from the same /api/health
  // answer as uiRenders: uiAt is when the app's last render FINISHED (ms epoch, the home's clock; null while none has finished, which never
  // satisfies the render-age rule), uiInstance the opaque id the app mints at process start (UI_INSTANCE). A cached "ok" is evidence only
  // while it is young (b3-control.ts AUTO_CANARY_RENDER_MAX_AGE_MS) and only for the process and boot that produced it.
  checks: z.object({ uiBundle: z.boolean(), dataWritable: z.boolean(), uiRenders: z.boolean().optional(),
    uiAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    uiInstance: z.string().regex(UI_INSTANCE).optional(),
    // Why murage-control reported the render as failed although the app said "ok" (Astra AUTOCANARY-6 P1): "clock_ahead", its uiAt was
    // more than UI_AT_FUTURE_MAX_MS ahead of the home's own wall clock. A fixed vocabulary, never free text.
    uiReason: z.enum(["clock_ahead"]).optional(),
    // The render's age on the home's own clock (Astra AUTOCANARY-7 P1): murage-control's wall clock at this heartbeat's ONE clock sample
    // minus uiAt (negative when the render is dated ahead of it). The control plane judges render age by it, never by its receipt time.
    uiAgeMs: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional() }).strict().optional(),
  // The home's own clock sample for this heartbeat (Astra AUTOCANARY-6 P1), from murage-control's clock helper, taken just before the app
  // probe whose answer this heartbeat carries. wallMs is the sample time for the canary's transit bound; bootMs (CLOCK_BOOTTIME) is
  // informational. Neither orders anything (Astra AUTOCANARY-10: the evidence epoch does).
  clock: z.object({ bootMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    wallMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict().optional(),
  // The evidence epoch of the last heartbeat ack murage-control received (Astra AUTOCANARY-10), echoed: null when it holds none (just
  // started, or the ack was refused). A report is accepted as evidence only when it equals the home's current epoch (recordHealth); the ack
  // carries the epoch only to a heartbeat that sent this field, so an older murage-control keeps its old ack.
  evidenceEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  // LEGACY, tolerated so every daemon in the field keeps its heartbeat through a control-plane deploy (Astra AUTOCANARY-11 P1-3): a
  // strict 400 fences the home's authority (murage-control poll_once). Each legacy field is validated exactly as its last schema did and
  // then IGNORED, and a report carrying one is a report WITHOUT an epoch whatever else it says (recordHealth: dropped as 'no_epoch', its
  // failures count, it never promotes). The list, by the commit that introduced the field:
  //  - bootSeq: the home-persisted boot sequence, sent by murage-control 1e5481a7f through 1ae30ebf0 (retired at d00e9486e).
  // Every other field any earlier daemon sent (56a15e901 and the 044323c42..878173855 series: appResponding, bootId, checks.*, clock,
  // diskUsedPercent, lastBackupAt, events) is still a current field above; nothing else is tolerated.
  bootSeq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  // The kernel's boot id (/proc/sys/kernel/random/boot_id): a different value proves the home booted again (a power action finished).
  bootId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional(),
  events: z.array(z.object({
    // No free text: a heartbeat or alert must never be able to carry file content or a credential.
    type: z.enum(HOME_EVENT_TYPES), at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }).strict()).max(5).optional(),
}).strict();
export type HomeHealth = z.infer<typeof healthSchema>;

interface OpsEnv { ALERT_WEBHOOK_URL?: string }
type Fetcher = typeof fetch;

/** How a refused heartbeat's invalidation is retried (Astra AUTOCANARY-11 P1-1): as many attempts as the accept path gets chances, with a
 *  short backoff, before the route gives up and asks the home to resend soon (b3-control.ts heartbeat: 503, Retry-After). */
export const DROP_ATTEMPTS = 3;
export const DROP_BACKOFF_MS = [50, 250] as const;

/** Drops a report without reading it (Astra AUTOCANARY-10 P1 #3): an authenticated heartbeat the route rejected (a body that failed
 *  validation or was too large, a stale generation) is a negative event like any other. The epoch is bumped and the drop recorded in one
 *  statement, BEFORE the route answers, so a passing report stored earlier never stays eligible behind a report we refused to read.
 *  Retried (Astra AUTOCANARY-11 P1-1): DROP_ATTEMPTS attempts, DROP_BACKOFF_MS apart; the last failure is thrown. No row: no evidence. */
export async function dropHealth(env: Env, homeId: string, reason: string, now: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await env.DB.prepare(`UPDATE cloud_home_health SET evidence_epoch=evidence_epoch+1,report_epoch=NULL,drop_reason=?2,dropped_at=?3
        WHERE home_id=?1`).bind(homeId, reason, now).run();
      return;
    } catch (error) {
      if (attempt + 1 >= DROP_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, DROP_BACKOFF_MS[attempt]));
    }
  }
}

/** The evidence-epoch bump for a change of the home itself (Astra AUTOCANARY-11 P2-1, replacing the two D1 triggers of migration 0102:
 *  a trigger's row counted in the statement's meta.changes and made committed transitions report failure). A statement for the SAME batch
 *  as the change, placed after it: when the home's desired_state or generation is no longer `before`'s (the change happened), the epoch
 *  is bumped and the stored report and probe stop counting, so evidence from before the change never promotes the home. Every writer that
 *  changes a home's generation or desired_state adds it, except the promotion (checking to ready), whose batch re-checks the evidence at
 *  the epoch it read. `before` null: unconditional (a writer that does not know the prior row). */
export function homeChangeBump(db: D1Database, homeId: string, before: { desired_state: string; generation: number | null } | null,
  now: number): D1PreparedStatement {
  // ?2/?3 the prior state and generation (?3 null: not compared); ?5=0: no prior row known (machine rotation: a generation change).
  const generationMoved = "(?3 IS NOT NULL AND generation IS NOT ?3)";
  return db.prepare(`UPDATE cloud_home_health SET evidence_epoch=evidence_epoch+1,report_epoch=NULL,probe_epoch=NULL,dropped_at=?4,
      drop_reason=CASE WHEN ?5=0 THEN 'generation_change'
        ELSE COALESCE((SELECT CASE WHEN ${generationMoved} THEN 'generation_change' ELSE 'state_change' END FROM cloud_homes WHERE id=?1),
          'state_change') END
    WHERE home_id=?1 AND (?5=0 OR EXISTS(SELECT 1 FROM cloud_homes WHERE id=?1 AND (desired_state IS NOT ?2 OR ${generationMoved})))`)
    .bind(homeId, before?.desired_state ?? null, before?.generation ?? null, now, before ? 1 : 0);
}

/** Records one heartbeat's health. `generation` null (CP0): display health only, unguarded, as before; returns null.
 *
 *  Display (both paths; self-service appOutcome/liveAt, the watchdog): app_reported_at, app_ok and app_ok_at are ordered by OUR receipt
 *  time `now`: a strictly newer report replaces the outcome, a same-millisecond pair merges fail-closed (MIN) in either order (Astra
 *  AUTOCANARY-3 P2), and app_ok_at is the latest success seen whatever the arrival order (Astra AUTOCANARY-4 P2). The automatic canary
 *  never decides on that order.
 *
 *  Evidence (B3, `generation` set; Astra AUTOCANARY-10, replacing the home-persisted boot sequence, the retired-boot list, the restore rule
 *  and every bootMs or timestamp comparison of rounds 6-11): ordering is the control plane's evidence epoch alone, never the home's and
 *  never a clock. The row is written only while `generation` is still the home's (checked in the same statement). ONE statement then
 *  decides and records the report:
 *   - the row is of another generation (or new): it is reset for this one, evidence_epoch 0 and no evidence (report, probe); the report
 *     itself is not accepted (no epoch of this generation can have been acknowledged before the reset).
 *   - the report echoes the current epoch (health.evidenceEpoch = evidence_epoch, a compare-and-set in the statement): it is ACCEPTED: its
 *     outcome and checks are stored, tagged report_epoch = that epoch. A full PASS (the app answered, every check true, a rendered UI with
 *     its time, process and age, not a refused render) leaves the epoch; anything else bumps it (drop_reason the failure).
 *   - otherwise (no epoch: an older murage-control, one sending a legacy field, or a restarted one; a stale epoch: a delayed or replayed report, a report composed
 *     before a negative event): DROPPED: the epoch is bumped, report_epoch cleared, and its failing checks still lower the stored ones
 *     (fail-closed); its passes never count.
 *  A refused render (murage-control's own clock_ahead, a uiAt more than UI_AT_FUTURE_MAX_MS ahead of the home's clock sample or of ours, or
 *  the (uiInstance, uiAt) pair refused before: ui_rejected_at/_instance, kept for good) is a failing check.
 *  Returns the epoch after the statement (the heartbeat ack carries it; murage-control echoes it next time), or null when the home's
 *  generation moved while this was decided (then the epoch is bumped too). */
export async function recordHealth(env: Env, homeId: string, health: HomeHealth | undefined, now = Date.now(), fetcher?: Fetcher,
  generation: number | null = null): Promise<number | null> {
  if (!health) {
    // A B3 heartbeat without health carries no epoch: a dropped report.
    if (generation !== null) await dropHealth(env, homeId, "no_epoch", now);
    return null;
  }
  // A report carrying a legacy field (healthSchema: bootSeq) comes from a daemon older than evidence epochs: it holds no epoch, whatever
  // it says (Astra AUTOCANARY-11 P1-3).
  const echoed = health.bootSeq !== undefined ? null : health.evidenceEpoch ?? null;
  const app = health.appResponding;
  const checks = app === undefined ? undefined : health.checks;
  const flag = (value: boolean | undefined) => value === undefined ? null : value ? 1 : 0;
  const rendered = checks?.uiRenders !== undefined;
  const renderAt = rendered ? checks!.uiAt ?? null : null;
  const renderInstance = rendered ? checks!.uiInstance ?? null : null;
  const uiAge = renderAt !== null ? checks!.uiAgeMs ?? null : null;
  const refused = renderAt !== null && (checks!.uiReason === "clock_ahead" || renderAt > now + UI_AT_FUTURE_MAX_MS
    || (uiAge !== null && uiAge < -UI_AT_FUTURE_MAX_MS));
  const pass = app === true && checks?.uiBundle === true && checks.dataWritable === true && checks.uiRenders === true && !refused
    && renderAt !== null && renderInstance !== null && uiAge !== null && health.clock !== undefined;
  // Display: the report replaces the stored one when strictly newer by our receipt time, merges fail-closed at the same millisecond.
  const sameDisplay = "(excluded.generation IS NULL OR cloud_home_health.generation IS excluded.generation)";
  const newer = `(excluded.app_reported_at IS NOT NULL AND (cloud_home_health.app_reported_at IS NULL OR excluded.app_reported_at>cloud_home_health.app_reported_at))`;
  const tie = `(excluded.app_reported_at IS NOT NULL AND excluded.app_reported_at=cloud_home_health.app_reported_at)`;
  // A row written before app_ok existed: its outcome as self-service appOutcome reads it.
  const storedAppOk = `COALESCE(cloud_home_health.app_ok,CASE WHEN cloud_home_health.app_ok_at=cloud_home_health.app_reported_at THEN 1 ELSE 0 END)`;
  const display = `reported_at=excluded.reported_at,
      disk_used_percent=COALESCE(excluded.disk_used_percent,disk_used_percent),
      last_backup_at=COALESCE(excluded.last_backup_at,last_backup_at),
      app_ok_at=CASE WHEN NOT ${sameDisplay} THEN excluded.app_ok_at WHEN excluded.app_ok_at IS NULL THEN cloud_home_health.app_ok_at
        WHEN cloud_home_health.app_ok_at IS NULL THEN excluded.app_ok_at ELSE MAX(excluded.app_ok_at,cloud_home_health.app_ok_at) END,
      app_ok=CASE WHEN NOT ${sameDisplay} OR ${newer} THEN excluded.app_ok WHEN ${tie} THEN MIN(excluded.app_ok,${storedAppOk})
        ELSE cloud_home_health.app_ok END,
      app_reported_at=CASE WHEN NOT ${sameDisplay} OR ${newer} THEN excluded.app_reported_at ELSE cloud_home_health.app_reported_at END,
      boot_id=COALESCE(excluded.boot_id,boot_id),
      generation=excluded.generation`;
  // A new row of a B3 home starts at epoch 0 with no evidence; the report that creates it is not accepted (nothing acknowledged it).
  const insert = `INSERT INTO cloud_home_health (home_id,reported_at,disk_used_percent,last_backup_at,app_reported_at,app_ok_at,boot_id,generation,app_ok,
      drop_reason,dropped_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,CASE WHEN ?8 IS NULL THEN NULL ELSE 'new_generation' END,CASE WHEN ?8 IS NULL THEN NULL ELSE ?2 END WHERE (?8 IS NULL OR EXISTS(SELECT 1 FROM cloud_homes WHERE id=?1 AND generation=?8))
    ON CONFLICT(home_id) DO UPDATE SET ${display}`;
  const binds = [homeId, now, health.diskUsedPercent ?? null, health.lastBackupAt ?? null, app === undefined ? null : now,
    app === true ? now : null, health.bootId ?? null, generation, flag(app)];
  let epoch: number | null = null;
  if (generation === null) {
    await env.DB.prepare(insert).bind(...binds).run();
  } else {
    // ?10.. the report's evidence. A row of this generation that already holds the report's epoch (?19) accepts it; ?20 its full PASS.
    const same = "cloud_home_health.generation IS ?8";
    const repeatRefused = "(?13 IS NOT NULL AND ?13=cloud_home_health.ui_rejected_at AND ?14 IS cloud_home_health.ui_rejected_instance)";
    const accept = `(${same} AND ?19 IS NOT NULL AND cloud_home_health.evidence_epoch=?19)`;
    const passed = `(${accept} AND ?20=1 AND NOT ${repeatRefused})`;
    // Accepted: the report's value. Dropped: a failure (0) still lowers the stored value, a pass never raises it. Reset: no evidence.
    const check = (column: string, value: string) => `${column}=CASE WHEN NOT ${same} THEN NULL WHEN ${accept} THEN ${value}
        WHEN ${value}=0 THEN 0 ELSE cloud_home_health.${column} END`;
    const detail = (column: string, value: string) => `${column}=CASE WHEN NOT ${same} THEN NULL WHEN ${accept} THEN ${value}
        ELSE cloud_home_health.${column} END`;
    const sql = `${insert},
      ${check("ui_bundle_ok", "?10")},
      ${check("data_writable_ok", "?11")},
      ${check("ui_renders_ok", `CASE WHEN ${repeatRefused} THEN 0 ELSE ?12 END`)},
      ${detail("ui_rendered_at", "?13")},
      ${detail("ui_instance", "?14")},
      ${detail("ui_boot_id", "?15")},
      ${detail("ui_age_ms", "?16")},
      ${detail("app_sampled_at", "?17")},
      ${detail("report_at", "?2")},
      ui_rejected_at=CASE WHEN NOT ${same} OR ?18 IS NOT NULL THEN ?18 ELSE cloud_home_health.ui_rejected_at END,
      ui_rejected_instance=CASE WHEN NOT ${same} OR ?18 IS NOT NULL THEN CASE WHEN ?18 IS NULL THEN NULL ELSE ?14 END
        ELSE cloud_home_health.ui_rejected_instance END,
      report_epoch=CASE WHEN ${accept} THEN cloud_home_health.evidence_epoch ELSE NULL END,
      report_echo=CASE WHEN ?19 IS NULL THEN 0 ELSE 1 END,
      probe_epoch=CASE WHEN ${same} THEN cloud_home_health.probe_epoch END,
      probe_instance=CASE WHEN ${same} THEN cloud_home_health.probe_instance END,
      probe_ui_at=CASE WHEN ${same} THEN cloud_home_health.probe_ui_at END,
      drop_reason=CASE WHEN NOT ${same} THEN 'new_generation' WHEN ${passed} THEN cloud_home_health.drop_reason
        WHEN NOT ${accept} THEN CASE WHEN ?19 IS NULL THEN 'no_epoch' ELSE 'stale_epoch' END
        WHEN ${repeatRefused} THEN 'clock_ahead' ELSE ?21 END,
      dropped_at=CASE WHEN ${passed} THEN cloud_home_health.dropped_at ELSE ?2 END,
      evidence_epoch=CASE WHEN NOT ${same} THEN 0 WHEN ${passed} THEN cloud_home_health.evidence_epoch
        ELSE cloud_home_health.evidence_epoch+1 END
      RETURNING evidence_epoch`;
    const result = await env.DB.prepare(sql).bind(...binds, flag(checks?.uiBundle), flag(checks?.dataWritable),
      refused ? 0 : flag(checks?.uiRenders), renderAt, renderInstance, rendered ? health.bootId ?? null : null, uiAge,
      app !== undefined && health.clock ? health.clock.wallMs : null, refused ? renderAt : null,
      echoed, pass ? 1 : 0, refused ? "clock_ahead" : "failing_check").all<{ evidence_epoch: number }>();
    // Not written: the home's generation moved while this report was decided. Still a negative event.
    if (result.results.length === 1) epoch = result.results[0].evidence_epoch;
    else await dropHealth(env, homeId, "generation_mismatch", now);
  }
  for (const event of health.events ?? []) {
    const detail = `reported by the home, event time ${event.at}`;
    if (event.type === "restore.finished" || event.type === "restore.failed" || event.type === "restore.aborted") {
      await recordRestoreTerminal(env.DB, homeId, event.type, event.at, detail, now);
      continue;
    }
    // Every negotiated Home event commits with its receipt key. Mining keeps the legacy alert path.
    const keyed = event.type !== "abuse.mining_suspected";
    const opened = await raiseAlert(env, { homeId, kind: event.type, severity: "high", detail }, now, fetcher, keyed ? event.at : undefined, "sweep");
    // One open alert per home and kind. A second, distinct report while it is open (a different event time) is not dropped: the open row
    // keeps its id and delivery state and carries the LATEST event time. An older or repeated report changes nothing.
    if (!keyed && !opened) await env.DB.prepare(`UPDATE cloud_alerts SET detail=?1 WHERE home_id=?2 AND kind=?3 AND resolved_at IS NULL
      AND CAST(substr(detail, instr(detail, 'event time ') + 11) AS INTEGER) < ?4`).bind(detail, homeId, event.type, event.at).run();
  }
  return epoch;
}

const newHomeEventKey = "NOT EXISTS (SELECT 1 FROM home_event_keys WHERE home_id=? AND kind=? AND at=?)";
const insertHomeEventKey = `INSERT INTO home_event_keys (home_id,kind,at,seq,first_seen)
  SELECT ?,?,?,COALESCE(MAX(seq),0)+1,? FROM home_event_keys WHERE home_id=? AND kind=? ON CONFLICT DO NOTHING`;

async function recordRestoreTerminal(db: D1Database, homeId: string, kind: "restore.finished" | "restore.failed" | "restore.aborted",
  at: number, detail: string, now: number) {
  const key = [homeId, kind, at];
  // Replaying a terminal event cannot close a later stuck page.
  await db.batch([
    db.prepare(`UPDATE cloud_alerts SET resolved_at=?,resolve_notice_due=1 WHERE home_id=? AND kind='restore.stuck'
      AND resolved_at IS NULL AND ${newHomeEventKey}`).bind(now, homeId, ...key),
    ...(kind === "restore.finished" ? [] : [
      db.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at,delivered_at)
        SELECT ?,?,?,'high',?,?,? WHERE ${newHomeEventKey} ON CONFLICT DO NOTHING`)
        .bind(crypto.randomUUID(), homeId, kind, detail, now, now, ...key),
      db.prepare(`UPDATE cloud_alerts SET detail=? WHERE home_id=? AND kind=? AND resolved_at IS NULL
        AND CAST(substr(detail, instr(detail, 'event time ') + 11) AS INTEGER) < ? AND ${newHomeEventKey}`)
        .bind(detail, ...key, ...key),
    ]),
    db.prepare(insertHomeEventKey).bind(...key, now, homeId, kind),
  ]);
}

/** Opens an alert unless one of this kind is already open for the home and only records it (Astra AUTOCANARY-6 P2): no network. The
 *  monitoring sweep delivers it (its bounded retry of undelivered alerts). `guard` (a SELECT, with its binds) must find a row in the same
 *  statement, so an alert whose reason went away concurrently is never opened. True when a row was inserted. */
export async function persistAlert(env: Env, alert: { homeId: string; kind: string; severity: string; detail: string }, now: number,
  guard?: { sql: string; binds: unknown[] }): Promise<boolean> {
  const result = await env.DB.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at) SELECT ?,?,?,?,?,?
    WHERE ${guard ? `EXISTS(${guard.sql})` : "1"} ON CONFLICT DO NOTHING`)
    .bind(crypto.randomUUID(), alert.homeId, alert.kind, alert.severity, alert.detail, now, ...(guard?.binds ?? [])).run();
  return result.meta.changes === 1;
}

/** Resolves the open alert of this kind for the home without any network (Astra AUTOCANARY-6 P2): it marks the resolution notice due
 *  (resolve_notice_due) and the monitoring sweep sends it. A statement, so a caller can make it part of its own batch. */
export function resolveAlertStatement(db: D1Database, homeId: string, kind: string, now: number): D1PreparedStatement {
  return db.prepare("UPDATE cloud_alerts SET resolved_at=?,resolve_notice_due=1 WHERE home_id=? AND kind=? AND resolved_at IS NULL")
    .bind(now, homeId, kind);
}

/** Persist-only variant of raiseAlert: the INSERT as a statement, for the caller's own atomic batch (the alert commits with the state it
 *  reports, or not at all). Same row and dedupe as raiseAlert (one open alert per home and kind: ON CONFLICT DO NOTHING keeps the open one),
 *  but no delivery here: the row is left undelivered (delivered_at NULL) and sweepMonitoring's retry of undelivered alerts sends it later in
 *  the invocation (and on every later one until delivered or MAX_DELIVERY_ATTEMPTS). No network. */
export function alertStatement(db: D1Database, alert: { homeId: string; kind: string; severity: string; detail: string }, now: number): D1PreparedStatement {
  return db.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`).bind(crypto.randomUUID(), alert.homeId, alert.kind, alert.severity, alert.detail, now);
}

/** Astra MAILRETRY-11: an alert of ONE subject (a payment id) of a kind (provision.failed), for the caller's atomic batch. One open row per
 *  home, kind and subject (cloud_alerts_open, migration 0106): an open alert of the same kind for ANOTHER subject is left exactly as it is
 *  (open, delivered once on its own by sweepMonitoring, never closed as if resolved, its text never copied: Astra MAILRETRY-11 P2-B). The new
 *  row only references those by id ("earlier payment <subject> also failed; see alert <id>"). It is inserted only when `gateSql` (a
 *  condition binding `gateBinds`) holds, i.e. the subject's own obligation was just recorded by this batch, with the usual shape
 *  (delivered_at NULL, delivery_attempts 0), which sweepMonitoring delivers later. One delivery per row, so one per fact. No network. */
export function subjectAlertStatements(db: D1Database, alert: { homeId: string; kind: string; severity: string; detail: string; subject: string;
    /** How the detail refers to another open alert of the kind: "earlier <noun> <subject> <verb>; see alert <id>" (default: payment, also failed). */
    earlier?: { noun: string; verb: string } },
  gateSql: string, gateBinds: unknown[], now: number): D1PreparedStatement[] {
  return [
    db.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at,subject)
      SELECT ?,?,?,?,? || COALESCE((SELECT ' | ' || group_concat('earlier ' || ? || ' ' || CASE WHEN a.subject<>'' THEN a.subject ELSE '(unrecorded)' END
          || ' ' || ? || '; see alert ' || a.id, ' | ') FROM cloud_alerts a WHERE a.home_id=? AND a.kind=? AND a.subject<>?),''),?,?
      WHERE ${gateSql} ON CONFLICT DO NOTHING`)
      .bind(crypto.randomUUID(), alert.homeId, alert.kind, alert.severity, alert.detail, alert.earlier?.noun ?? "payment", alert.earlier?.verb ?? "also failed",
        alert.homeId, alert.kind, alert.subject, now, alert.subject, ...gateBinds),
  ];
}

/** Opens an alert unless one of this kind is already open for the home. Two tiers (alert-tiers.ts): a digest kind is only recorded, handled
 *  at once and never posted; a page kind is recorded and its group is delivered now (sweepPages: one page per cause, with the group's
 *  thresholds and rate limits), not one message per row. */
export async function raiseAlert(env: Env, alert: { homeId: string; kind: string; severity: string; detail: string }, now = Date.now(), fetcher?: Fetcher, eventAt?: number, delivery: "inline" | "sweep" = "inline") {
  const id = crypto.randomUUID();
  let inserted: boolean;
  if (eventAt !== undefined) {
    // The replay key, alert and latest detail commit together. A known key changes neither alert nor detail.
    const key = [alert.homeId, alert.kind, eventAt];
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at) SELECT ?,?,?,?,?,?
        WHERE ${newHomeEventKey} ON CONFLICT DO NOTHING`)
        .bind(id, alert.homeId, alert.kind, alert.severity, alert.detail, now, ...key),
      env.DB.prepare(`UPDATE cloud_alerts SET detail=? WHERE home_id=? AND kind=? AND resolved_at IS NULL
        AND CAST(substr(detail, instr(detail, 'event time ') + 11) AS INTEGER) < ? AND ${newHomeEventKey}`)
        .bind(alert.detail, ...key, ...key),
      env.DB.prepare(insertHomeEventKey).bind(...key, now, alert.homeId, alert.kind),
    ]);
    if (results[2].meta.changes !== 1) return "duplicate" as const;
    inserted = results[0].meta.changes === 1;
  } else {
    const result = await env.DB.prepare(`INSERT INTO cloud_alerts (id,home_id,kind,severity,detail,raised_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).bind(id, alert.homeId, alert.kind, alert.severity, alert.detail, now).run();
    inserted = result.meta.changes === 1;
  }
  if (!inserted) return false;
  if (!isPageKind(alert.kind)) {
    await env.DB.prepare("UPDATE cloud_alerts SET delivered_at=? WHERE id=? AND delivered_at IS NULL").bind(now, id).run();
    return true;
  }
  // Heartbeat intake commits the alert and replay key before replying. An undelivered cloud_alerts row is the durable page obligation;
  // sweepMonitoring sends it with the existing retry claim, stable Idempotency-Key and atomic hourly reservation. No background task is required.
  if (delivery === "inline" && (env as OpsEnv).ALERT_WEBHOOK_URL) await deliverPages(env, now, fetcher).catch(() => undefined);
  return true;
}

/** The page tier's delivery: sweepPages over this module's bounded, https-only post. */
export function deliverPages(env: Env, now: number, fetcher?: Fetcher) {
  return sweepPages(env, now, (payload, key) => post(env, payload, fetcher, key), MAX_DELIVERY_ATTEMPTS, ALERT_STAGE_MS);
}

/** Resolves the open alert of this kind for the home; its ".resolved" notice is owed (resolve_notice_due) until a send of it succeeds
 *  (Astra AUTOCANARY-7 P2): sent now, and on failure retried by the monitoring sweep. */
export async function resolveAlert(env: Env, homeId: string, kind: string, now: number, fetcher?: Fetcher) {
  const open = await env.DB.prepare("SELECT id FROM cloud_alerts WHERE home_id=? AND kind=? AND resolved_at IS NULL").bind(homeId, kind).first<{ id: string }>();
  if (!open) return;
  const r = await env.DB.prepare("UPDATE cloud_alerts SET resolved_at=?,resolve_notice_due=1 WHERE id=? AND resolved_at IS NULL").bind(now, open.id).run();
  // The resolve message is the group's (sweepPages), not one per row: the row's own notice is cleared by the next sweep.
  void r; void fetcher;
}

/**
 * Resolves an open alert only if `guardSql` (a SELECT that finds a reason to keep it open) returns no row, checked inside the same UPDATE
 * so another worker cannot slip a new reason in between a read and the close. Notifies only when the UPDATE actually closed a row; the
 * notice is owed until a send succeeds (resolve_notice_due, retried by the monitoring sweep).
 */
export async function resolveAlertUnless(env: Env, homeId: string, kind: string, now: number, guardSql: string, fetcher?: Fetcher) {
  const closed = await env.DB.prepare(`UPDATE cloud_alerts SET resolved_at=?,resolve_notice_due=1 WHERE home_id=? AND kind=? AND resolved_at IS NULL
    AND NOT EXISTS (${guardSql}) RETURNING id`).bind(now, homeId, kind).all<{ id: string }>();
  void closed; void fetcher;   // the resolve message is the group's (sweepPages)
}

/** The persist-only variant of resolveAlertUnless (claimed delivery): the guarded UPDATE marks the resolution notice due and sends nothing;
 *  sweepMonitoring delivers it, once. No network. */
export async function persistResolveUnless(env: Env, homeId: string, kind: string, now: number, guardSql: string): Promise<void> {
  await env.DB.prepare(`UPDATE cloud_alerts SET resolved_at=?,resolve_notice_due=1 WHERE home_id=? AND kind=? AND resolved_at IS NULL
    AND NOT EXISTS (${guardSql})`).bind(now, homeId, kind).run();
}

/** Webhook body always carries a `text` field, which Slack, Discord and most relays accept; a Telegram or email relay can map it.
 *  `idempotencyKey` (Astra AUTOCANARY-7 P2) names the notification (alert id and what about it is notified): it rides as the
 *  Idempotency-Key header (the body keeps its fixed fields), so a relay that dedupes makes a repeated send of the same notification harmless. */
export async function post(env: Env, payload: Record<string, unknown>, fetcher?: Fetcher, idempotencyKey?: string): Promise<boolean> {
  const url = (env as OpsEnv).ALERT_WEBHOOK_URL;
  if (!url) return false;
  try {
    if (new URL(url).protocol !== "https:") return false;
    // Bounded (Astra AUTOCANARY-6 P2): aborted after ALERT_POST_TIMEOUT_MS, and given up on then even if the fetch ignores the abort.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(false); }, ALERT_POST_TIMEOUT_MS); });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    try {
      return await Promise.race([(fetcher ?? fetch)(url, { method: "POST", headers,
        body: JSON.stringify(payload), signal: controller.signal })
        .then((response) => response.ok, () => false), timeout]);
    } finally { clearTimeout(timer); }
  } catch { return false; }
}

/** A short stable digest of an alert's contents, so each revision of an alert is its own notification. */
function revision(detail: string | null): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < (detail ?? "").length; i++) { h ^= (detail ?? "").charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}
/** The claim (and retry backoff) a send takes, in SQL over the attempts made before it: 1 min, doubling, at most an hour. Always well
 *  past ALERT_POST_TIMEOUT_MS, so a claim never lapses while its send can still be running. */
const claimFor = (attempts: string) => `MIN(60000*(1<<MIN(${attempts},6)),3600000)`;
/** The claim must still cover the whole send when it starts (Astra AUTOCANARY-8 P2): a send that could outlive its claim is skipped, its
 *  claim lapses and a later sweep retries it, so another worker can never take the same notification while this POST is outstanding. */
const claimCovers = (claimUntil: number | null | undefined) =>
  typeof claimUntil === "number" && Date.now() + ALERT_POST_TIMEOUT_MS < claimUntil;

/** Sends one alert under a recoverable claim (Astra AUTOCANARY-7 P2): the claim (delivery_claim_until) and the attempt are recorded
 *  before the send, so a concurrent sweep never sends it at the same time, and a send that failed, timed out or whose worker died is
 *  retried once the claim lapses. Only a successful send acknowledges it. `sentDetail` (compared null-safe, Astra WP3-4 #3) is the
 *  contents this send carries: the alert is marked delivered only if its stored contents are still exactly those (Astra WP5-6 #3).
 *  Contents that changed while the send was outstanding (an order added to the list, a new revision, which resets delivery_attempts to
 *  0 and so frees the claim) stay due, and the next sweep sends the new contents. True when this call delivered it. */
export async function deliver(env: Env, id: string, sentDetail: string, payload: Record<string, unknown>, now: number, fetcher?: Fetcher): Promise<boolean> {
  // The claim is dated by Date.now() when it is written, never by a caller's `now` (Astra AUTOCANARY-8/9 P2: a long-running caller's
  // `now` is stale), and re-checked against Date.now() before the POST. `now` only stamps delivered_at.
  const claimed = await env.DB.prepare(`UPDATE cloud_alerts SET delivery_claim_until=?2+${claimFor("delivery_attempts")},delivery_attempts=delivery_attempts+1
    WHERE id=?1 AND detail IS ?3 AND delivered_at IS NULL AND delivery_attempts<?4
      AND (delivery_claim_until IS NULL OR delivery_claim_until<=?2 OR delivery_attempts=0) RETURNING delivery_claim_until`)
    .bind(id, Date.now(), sentDetail, MAX_DELIVERY_ATTEMPTS).all<{ delivery_claim_until: number }>();
  if (claimed.results.length !== 1 || !claimCovers(claimed.results[0].delivery_claim_until)) return false;
  const ok = await post(env, payload, fetcher, `alert:${id}:${revision(sentDetail)}`);
  if (ok) await env.DB.prepare("UPDATE cloud_alerts SET delivered_at=?,delivery_claim_until=NULL WHERE id=? AND detail IS ?").bind(now, id, sentDetail).run();
  return ok;
}

/** The per-row resolution send. No longer called by the sweep or by resolveAlert: a closed GROUP posts one resolve message (sweepPages), so a
 *  row's own notice is cleared, not sent. Kept for its claim and retry tests and for a caller that needs a one-off row notice.
 *  Sends one owed resolution notice under the same kind of claim (resolve_claim_until, resolve_attempts; Astra AUTOCANARY-7 P2): owed
 *  until a send succeeds, retried after the claim lapses, never sent by two sweeps at once. */
export async function deliverResolution(env: Env, a: { id: string; home_id: string; kind: string; resolved_at: number }, now: number,
  fetcher?: Fetcher): Promise<boolean> {
  if (!(env as OpsEnv).ALERT_WEBHOOK_URL) return false;
  const claimed = await env.DB.prepare(`UPDATE cloud_alerts SET resolve_claim_until=?2+${claimFor("resolve_attempts")},resolve_attempts=resolve_attempts+1
    WHERE id=?1 AND resolve_notice_due=1 AND resolve_attempts<?3 AND (resolve_claim_until IS NULL OR resolve_claim_until<=?2)
    RETURNING resolve_claim_until`).bind(a.id, Date.now(), MAX_DELIVERY_ATTEMPTS).all<{ resolve_claim_until: number }>();
  if (claimed.results.length !== 1 || !claimCovers(claimed.results[0].resolve_claim_until)) return false;
  const ok = await post(env, { kind: `${a.kind}.resolved`, severity: "info", homeId: a.home_id,
    text: `[murage-cloud] ${a.kind} resolved home=${a.home_id}`, at: a.resolved_at }, fetcher, `alert:${a.id}:resolved`);
  if (ok) await env.DB.prepare("UPDATE cloud_alerts SET resolve_notice_due=NULL,resolve_claim_until=NULL WHERE id=?").bind(a.id).run();
  return ok;
}

interface Row { home_id: string; last_seen: number | null; disk: number | null; backup: number | null; since: number }

/** Called from the 5-minute cron. Each step is independent so one failure cannot silence the rest. */
export async function sweepMonitoring(env: Env, now = Date.now(), fetcher?: Fetcher) {
  const homes = await env.DB.prepare(`
    SELECT h.id AS home_id, h.heartbeat_at AS last_seen, x.disk_used_percent AS disk, x.last_backup_at AS backup, h.updated_at AS since
      FROM cloud_homes h LEFT JOIN cloud_home_health x ON x.home_id=h.id
      WHERE h.desired_state='ready' AND h.observed_state='ready'
    UNION ALL
    SELECT m.id, c.heartbeat_at, x.disk_used_percent, x.last_backup_at, m.created_at
      FROM cloud_machines m JOIN cloud_cp0_control c ON c.machine_id=m.id AND c.generation=m.generation
      LEFT JOIN cloud_home_health x ON x.home_id=m.id
      WHERE m.state='active' AND NOT EXISTS (SELECT 1 FROM cloud_homes WHERE id=m.id)`).all<Row>();
  // Alerts and resolutions are only recorded here; the delivery stage below sends them, bounded, so a stalled webhook never makes this
  // loop (or the cron) wait on one send per home.
  const record = (homeId: string, kind: string, severity: string, detail: string) => persistAlert(env, { homeId, kind, severity, detail }, now);
  const resolve = (homeId: string, kind: string) => resolveAlertStatement(env.DB, homeId, kind, now).run();
  for (const home of homes.results) {
    const seen = home.last_seen ?? home.since;
    if (now - seen > HEARTBEAT_MISS_MS) {
      await record(home.home_id, "home.heartbeat_missed", "high", `no heartbeat for ${Math.floor((now - seen) / 60_000)} min`);
    } else await resolve(home.home_id, "home.heartbeat_missed");
    if (home.disk !== null && home.disk >= DISK_ALERT_PERCENT) {
      await record(home.home_id, "home.disk_high", "medium", `data volume ${home.disk}% full`);
    } else if (home.disk !== null) await resolve(home.home_id, "home.disk_high");
    // A home that reports backups but has not completed one for 26 h; homes not yet reporting a backup are skipped.
    if (home.backup !== null && now - home.backup > BACKUP_STALE_MS) {
      await record(home.home_id, "home.backup_stale", "medium", `last backup ${Math.floor((now - home.backup) / 3_600_000)} h ago`);
    } else if (home.backup !== null) await resolve(home.home_id, "home.backup_stale");
  }
  // The delivery stage, two tiers (ALERTS-TWO-TIER-DESIGN.md). Digest rows are never posted: they are marked handled, so the backlog never
  // counts them, and they reach Sean in the daily digest. Resolution notices are owed per group, not per row: a row's own notice is
  // cleared, and a group that closes posts one resolve message (sweepPages). Page rows are delivered as one message per group, under the
  // group's own claim and retry backoff (MAX_DELIVERY_ATTEMPTS), with the re-page and hourly limits.
  await handleDigestRows(env, now);
  // The compromise watch ends silently: no resolve notice, and its group closes without an all-clear (PAGE_GROUPS silentClose). The daily
  // digest says it aged out unconfirmed (agedOutLines).
  await env.DB.prepare("UPDATE cloud_alerts SET resolved_at=?,ageout_notice=1 WHERE kind=? AND resolved_at IS NULL AND raised_at<?")
    .bind(now, PROVIDER_ACTION_UNEXPECTED_ALERT, now - PROVIDER_ACTION_OPEN_MS).run();
  await env.DB.prepare("UPDATE cloud_alerts SET resolve_notice_due=NULL,resolve_claim_until=NULL WHERE resolve_notice_due=1").run();
  // The backlog alert: undelivered page rows, counted first so alerts.backlog itself is opened (or resolved) before delivery. It is a
  // digest item; only a huge backlog (ALERT_BACKLOG_HUGE_AT) is also a page.
  const waiting = await env.DB.prepare(`SELECT COUNT(*) AS n FROM cloud_alerts WHERE delivered_at IS NULL AND resolved_at IS NULL
    AND NOT (home_id='ops' AND kind IN (?1,?2))`).bind(ALERT_BACKLOG_ALERT, ALERT_BACKLOG_HUGE_ALERT).first<{ n: number }>();
  if ((waiting?.n ?? 0) > ALERT_SEND_LIMIT) {
    await persistAlert(env, { homeId: "ops", kind: ALERT_BACKLOG_ALERT, severity: "high",
      detail: `more than ${ALERT_SEND_LIMIT} alerts wait to be delivered` }, now);
  } else await resolveAlertStatement(env.DB, "ops", ALERT_BACKLOG_ALERT, now).run();
  if ((waiting?.n ?? 0) > ALERT_BACKLOG_HUGE_AT) {
    await persistAlert(env, { homeId: "ops", kind: ALERT_BACKLOG_HUGE_ALERT, severity: "high",
      detail: `more than ${ALERT_BACKLOG_HUGE_AT} alerts wait to be delivered` }, now);
  } else await resolveAlertStatement(env.DB, "ops", ALERT_BACKLOG_HUGE_ALERT, now).run();
  await handleDigestRows(env, now);   // the backlog alerts just opened are digest or page rows of their own
  if ((env as OpsEnv).ALERT_WEBHOOK_URL) await deliverPages(env, now, fetcher);
  await dailySummary(env, homes.results, now, fetcher);
  await env.DB.prepare("DELETE FROM cloud_alerts WHERE resolved_at IS NOT NULL AND ageout_notice IS NULL AND resolved_at<?").bind(now - ALERT_RETENTION_MS).run();
  // Acceptance order, separately for each home and kind. Neither event time nor wall time defines this window.
  await env.DB.prepare(`DELETE FROM home_event_keys WHERE (home_id,kind,at) IN (
    SELECT home_id,kind,at FROM (
      SELECT home_id,kind,at,ROW_NUMBER() OVER (PARTITION BY home_id,kind ORDER BY seq DESC) AS position
      FROM home_event_keys
    ) WHERE position > 128
  )`).run();
}

async function dailySummary(env: Env, homes: Row[], now: number, fetcher?: Fetcher) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (new Date(now).getUTCHours() < SUMMARY_HOUR_UTC) return;
  const last = await env.DB.prepare("SELECT value FROM cloud_ops_state WHERE key='daily_summary_day'").first<{ value: string }>();
  if (last?.value === day) return;
  // The daily digest. First line: "Nothing needs you today." or "N things need you:" and the open page groups. Then the fleet, the last 24 h
  // by kind, and the open digest items grouped by kind. On Mondays, the weekly review of every page kind.
  const byKind = await env.DB.prepare("SELECT kind,COUNT(*) AS n FROM cloud_alerts WHERE raised_at>? GROUP BY kind ORDER BY n DESC,kind")
    .bind(now - 86_400_000).all<{ kind: string; n: number }>();
  const total = byKind.results.reduce((n, k) => n + k.n, 0);
  const disk = homes.filter((h) => h.disk !== null && h.disk >= DISK_ALERT_PERCENT).length;
  const noBackup = homes.filter((h) => h.backup === null || now - h.backup > BACKUP_STALE_MS).length;
  const stale = homes.filter((h) => now - (h.last_seen ?? h.since) > HEARTBEAT_MISS_MS).length;
  const shown = byKind.results.slice(0, 25);
  const openDigest = await openDigestLines(env);
  const aged = await agedOutLines(env);
  const lines = [...await needsYouLines(env), ...aged.lines, "",
    `Daily digest ${day}: ${homes.length} homes, ${stale} silent, ${disk} disk >= ${DISK_ALERT_PERCENT}%, ${noBackup} without a fresh backup.`,
    `Alerts in 24 h: ${total}${shown.length ? ` (${shown.map((k) => `${k.kind}=${k.n}`).join(", ")}${byKind.results.length > shown.length ? `, ${byKind.results.length - shown.length} more kinds` : ""})` : ""}.`,
    openDigest.length ? "Open items:" : "Open items: none.", ...openDigest.slice(0, 40).map((l) => `- ${l}`),
    ...(openDigest.length > 40 ? [`- and ${openDigest.length - 40} more kinds`] : [])];
  if (new Date(now).getUTCDay() === 1) lines.push("", ...await weeklyReviewLines(env, now));
  const text = lines.join("\n");
  // Mark the day only if it was delivered, so a down webhook retries on the next tick.
  const delivered = await post(env, { kind: "daily.summary", severity: "info", text, at: now }, fetcher, `daily:${day}`);
  if (delivered) await clearAgedOut(env, aged.ids);   // the age-out notice is owed until a digest that carried it got a 2xx
  if (delivered || !(env as OpsEnv).ALERT_WEBHOOK_URL) {
    await env.DB.prepare("INSERT INTO cloud_ops_state (key,value) VALUES ('daily_summary_day',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(day).run();
  }
}
