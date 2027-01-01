// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings v10 A9-skills (IA v7 section 12): one scrolling list over the whole library, search first, every row opening
// its own sheet. Advanced adds the filters, a ticked-rows bar and the header box, which selects the 60 rows on the page.
// A bulk result reads Saved, Not saved (only from a refusal the computer recorded, with its reason) or Could not check.
import { ChevronRight, Eye, Funnel, Plus, Search, Users } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";

import { localeCode } from "@/lib/i18n";
import { skillRecorderAvailable } from "@/lib/feature-flags";
import { FrameDrafts } from "@/lib/settings-drafts";
import { leaveBotPage } from "@/lib/settings-leave";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import {
  bulkSkills, listSkills, newBulkOpId, pairLine, querySkills, refusalOf, SKILL_QUERY_PAGE, undoBulk,
  type BulkOpResult, type BulkTarget, type SkillQueryParams, type SkillQueryResult, type SkillQueryRow, type SkillSummary,
} from "@/lib/skills-api";
import { onSkillSheetRequest, takeSkillSheet, type SkillSheetRequest } from "@/lib/skill-sheet-request";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { LeaveDialog } from "../settings/LeaveDialog";
import { useSettingsProblems } from "../settings/settings-problems";
import { Button } from "../ui/Button";
import { Field, Select } from "../ui/Field";
import { Menu, MenuRow } from "../ui/Menu";
import { Notice } from "../ui/Notice";
import { TaughtByYou } from "./TaughtByYou";
import { SkillImportPanel } from "./SkillImportPanel";
import { SkillReader } from "./SkillReader";
import { VerdictBadge } from "./VerdictBadge";
import { usedByLine } from "./SkillsSettings";

type Show = "all" | "onBots" | "taught" | "review";
type View = { kind: "list" } | ({ kind: "read"; request: number; focusBots?: boolean } & SkillSheetRequest) | { kind: "import" };
const needsReview = (skill: SkillSummary) => skill.verdict === "review" && !skill.usedBy.some(bot => bot.enabled);

/** The refs the header box selects: the rows on the page, never more than one page (60). */
export function selectPage(refs: readonly string[]): string[] {
  return refs.slice(0, SKILL_QUERY_PAGE);
}

const tab = (active: boolean) => "min-h-9 rounded-lg border px-3 text-[12.5px] text-ink focus-visible:outline-2 focus-visible:outline-focus " + (active ? "border-ink-secondary bg-card font-semibold" : "border-transparent bg-control hover:bg-raised");

