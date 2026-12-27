// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The issues on the Health screen: identical ones folded to one line with a count and the time, each line answering
// what happened, does it matter, what can I do. Every sentence comes from fixed tables (health-guide.ts); nothing an
// input wrote is shown, except the deletion lines, which are the server's own fixed sentences (ownerNoticeText).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Loader } from "lucide-react";
import { api, useStore, useStoreIfAny } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useDesktopSurface } from "@/lib/use-surface";
import { Count } from "@/components/ui/Badge";
import { ActionLine, Button, useButtonAction, type ButtonAction } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Notice } from "@/components/ui/Notice";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { owedSettingsLines, retryResultLine, type OwedLine } from "@/lib/deletion-notes";
import { foldHealthRows, type HealthFold } from "../../../shared/health-levels";
import {
  HEALTH_COPY, ageLabel, durationLabel, healthTitle, recoveredLine,
  type HealthDigest, type HealthIssue, type HealthIssuesResponse, type IssueState, type NextAction, type Resolution,
} from "../../../shared/sentinel-view";
import { foldTimeLine, goLabel, healthGuide, settingsPagesHere } from "./health-guide";
import { FIT } from "./HealthNeedCard";

/** On a card whose rows say what to do: no sentence is cut, however long the language or narrow the page. Where the
 * buttons drop under the text, the arrow stays beside the text. */
export const NO_CUT = "[&_.lk-card-head]:flex-wrap @max-[519px]/lk-page:[&_.lk-row-acts]:order-1 [&_.lk-row-title>*]:line-clamp-none [&_.lk-row-meta]:line-clamp-none [&_.lk-row-acts]:max-w-full";

/** One state's issues, every page, newest-highest first. Health that moves between pages starts again from the top. */
export async function readHealthIssues(state: "open" | "resolved", signal?: AbortSignal, read: typeof api = api): Promise<HealthIssue[]> {
  for (let attempt = 0; ; attempt++) {
    const items: HealthIssue[] = [];
    let after: string | null = null;
    try {
      for (let page = 0; page < 4; page++) {
        const params: URLSearchParams = new URLSearchParams({ state, limit: "50" });
        if (after) params.set("after", after);
        const answer = await read(`/api/sentinel/issues?${params}`, { signal }) as HealthIssuesResponse;
        if (!answer.ok) throw new Error(answer.reason);
        items.push(...answer.items);
        after = answer.next;
        if (!after) break;
      }
      return items;
    } catch (cause) {
      if ((cause as { status?: number })?.status !== 409 || attempt >= 2) throw cause;
    }
  }
}

/** The most pages the snapshot reads: at most 256 issue rows of a few hundred bytes each, so 12 pages of up to 64 KiB hold them; more is read as unavailable, never as a shorter list. */
export const HEALTH_ISSUE_PAGES = 12;

/** The same read for the Health snapshot: also the store revision, which every page must agree on (a page that moved
 * on is read again from the top, then fails as a 409, so the snapshot never mixes two moments). */
export async function readHealthIssuesAt(state: "open" | "resolved", signal?: AbortSignal, read: typeof api = api): Promise<{ items: HealthIssue[]; storeRevision: number }> {
  for (let attempt = 0; ; attempt++) {
    const items: HealthIssue[] = [];
    let after: string | null = null;
    let storeRevision: number | null = null;
    try {
      for (let page = 0; page < HEALTH_ISSUE_PAGES; page++) {
        const params: URLSearchParams = new URLSearchParams({ state, limit: "50" });
        if (after) params.set("after", after);
        const answer = await read(`/api/sentinel/issues?${params}`, { signal }) as HealthIssuesResponse;
        if (!answer.ok) throw new Error(answer.reason);
        if (storeRevision !== null && answer.storeRevision !== storeRevision) throw Object.assign(new Error("refresh"), { status: 409 });
        storeRevision = answer.storeRevision;
        items.push(...answer.items);
        after = answer.next;
        if (!after) break;
      }
      // A list that still has a continuation is a prefix, never the whole: the snapshot must not certify an all-clear on it.
      if (after) throw new Error("incomplete");
      return { items, storeRevision: storeRevision ?? 0 };
    } catch (cause) {
      if ((cause as { status?: number })?.status !== 409 || attempt >= 2) throw cause;
    }
  }
}

/** The issues as the owner sees them: an issue shown under another issue's line (presentedBy) adds no line. */
export const healthFolds = (issues: readonly HealthIssue[]): HealthFold<HealthIssue>[] => foldHealthRows(issues.filter((issue) => !issue.presentedBy));

/** The recovery state in plain words. Only an observed recovery is ever "Recovered". */
export function recoveryLabel(state: IssueState, resolution?: Resolution): string {
  if (state === "open") return HEALTH_COPY.open;
  if (state === "recovering") return t("ux.l2b.health.improving");
  if (resolution === "observed-recovery") return HEALTH_COPY.recovered;
  if (resolution === "policy-ended") return "Closed after the setting changed";
  return "Closed, the source is no longer in use";
}

/** The most an issue group says about what is left to clear: engines share a deletion, so these never add up. */
export function deletionFigures(rows: readonly HealthIssue[]): { pending: number; oldestHours: number | null } {
  let pending = 0;
  let oldestHours: number | null = null;
  for (const row of rows) {
    pending = Math.max(pending, row.metrics?.pending ?? 0);
    const hours = row.metrics?.oldestPendingHours;
    if (typeof hours === "number") oldestHours = Math.max(oldestHours ?? 0, hours);
  }
  return { pending, oldestHours };
}

/** Try again now shows only where it can change something: on the computer that holds the files, for a line that is
 * neither waiting for an engine to close nor for Murage's next update. */
export function deletionCanRetry(note: { lines?: OwedLine[] } | null | undefined, desktop: boolean): boolean {
  return desktop && (note?.lines ?? []).some((line) => line.tryAgain && !line.byItself && !line.waitsForUpdate);
}

/** "Does it matter" for deleted conversations, by what the lines are waiting for: a line that waits for Murage's next
 * update is not finished by itself. */
export function deletionMattersKey(note: { lines?: OwedLine[] } | null | undefined): LocaleKey {
  const owed = (note?.lines ?? []).filter((line) => line.tryAgain);
  const waiting = owed.filter((line) => line.waitsForUpdate).length;
  if (!waiting) return "ux.l2b.health.issue.deletion.matters";
  return waiting === owed.length ? "ux.l2b.health.issue.deletion.mattersUpdate" : "ux.l2b.health.issue.deletion.mattersSomeUpdate";
}

/** Try again now for the engine copies of deleted conversations, and its answer (which tells a copy that stays). On the Health screen and
 * on the Engines page in Settings: packaged macOS pauses Sentinel, so the Health issue may never be raised there (H282). The answer stays shown
 * after the owed lines clear, so this renders even with nothing owed. */
export function DeletionRetry({ onChanged }: { onChanged?: () => void }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const canRetry = deletionCanRetry(state.owedNote, desktop === true);
  const retry = async () => {
    setBusy(true); setSaid(null);
    try {
      const answer = await api("/api/deletions/retry", { method: "POST", body: "{}" }) as { result?: unknown; notices?: unknown; rev?: unknown };
      dispatch({ type: "deletionOwed", notices: answer?.notices, rev: answer?.rev, answer: true });
      setSaid(retryResultLine(answer?.result));
      onChanged?.();
    } catch { setSaid(t("ux.l2b.health.deletion.retryFailed")); } finally { setBusy(false); }
  };
  // What the retry did is a sentence of its own (a copy may stay), so the button never says it is done.
  const action: ButtonAction = { phase: busy ? "pending" : "idle", error: null, run: retry as ButtonAction["run"], words: { working: t("ux.l2b.health.deletion.trying"), done: t("ux.l2b.health.deletion.retry") } };
  return <>
    {canRetry && <div className="mt-2"><Button className={FIT} action={action}>{t("ux.l2b.health.deletion.retry")}</Button></div>}
    {said && <p role="status" className="mt-2 text-ink-secondary">{said}</p>}
  </>;
}