/** One request lifecycle: a newer request makes every older answer stale, and an answer whose rid is not the latest is dropped. */
function useSkillQuery(params: SkillQueryParams) {
  const [result, setResult] = useState<SkillQueryResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const latest = useRef(0);
  const key = JSON.stringify(params);
  const run = useCallback(async (append?: SkillQueryResult) => {
    const rid = String(++latest.current);
    setBusy(true);
    try {
      const next = await querySkills({ ...params, rid, ...(append?.next ? { cursor: append.next } : {}) });
      if (next.rid !== String(latest.current)) return;
      setResult(append ? { ...next, rows: [...append.rows, ...next.rows], yours: append.yours } : next);
      setError("");
    } catch (cause) {
      if (rid === String(latest.current)) setError(cause instanceof Error ? cause.message : "Skills couldn't be loaded.");
    } finally {
      if (rid === String(latest.current)) setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the serialised params
  }, [key]);
  useEffect(() => {
    const timer = setTimeout(() => void run(), params.q ? 200 : 0);
    return () => { clearTimeout(timer); ++latest.current; };
  }, [run, params.q]);
  return { result, error, busy, reload: () => void run(), more: () => result && void run(result) };
}

function Row({ skill, advanced, checked, onCheck, onOpen }: { skill: SkillSummary & Partial<SkillQueryRow>; advanced: boolean; checked: boolean; onCheck(ref: string, on: boolean): void; onOpen(ref: string, focusBots?: boolean): void }) {
  const flagged = skill.verdict === "review" || skill.verdict === "blocked";
  return (
    <li className="flex min-w-0 items-center gap-2 px-2 py-1">
      {advanced && <input type="checkbox" checked={checked} onChange={(event) => onCheck(skill.ref, event.target.checked)} aria-label={`Select ${skill.name}`} className="ml-2 size-4 shrink-0" />}
      <button type="button" onClick={() => onOpen(skill.ref)} className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-control focus-visible:outline-2 focus-visible:outline-focus">
        <div className="min-w-0 flex-1">
          <div dir="auto" className="break-words text-[13px] font-medium text-ink">{skill.name}{skill.isNew && <span className="ml-2 rounded bg-accent/15 px-1.5 text-[10.5px] text-accent-text">New</span>}</div>
          <div dir="auto" className="break-words text-xs text-ink-secondary">{skill.description}</div>
          {skill.updateReady?.length ? <div className="break-words text-[11.5px] text-warning">Update ready for {skill.updateReady.map((bot) => bot.botName).join(", ")}</div> : null}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5">
          <span className={flagged ? "block" : "hidden sm:block"}><VerdictBadge verdict={skill.verdict} builtIn={skill.kind !== "collection"} /></span>
          {advanced && skill.category && <span className="text-[11px] text-ink-secondary">{skill.category}</span>}
        </div>
        <ChevronRight size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
      </button>
      <button type="button" onClick={() => onOpen(skill.ref, true)} aria-label={sw("settings.skills.botsWith", { name: skill.name })}
        title={usedByLine(skill)} className="flex min-h-11 max-w-[42%] shrink-0 items-center gap-1.5 rounded-lg bg-control px-2 text-[11px] text-ink hover:bg-control/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        <Users size={14} className="shrink-0" aria-hidden="true" />
        <span className="truncate">{!skill.usedBy.some(bot => bot.enabled) && skill.kind !== "builtin" && !flagged
          ? sw("settings.skills.give") : usedByLine(skill)}</span>
      </button>
    </li>
  );
}

/** The answer to one bulk act, pair by pair, with the way back. */
export function BulkResult({ op, busy, onRetry, onUndo, onClose }: { op: BulkOpResult; busy: boolean; onRetry(): void; onUndo(): void; onClose(): void }) {
  const unknown = op.pairs.filter((pair) => pair.state === "unknown").length;
  const changed = op.pairs.filter((pair) => pair.state === (op.on ? "on" : "off")).length;
  return (
    <div role="dialog" aria-label="Bulk result" data-box-exempt="inline result panel inside the library list, not a box over the page" className="mt-3 rounded-xl bg-card p-4">
      <h3 className="text-[14px] font-medium text-ink">{op.undoOf ? "Undone" : op.on ? "Turned on" : "Turned off"}: {op.pairs.length} {op.pairs.length === 1 ? "choice" : "choices"}</h3>
      <ul className="mt-2 space-y-1 text-[12.5px]">
        {op.pairs.map((pair) => {
          const line = pairLine(pair, op.on);
          return <li key={`${pair.skill}|${pair.botId}`} data-pair-state={line.label}><span className="font-medium text-ink">{pair.skill.slice(pair.skill.indexOf(":") + 1)} · {pair.botName}</span>: <span className={line.label === "Saved" ? "text-ink" : "text-warning"}>{line.label}</span> <span className="text-ink-secondary">{line.detail}</span></li>;
        })}
      </ul>
      <div className="mt-3 flex gap-2">
        {unknown > 0 && <button type="button" disabled={busy} onClick={onRetry} className="min-h-9 rounded-lg bg-accent px-3 text-[12.5px] text-white">Try again</button>}
        {changed > 0 && !op.undoOf && <button type="button" disabled={busy} onClick={onUndo} className="min-h-9 rounded-lg bg-control px-3 text-[12.5px] text-ink">Undo</button>}
        <button type="button" onClick={onClose} className="min-h-9 rounded-lg bg-control px-3 text-[12.5px] text-ink">Done</button>
      </div>
    </div>
  );
}

export function SkillsLibraryV10({ advanced, desktop, cloud = false }: { advanced: boolean; desktop?: boolean; cloud?: boolean }) {
  const { state, dispatch } = useStore();
  const refreshSkills = useSettingsProblems()?.refreshSkills;
  const { capabilities } = useDesktopCapabilities();
  const teachAvailable = skillRecorderAvailable(state.config, desktop, cloud, capabilities.host.platform);
  // A skill row in the Settings search box opens its sheet: taken here when the page mounts for it, heard while it is showing.
  const [view, setView] = useState<View>(() => { const asked = takeSkillSheet(); return asked ? { kind: "read", request: 0, ...asked } : { kind: "list" }; });
  const [membershipRevision, setMembershipRevision] = useState(0);
  const checks = useContext(FrameDrafts);
  const [legacyLeave, setLegacyLeave] = useState<(() => void) | null>(null);
  const leaveReader = useCallback((operation: () => void) => {
    if (state.settingsFrame) leaveBotPage(operation);
    else if ([...checks].some(check => check())) setLegacyLeave(() => operation);
    else operation();
  }, [checks, state.settingsFrame]);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openReader = useCallback((skill: SkillSheetRequest, focusBots?: boolean) => {
    const opener = document.activeElement;
    leaveReader(() => {
      returnFocus.current = opener instanceof HTMLElement ? opener : null;
      setView(current => ({ kind: "read", ...skill, focusBots, request: current.kind === "read" ? current.request + 1 : 0 }));
    });
  }, [leaveReader]);
  useEffect(() => onSkillSheetRequest(() => {
    const asked = takeSkillSheet();
    if (asked) openReader(asked);
  }), [openReader]);
  const [q, setQ] = useState("");
  const [show, setShow] = useState<Show>("onBots");
  const [category, setCategory] = useState("");
  const [source, setSource] = useState<NonNullable<SkillQueryParams["source"]>>("");
  const [status, setStatus] = useState<NonNullable<SkillQueryParams["status"]>>("");
  const [sort, setSort] = useState<NonNullable<SkillQueryParams["sort"]>>("name");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterId = useId();
  const filtersVisible = advanced || filtersOpen;
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [botIds, setBotIds] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<{ op: BulkOpResult | null; busy: boolean; error: string; final?: boolean }>({ op: null, busy: false, error: "" });
  const [bulkOn, setBulkOn] = useState(true);
  /** The act as first sent, kept so a lost reply is retried with the same id and the same choices, never as a second act. */
  const draft = useRef<{ opId: string; on: boolean; skills: string[]; target: BulkTarget; undoOf?: string } | null>(null);
  /** One undo id per operation, so asking Undo again after a lost reply reads the same undo back. */
  const undoIds = useRef(new Map<string, string>());
  const [builtIn, setBuiltIn] = useState<number | null>(null);
  const [taughtCount, setTaughtCount] = useState<number | null>(null);
  useEffect(() => { void listSkills({ limit: 1 }).then((page) => setBuiltIn(page.builtins?.length ?? 0), () => setBuiltIn(null)); }, []);

  const params = useMemo<SkillQueryParams>(() => show === "review" ? { q, show: "mine" } :
    { q, show: show === "taught" ? "all" : show, category, ...(filtersVisible || source || status || sort !== "name" ? { source, status, sort } : {}) }, [q, show, category, source, status, sort, filtersVisible]);
  const { result, error, busy, reload, more } = useSkillQuery(params);
  const counts = useSkillQuery(useMemo<SkillQueryParams>(() => ({ show: "onBots" }), []));
  const everything = useSkillQuery(useMemo<SkillQueryParams>(() => ({}), []));
  const bots = state.bots.filter((bot) => !bot.hidden);

  useEffect(() => {
    setPicked(new Set());
    if (!advanced) setBotIds(new Set());
  }, [params, advanced]);

  const refresh = () => { reload(); counts.reload(); everything.reload(); };
  const changed = () => { refresh(); refreshSkills?.(); };
  if (view.kind === "import") return <SkillImportPanel onImported={refreshSkills} onBack={() => { setView({ kind: "list" }); refresh(); }} onOpen={(ref) => { refresh(); openReader({ ref }); }} />;

  const open = (ref: string, focusBots = false) => openReader({ ref }, focusBots);
  const back = () => {
    setView({ kind: "list" });
    requestAnimationFrame(() => returnFocus.current?.focus());
  };
  const rows: Array<SkillSummary & Partial<SkillQueryRow>> = show === "review"
    ? result?.yours.filter(needsReview) ?? []
    : [...(result?.yours ?? []), ...(result?.rows ?? [])];
  const visibleCount = show === "review" ? rows.length : (result?.total ?? 0) + (result?.yours.length ?? 0);
  const pageRefs = selectPage(rows.map((row) => row.ref));
  const headerLabel = rows.length > pageRefs.length ? `Select the first ${pageRefs.length} shown` : `Select all ${pageRefs.length} shown`;
  const allPicked = pageRefs.length > 0 && pageRefs.every((ref) => picked.has(ref));
  const check = (ref: string, on: boolean) => setPicked((current) => { const next = new Set(current); if (on) next.add(ref); else next.delete(ref); return next; });
  const yoursCount = (everything.result?.yours.length ?? 0);
  const allCount = everything.result && builtIn !== null ? everything.result.total + yoursCount + builtIn : null;
  const locale = localeCode();
  const onBotCount = counts.result ? counts.result.total + counts.result.yours.length : null;
  const waiting = everything.result?.yours.filter(needsReview).length ?? 0;

  const apply = async (input: { opId: string; on: boolean; skills: string[]; target: BulkTarget }, undoOf?: string) => {
    setBulk((current) => ({ ...current, busy: true, error: "" }));
    try {
      const { op } = undoOf ? await undoBulk(undoOf, input.opId) : await bulkSkills(input);
      setBulk({ op, busy: false, error: "" });
      setMembershipRevision(revision => revision + 1);
      changed();
    } catch (cause) {
      // A lost reply is not a refusal: the same act is sent again by its id, so nothing is marked Not saved here. An owner's
      // browser is refused whole, and asking again cannot change that.
      const code = refusalOf(cause).code;
      setBulk((current) => ({ ...current, busy: false, error: cause instanceof Error ? cause.message : "Murage could not check this. Try again.", final: code === "bulk-needs-desktop" }));
    }
  };
  const start = () => {
    draft.current = { opId: newBulkOpId(), on: bulkOn, skills: [...picked].filter((ref) => !ref.startsWith("builtin:")), target: { botIds: [...botIds] } };
    void apply(draft.current);
  };

  const list = (
    <section aria-label={sw("settings.page.skills")} className={view.kind === "read" ? "hidden min-w-0 min-[1180px]:block" : "min-w-0"}>
      {onBotCount !== null && onBotCount > 0 && allCount !== null && <p className="text-[13px] text-ink-secondary">{sw("settings.skills.usage", {
        used: onBotCount.toLocaleString(locale), total: allCount.toLocaleString(locale),
      })}</p>}
      {waiting > 0 && <div className="mt-3">
        <Notice icon={Eye} tone="warn" title={sw(waiting === 1 ? "settings.skills.reviewOne" : "settings.skills.reviewMany", { count: waiting.toLocaleString(locale) })}
          action={<Button aria-pressed={show === "review"} onClick={() => setShow(show === "review" ? "all" : "review")}>{sw("settings.skills.review")}</Button>} />
      </div>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Field type="search" icon={Search} value={q} onChange={(event) => setQ(event.target.value)} placeholder={sw("settings.skills.find")} label="Search skills" className="min-w-[min(200px,100%)] flex-1" />
        <Menu label={sw("settings.skills.add")} align="end" trigger={props => (
          <Button {...props} kind="primary" icon={Plus} data-setting-control="skills-settings-title">{sw("settings.skills.add")}</Button>
        )}>
          <MenuRow label={sw("settings.skills.import")} onSelect={() => leaveReader(() => setView({ kind: "import" }))} />
          <MenuRow label={sw("settings.l1.card.skills.recorder")} onSelect={() => leaveReader(() => dispatch(teachAvailable
            ? { type: "showSkillRecorder", via: "entry" }
            : { type: "toggleAppSettings", open: true, section: "skills", anchor: "skill-recorder-heading" }))} />
          <MenuRow label={sw("settings.skills.copyClaude")} onSelect={() => dispatch({ type: "toggleAppSettings", open: true, section: "skills", anchor: "claude-code-import-heading" })} />
        </Menu>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
          <button type="button" aria-pressed={show === "onBots"} onClick={() => setShow("onBots")} className={tab(show === "onBots")}>{sw("settings.skills.inUse")}{onBotCount ? ` ${onBotCount.toLocaleString(locale)}` : ""}</button>
          <button type="button" aria-pressed={show === "taught"} onClick={() => setShow("taught")} className={tab(show === "taught")}>{sw("settings.skills.taught")}{taughtCount ? ` ${taughtCount.toLocaleString(locale)}` : ""}</button>
          <button type="button" aria-pressed={show === "all"} onClick={() => setShow("all")} className={tab(show === "all")}>{sw("settings.skills.all")}{allCount ? ` ${allCount.toLocaleString(locale)}` : ""}</button>
        </div>
        {show !== "taught" && show !== "review" && result && result.facets.length > 0 && (
          <Select label="Category" value={category} onChange={(event) => setCategory(event.target.value)} className="sm:ml-auto">
            <option value="">Any category</option>
            {result.facets.map((facet) => <option key={facet.category} value={facet.category}>{facet.category} ({facet.count})</option>)}
          </Select>
        )}
        {show !== "taught" && show !== "review" && !advanced && <Button icon={Funnel} className="ml-auto" aria-expanded={filtersOpen} aria-controls={filterId} onClick={() => setFiltersOpen(!filtersOpen)}>
          {sw("settings.lookc.skills.filter")}
        </Button>}
      </div>

      <TaughtByYou bots={bots} query={q} hidden={show !== "taught"} onCountChange={setTaughtCount} />
      {show !== "taught" && <>
        {(show !== "review" || advanced) && <div id={filterId} hidden={!filtersVisible}>
          {filtersVisible && <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px]">
            {show !== "review" && <>
              <Select label="Source" value={source} onChange={(event) => setSource(event.target.value as typeof source)}><option value="">Any source</option><option value="library">Library</option><option value="yours">Yours</option></Select>
              <Select label="Status" value={status} onChange={(event) => setStatus(event.target.value as typeof status)}><option value="">Any status</option><option value="clean">Checked, nothing risky found</option><option value="flagged">Needs a look</option><option value="update">Update ready</option></Select>
              <Select label="Sort" value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}><option value="name">Name</option><option value="newest">Newest</option></Select>
            </>}
            {advanced && <label className="ml-auto flex items-center gap-2 text-ink-secondary">
              <input type="checkbox" checked={allPicked} disabled={!pageRefs.length} onChange={(event) => setPicked(event.target.checked ? new Set(pageRefs) : new Set())} aria-label={headerLabel} className="size-4" />
              {headerLabel}
            </label>}
          </div>}
        </div>}

        {advanced && picked.size > 0 && (
          <div role="region" aria-label="Selected skills" className="mt-2 rounded-xl bg-card p-3 text-[12.5px]">
            <div className="font-medium text-ink">{picked.size} selected</div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {bots.map((bot) => (
                <label key={bot.id} className="flex items-center gap-1.5 text-ink">
                  <input type="checkbox" aria-label={bot.name} checked={botIds.has(bot.id)} onChange={(event) => setBotIds((current) => { const next = new Set(current); if (event.target.checked) next.add(bot.id); else next.delete(bot.id); return next; })} className="size-4" />
                  {bot.name}
                </label>
              ))}
            </div>
            <div className="mt-2 flex gap-2">
              <button type="button" aria-pressed={bulkOn} onClick={() => setBulkOn(true)} className={tab(bulkOn)}>Turn on</button>
              <button type="button" aria-pressed={!bulkOn} onClick={() => setBulkOn(false)} className={tab(!bulkOn)}>Turn off</button>
              <button type="button" disabled={!botIds.size || bulk.busy} onClick={start} className="min-h-9 rounded-lg bg-accent px-3 text-white disabled:opacity-40">Apply to {botIds.size} {botIds.size === 1 ? "bot" : "bots"}</button>
            </div>
          </div>
        )}
        {bulk.error && <div role="alert" className="mt-2 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger"><p>{bulk.error}</p>{!bulk.final && draft.current && <button type="button" onClick={() => void apply(draft.current!, draft.current!.undoOf)} className="mt-2 min-h-9 rounded-lg bg-control px-3 text-ink">Try again</button>}</div>}
        {bulk.op && (
          <BulkResult op={bulk.op} busy={bulk.busy}
            onRetry={() => void apply({ opId: bulk.op!.opId, on: bulk.op!.on, skills: bulk.op!.skills, target: bulk.op!.target ?? { botIds: [...new Set(bulk.op!.pairs.map((pair) => pair.botId))] } }, bulk.op!.undoOf)}
            onUndo={() => {
              const opId = bulk.op!.opId;
              if (!undoIds.current.has(opId)) undoIds.current.set(opId, newBulkOpId());
              draft.current = { opId: undoIds.current.get(opId)!, on: !bulk.op!.on, skills: bulk.op!.skills, target: {}, undoOf: opId };
              void apply(draft.current, opId);
            }}
            onClose={() => setBulk({ op: null, busy: false, error: "" })} />
        )}

        {error && <div role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger"><p>{error}</p><button type="button" onClick={reload} className="mt-2 min-h-11 rounded-lg bg-control px-3 text-ink">Try again</button></div>}
        {!result && !error && <p className="mt-3 text-[12px] text-ink-secondary">Loading…</p>}
        {result && !error && (
          <>
            {visibleCount > 0 && <p role="status" className="mt-3 px-2 text-[11.5px] text-ink-secondary">{visibleCount.toLocaleString(locale)} {visibleCount === 1 ? "skill" : "skills"}{show === "all" && !q.trim() && !category && !status && !source && builtIn ? ` · ${builtIn} built in, with no switch` : ""}{busy ? " · loading…" : ""}</p>}
            {rows.length ? (
              <ul className="lk-card mt-2 divide-y divide-hairline">{rows.map((row) => <Row key={row.ref} skill={row} advanced={advanced} checked={picked.has(row.ref)} onCheck={check} onOpen={open} />)}</ul>
            ) : (
              <div className="lk-card mt-2 flex flex-wrap items-center gap-2 p-4 text-[13px] text-ink-secondary">
                {show !== "review" && result.widen ? <>Nothing here for “{q.trim()}”. {result.widen.all.toLocaleString(locale)} in the whole library. <Button onClick={() => { setShow("all"); setCategory(""); setSource(""); setStatus(""); }}>Search all</Button></> : <>
                  {q.trim() ? `No skills match “${q.trim()}”.` : "No skills here yet."}
                  {show === "onBots" && <Button onClick={() => setShow("all")}>{sw("settings.skills.lookAll")}</Button>}
                </>}
              </div>
            )}
            {show !== "review" && result.next && <button type="button" disabled={busy} onClick={more} className="mt-2 w-full rounded-lg bg-inset px-3 py-2 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">Show the next {SKILL_QUERY_PAGE}</button>}
          </>
        )}
      </>}
    </section>
  );

  return (
    <div className={view.kind === "read" ? "min-[1180px]:grid min-[1180px]:grid-cols-2 min-[1180px]:gap-5" : ""}>
      {list}
      {view.kind === "read" && <div className="min-w-0 min-[1180px]:rounded-xl min-[1180px]:bg-card min-[1180px]:p-4">
        <SkillReader key={`${view.ref}:${view.request}`} skillRef={view.ref} mode={view.botId ? { kind: "bot", botId: view.botId } : { kind: "settings" }}
          focusBots={view.focusBots} onBack={back} onChanged={changed} leaveEditor={leaveReader} membershipRevision={membershipRevision} />
      </div>}
      {legacyLeave && <LeaveDialog onKeep={() => setLegacyLeave(null)} onLeave={() => { setLegacyLeave(null); legacyLeave(); }} />}
    </div>
  );
}