/** What is left of deleted conversations, in Murage's own words, and Try again now while a retry can change something. */
function DeletionState({ fold, onChanged }: { fold: HealthFold<HealthIssue>; onChanged?: () => void }) {
  const { state } = useStore();
  const lines = owedSettingsLines(state.owedNote);
  const { pending, oldestHours } = deletionFigures(fold.rows);
  return <>
    {lines.length > 0
      ? <ul className="mt-2 space-y-1 text-ink-secondary">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
      : pending > 0 && state.owedRev === 0 && <p className="mt-2 text-ink-secondary">{oldestHours === null ? t("ux.l2b.health.deletion.pendingNoAge", { n: pending }) : t("ux.l2b.health.deletion.pending", { n: pending, age: durationLabel(oldestHours * 3_600_000) })}</p>}
    <DeletionRetry onChanged={onChanged} />
  </>;
}

/** What happened, does it matter, what can I do, and since when: the whole of an issue, on request. */
export function HealthFoldDetails({ fold, now }: { fold: HealthFold<HealthIssue>; now: number }) {
  const guide = healthGuide(fold.titleKey);
  // The Inbox renders these rows with no store around them too (its own page fixtures).
  const owedNote = useStoreIfAny()?.state.owedNote;
  const matters = guide.action.kind === "retry-deletions" ? deletionMattersKey(owedNote) : guide.matters;
  const improving = fold.rows.every((row) => row.state === "recovering");
  return <div className="space-y-2 py-1 text-[13px]">
    <dl className="space-y-2">
      <div><dt className="lk-meta">{t("ux.l2b.health.q.happened")}</dt><dd className="text-ink">{t(guide.happened)}</dd></div>
      <div><dt className="lk-meta">{t("ux.l2b.health.q.matters")}</dt><dd className="text-ink">{t(matters)}</dd></div>
      <div><dt className="lk-meta">{t("ux.l2b.health.q.canDo")}</dt><dd className="text-ink">{t(guide.canDo)}</dd></div>
    </dl>
    <p className="lk-meta">{foldTimeLine(fold.issues, ageLabel(fold.lastSeenAt, now))}{improving ? `. ${t("ux.l2b.health.improving")}` : ""}</p>
    <p className="lk-meta">{fold.count === 1 ? t("ux.l2b.health.seenOnce", { age: ageLabel(fold.firstSeenAt, now) }) : t("ux.l2b.health.seen", { n: fold.count, age: ageLabel(fold.firstSeenAt, now) })}</p>
  </div>;
}

/** One issue as a row that opens in place. `fix`: the Health page's button for this check, in place of the go button.
 * `extra`: how that press went, and Ask your bot. */
export function HealthFoldRow({ fold, now, lead, onGo, onChanged, fix, extra }: { fold: HealthFold<HealthIssue>; now: number; lead?: ReactNode; onGo?: (to: NextAction) => void; onChanged?: () => void; fix?: ReactNode; extra?: ReactNode }) {
  const guide = healthGuide(fold.titleKey);
  const desktop = useDesktopSurface();
  const owedNote = useStoreIfAny()?.state.owedNote;
  const [open, setOpen] = useState(false);
  const { action } = guide;
  // What Murage does by itself is told by what happened: whether it matters starts with "No." and answers a question.
  const meta = fold.level === "note" ? guide.happened : action.kind === "retry-deletions" ? deletionMattersKey(owedNote) : guide.matters;
  return <Row wrap lead={lead} title={t(guide.title)} meta={t(meta)} expanded={open} onOpen={() => setOpen(!open)}
    actions={fix ?? (action.kind === "go" && onGo && settingsPagesHere(desktop) ? <Button className={FIT} onClick={() => onGo(action.to)}>{goLabel(action.to)}</Button> : undefined)}>
    <div hidden={!open}><HealthFoldDetails fold={fold} now={now} /></div>
    {action.kind === "retry-deletions" && <div className="text-[13px]"><DeletionState fold={fold} onChanged={onChanged} /></div>}
    {extra}
  </Row>;
}

/** What Murage is on by itself (notes): never counted as something to fix. */
export function HealthNotes({ folds, now, onChanged }: { folds: readonly HealthFold<HealthIssue>[]; now: number; onChanged?: () => void }) {
  return <Card title={t("ux.l2b.health.group.note")} count={folds.length} className={NO_CUT}>
    <Rows>{folds.map((fold) => <HealthFoldRow key={fold.titleKey} fold={fold} now={now} lead={<Lead icon={Loader} />} onChanged={onChanged} />)}</Rows>
  </Card>;
}

/** What closed lately, folded the same way, on request. `revision` moves when the page has read again. The list is read
 * before the button is drawn, so it carries its count, and nothing is drawn when nothing closed. */
export function HealthClosed({ now, revision }: { now: number; revision: number }) {
  const [open, setOpen] = useState(false);
  const [folds, setFolds] = useState<HealthFold<HealthIssue>[] | null>(null);
  const [failed, setFailed] = useState(false);
  const region = useId();
  const current = useRef<AbortController | null>(null);
  const read = async () => {
    current.current?.abort();
    const { signal } = current.current = new AbortController();
    try {
      const issues = await readHealthIssues("resolved", signal);
      if (!signal.aborted) { setFolds(healthFolds(issues)); setFailed(false); }
    } catch (cause) { if (!signal.aborted) { setFailed(true); throw cause; } }
  };
  const again = useButtonAction(read, { working: t("ux.l2a.health.word.checking"), done: t("settings.l6.usage.plan.refreshed"), failed: t("ux.l2b.health.do.checkFailed") });
  useEffect(() => {
    read().catch(() => {});
    return () => current.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);
  if (!open && !failed && !folds?.length) return null;
  return <section className="flex flex-col items-start gap-2">
    <Button kind="quiet" className={FIT} aria-expanded={open} aria-controls={region} onClick={() => setOpen(!open)}>
      <span className="inline-flex items-center gap-1.5"><ChevronRight aria-hidden="true" className={`lk-ico transition-transform ${open ? "rotate-90" : "rtl:-scale-x-100"}`} />{t("ux.l2b.health.group.closed")}{!failed && folds ? <Count value={folds.length} /> : null}</span>
    </Button>
    <div id={region} hidden={!open} className="w-full">
      {open && (failed ? <Notice title={HEALTH_COPY.unavailableTitle} action={<Button className={FIT} action={again}>{t("ux.l2a.health.tryAgain")}</Button>}><ActionLine action={again} /></Notice>
        : folds?.length === 0 ? <p className="lk-meta">{t("ux.l2b.health.closedNone")}</p>
        : folds && <Card className={NO_CUT}><Rows>{folds.map((fold) => {
          const latest = fold.rows[0]!;
          return <Row key={fold.titleKey} wrap title={t(healthGuide(fold.titleKey).title)} meta={`${recoveryLabel(latest.state, latest.resolution)}, ${ageLabel(latest.resolvedAt ?? fold.lastSeenAt, now)}`} />;
        })}</Rows></Card>)}
    </div>
  </section>;
}

/** The daily summary (GAP-SENTINEL-109 section 8.3): at most five grouped rows and one Recovered line. */
export function HealthDigestView({ digest, now }: { digest: HealthDigest; now: number }) {
  return <Card title={HEALTH_COPY.digestHeading} aside={<span className="lk-meta">{`Made ${ageLabel(digest.createdAt, now)}`}</span>} className={NO_CUT}>
    {digest.rows.length > 0 && <Rows>{digest.rows.map((row) => <Row key={row.titleKey} wrap title={healthTitle(row.titleKey)}
      meta={`seen ${row.count} ${row.count === 1 ? "time" : "times"} over ${durationLabel(row.lastSeenAt - row.firstSeenAt)}${row.issues > 1 ? `, ${row.issues} issues` : ""}`} />)}</Rows>}
    {(digest.moreCount > 0 || digest.recoveredCount > 0) && <div className="lk-meta space-y-1 px-4 pb-3">
      {digest.moreCount > 0 && <p>{`${digest.moreCount} more in Health`}</p>}
      {digest.recoveredCount > 0 && <p>{recoveredLine(digest.recoveredCount)}</p>}
    </div>}
  </Card>;
}
