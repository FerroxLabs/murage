// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// Project settings (1.0.26 prototype): one dialog with General, Members,
// Memory, Usage and Advanced. It is the only place project settings live:
// the Details modal and the gear page are gone. Every control writes through
// a route that already exists (group patch, project control / work profile /
// parallel settings, project usage, the memory routes on the project
// partition), so the dialog adds no storage.
import { t } from "@/lib/i18n";
import { Suspense, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useFocusTrap } from "@/lib/focus-trap";
import type { LoadedLayerProps } from "./LazyOverlay";
import { LayerSurface } from "@/components/LayerSurface";
import { RoomMemoryRows, saveChannelInstructions, useInstructionsSave, type InstructionsAnswer } from "./ChannelDetailsPanel";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { api, roomAnswer, useStore, useStoreIfAny, type Bot, type BotAnnouncement, type Group } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { raiseTransientError } from "@/state/chat-error";
import { projectWriteReason, projectCloseOffered, type ProjectBudget, type ProjectRead, type UsageRead } from "@/lib/project-client";
import { projectClient, refreshProject } from "@/lib/use-project";
import { useMemoryDrafts } from "@/lib/memory-rows";
import { useProjectMemories } from "@/lib/project-memory-ui";
import { limitLabel, limitUsage } from "./ProjectNotice";
import { leadOf, type ProjectSettingsTab } from "./ProjectPage";
import { Brain, ChartColumn, Check, Folder, Settings2, Users, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { Switch } from "./ui/Switch";
import { IconButton } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";
import { FormRow } from "./ui/FormRow";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { ProjectBoardDialog } from "./ProjectBoardDialog";
import { allHeldTasks } from "@/lib/task-window";
import { threadStatus } from "./ProjectPage";
import { suggestsNextSteps } from "../../shared/suggested-next";
import { enterSaves } from "@/lib/composer-enter";

const Board = retryableLazy(() => import("./ProjectBoardColumns"));
const TABS: ProjectSettingsTab[] = ["general", "members", "memory", "usage", "advanced"];
const icons = { general: Folder, members: Users, memory: Brain, usage: ChartColumn, advanced: Settings2 };
const BTN = "lk-btn";
const FIELD = "lk-field w-full";

export default function ProjectSettingsDialog({ group, members, project, initialTab, initialBudget, onClose, onContext, onDelete, onEndProject, layerLifecycle }: {
  group: Group; members: Bot[]; project: ProjectRead | null; initialTab: ProjectSettingsTab; initialBudget?: ProjectBudget; onClose: () => void; onContext: () => void;
  /** Delete goes through the room's own typed-name confirmation and deletion preview (GroupView ConfirmDelete). */
  onDelete: () => void;
  onEndProject?: (opener: HTMLButtonElement) => void;
  layerLifecycle?: LoadedLayerProps;
}) {
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab);
  useEffect(() => setTab(initialTab), [initialTab]);
  const ref = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(ref, true, { name: "project-settings", kind: "dialog", onEscape: onClose, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-x-0 top-0 z-30 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40 p-3" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("projects.page.settings")} className={`${BOX_FRAME} lk-dialog h-[min(540px,calc(var(--vvh,100dvh)-24px))] w-[720px] max-w-full max-[520px]:fixed max-[520px]:inset-0 max-[520px]:h-[var(--vvh,100dvh)] max-[520px]:rounded-none`}>
      <BoxHead className="lk-dialog-head">
        <h2 className="lk-dialog-title">{t("projects.page.settings")}</h2>
        <IconButton icon={X} name={t("projects.settings.close")} onClick={onClose} />
      </BoxHead>
      <BoxBody className="flex min-h-0 gap-5 px-5 max-[760px]:flex-col max-[760px]:gap-2">
      <nav aria-label={t("projects.page.settings")} className="flex w-[180px] shrink-0 flex-col gap-0.5 max-[760px]:w-full max-[760px]:flex-row max-[760px]:overflow-x-auto">
        {TABS.map(key => {
          const Icon = icons[key];
          return <button key={key} type="button" aria-current={tab === key ? "page" : undefined} onClick={() => setTab(key)}
            className="lk-menu-row min-h-9 shrink-0 aria-[current=page]:bg-(--sel) aria-[current=page]:shadow-[inset_0_0_0_1px_var(--sel-line)] max-[760px]:w-auto"><Icon className="lk-ico" aria-hidden />{t(`projects.settings.tabs.${key}`)}</button>;
        })}
      </nav>
      <div className="min-w-0 flex-1 overflow-y-auto pt-1 pb-4">
        {tab === "general" && <General group={group} project={project} onClose={onClose} onContext={onContext} onDelete={onDelete} />}
        {tab === "members" && <Members group={group} members={members} project={project} />}
        {tab === "memory" && <ProjectMemory group={group} />}
        {initialBudget ? <div hidden={tab !== "usage"}><LimitSettings groupId={group.id} project={project} initialBudget={initialBudget} /></div>
          : tab === "usage" && <Usage group={group} members={members} />}
        {tab === "advanced" && <Advanced group={group} project={project} onEndProject={onEndProject} />}
      </div>
      </BoxBody>
    </div>
  </div></LayerSurface>;
}

/** Typed and not yet saved, per project. Outside the component: changing tab or closing the dialog must not lose it. */
type GeneralDraft = { name: string | null; nameWas: string; instructions: { text: string; was: string } | null; conflict: string | null };
const generalDrafts = new Map<string, GeneralDraft>();

function General({ group, project, onClose, onContext, onDelete }: { group: Group; project: ProjectRead | null; onClose: () => void; onContext: () => void; onDelete: () => void }) {
  const { dispatch } = useStore();
  // A field nobody typed in shows the project as it is now and is never sent. `was` is what the instructions said when
  // typing began: the server refuses the write if they changed elsewhere since.
  const [kept] = useState(() => generalDrafts.get(group.id));
  // A name kept from before the project was renamed elsewhere is not offered again: a later save would undo that rename.
  const [nameEdit, setName] = useState<string | null>(kept?.nameWas === group.name ? kept.name : null);
  const [nameWas, setNameWas] = useState(group.name);
  // The same when the rename arrives after opening again: only a name typed in since then stays.
  const [nameKept, setNameKept] = useState(nameEdit !== null);
  if (nameKept && nameEdit !== null && nameWas !== group.name) setName(null);
  // "Changed somewhere else, save again to replace" is said until the next save, on every tab and after closing.
  const [saveError, setSaveError] = useState<string | null>(kept?.conflict ?? null);
  const [conflict, setConflict] = useState<string | null>(kept?.conflict ?? null);
  const [instructionsEdit, setInstructions] = useState<GeneralDraft["instructions"]>(kept?.instructions ?? null);
  useEffect(() => {
    if (nameEdit === null && instructionsEdit === null) generalDrafts.delete(group.id);
    else generalDrafts.set(group.id, { name: nameEdit, nameWas, instructions: instructionsEdit, conflict });
  }, [group.id, nameEdit, nameWas, instructionsEdit, conflict]);
  const unsaved = (nameEdit !== null && nameEdit.trim() !== group.name) || (instructionsEdit !== null && instructionsEdit.text !== group.bulletin);
  const name = nameEdit ?? group.name;
  const instructions = instructionsEdit?.text ?? group.bulletin;
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(timer);
  }, [saved]);
  const [sourceCount, setSourceCount] = useState<number>();
  useEffect(() => {
    let live = true;
    void api(`/api/groups/${group.id}/project/sources`).then(({ sources }) => {
      if (live && Array.isArray(sources)) setSourceCount(sources.filter(item => item.kind === "file").length);
    }).catch(() => { /* Context shows the read error. */ });
    return () => { live = false; };
  }, [group.id]);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const [confirmedGoal, setConfirmedGoal] = useState<string>();
  const archiveEffectsId = useId();
  const canArchive = projectCloseOffered(project);
  const goal = project?.goal;
  const goalToStop = goal?.state === "paused" || goal?.state === "awaiting_signoff" ? goal.id : undefined;
  const stopGoal = goalToStop !== undefined && goalToStop === confirmedGoal;
  const archive = async () => {
    if (archiving) return;
    setArchiveError("");
    if (goalToStop && !stopGoal) { setConfirmedGoal(goalToStop); return; }
    setArchiving(true);
    const result = await projectClient.close(group.id, stopGoal);
    if (result.ok) {
      await refreshProject(group.id);
      onClose();
    } else {
      setArchiveError(result.reason);
    }
    setArchiving(false);
  };
  const pending = useInstructionsSave(group.id);
  const hearRef = useRef<(answer: InstructionsAnswer) => void>(() => {});
  hearRef.current = ({ text, refused }) => {
    if (refused) {
      // The typed name and instructions stay. Changed elsewhere: saving again writes them over what is there now.
      const now = (refused.cause as { body?: { instructionsNow?: unknown } } | null)?.body?.instructionsNow;
      const said = refused.cause instanceof Error ? refused.cause.message : String(refused.cause);
      if (typeof now === "string") { setInstructions({ text, was: now }); setConflict(said); }
      setSaveError(said);
    } else {
      setName(null);
      setInstructions(null);
      setSaved(true);
    }
  };
  const hear = useCallback((answer: InstructionsAnswer) => hearRef.current(answer), []);
  useEffect(() => {
    // The room's pinned line saves through the same slot: its answer says nothing about what was typed here.
    if (!pending?.settings) return;
    pending.hear = hear;
    return () => { if (pending.hear === hear) pending.hear = undefined; };
  }, [pending, hear]);
  const save = () => {
    if (pending) return;
    setSaveError(null);
    setConflict(null);
    const newName = name.trim() !== group.name && name.trim() ? name.trim() : undefined;
    const edit = instructionsEdit && instructionsEdit.text !== group.bulletin ? instructionsEdit : undefined;
    if (newName === undefined && !edit) { setName(null); setInstructions(null); setSaved(true); return; }
    const write = saveChannelInstructions(dispatch, group.id, edit?.text, newName, edit?.was);
    if (!write) return;
    write.settings = true;
    write.hear = hear;
    // Also when nobody is looking any more: what the server keeps is no longer a draft.
    write.kept = () => generalDrafts.delete(group.id);
    setSaved(false);
  };
  return <>
    <label className="mb-1 block text-[13px] font-semibold text-ink" htmlFor="project-settings-name">{t("projects.settings.name")}</label>
    <input id="project-settings-name" readOnly={Boolean(pending)} className={`${FIELD} mb-3`} value={name} onChange={(event) => { if (nameEdit === null) setNameWas(group.name); setNameKept(false); setName(event.target.value); setSaved(false); }} />
    <label className="mb-1 block text-[13px] font-semibold text-ink" htmlFor="project-settings-instructions">{t("projects.settings.instructions")}</label>
    <textarea id="project-settings-instructions" rows={3} readOnly={Boolean(pending)} className={`${FIELD} min-h-[84px]`} value={instructions} onChange={(event) => { const text = event.target.value; setInstructions((edit) => ({ text, was: edit?.was ?? group.bulletin })); setSaved(false); }} />
    <p className="mb-3 mt-1 text-[12px] text-ink-secondary">{t("projects.settings.instructionsHelp")}</p>
    <FormRow label={t("projects.page.sources")} help={sourceCount === undefined ? undefined : sourceCount === 1 ? t("ux.face-g3.source") : t("ux.face-g3.sources", { count: sourceCount })}>
      <button type="button" className={BTN} onClick={() => { onClose(); onContext(); }}>{t("projects.settings.manageInContext")}</button>
    </FormRow>
    {archiveError && <p role="alert">{archiveError}</p>}
    {stopGoal && <p>{t("projects.close.signOff")}</p>}
    {canArchive && <FormRow label={t("ux.face-g3.archive")} help={<span id={archiveEffectsId}>{t("ux.face-g3.archiveHelp")} {t("projects.settings.archiveEffects")}</span>}>
      <button type="button" className={BTN} aria-describedby={archiveEffectsId} disabled={archiving} onClick={archive}>
        {t(stopGoal ? "projects.close.stopAndClose" : "projects.settings.archive")}
      </button>
    </FormRow>}
    <FormRow label={t("ux.face-g3.delete")} help={t("ux.face-g3.deleteHelp")}>
      <button type="button" className={BTN} data-kind="danger" onClick={onDelete}>{t("projects.settings.delete")}</button>
    </FormRow>
    <div className="lk-dialog-foot sticky bottom-0 flex items-center justify-end gap-2 bg-card">
      {unsaved && !pending && !saveError && <span className="text-xs text-ink-secondary">{t("markdownEditor.status.dirty")}</span>}
      {saveError && <p role="alert" className="min-w-0 flex-1 text-xs text-danger">{saveError}</p>}
      <button type="button" className={BTN} data-kind="quiet" onClick={onClose}>{t("projects.settings.cancel")}</button>
      {saved && <span role="status" title={t("projects.settings.saved")} className="flex items-center gap-1 text-xs text-ink-secondary"><Check size={14} />{t("ux.face-g3.saved")}</span>}
      <button type="button" className={BTN} data-kind="primary" disabled={Boolean(pending)} onClick={save}>{t("projects.settings.save")}</button>
    </div>
  </>;
}

// The server replaces the roster on each save, so only one edit can be pending even when Settings is reopened.
const pendingMemberSaves = new Set<string>();
const memberSaveListeners = new Set<() => void>();
function subscribeMemberSaves(listener: () => void) {
  memberSaveListeners.add(listener);
  return () => { memberSaveListeners.delete(listener); };
}

function Members({ group, members, project }: { group: Group; members: Bot[]; project: ProjectRead | null }) {
  const { state, dispatch } = useStore();
  const lead = leadOf(group, project, members);
  const [filter, setFilter] = useState("");
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [savingSuggestion, setSavingSuggestion] = useState(false);
  const saving = useSyncExternalStore(subscribeMemberSaves, () => pendingMemberSaves.has(group.id), () => false);
  const others = state.bots.filter((bot) => !group.memberIds.includes(bot.id) && bot.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const saveMembers = async (memberIds: string[]) => {
    if (pendingMemberSaves.has(group.id)) return false;
    pendingMemberSaves.add(group.id);
    for (const listener of memberSaveListeners) listener();
    try {
      const { group: saved }: { group?: Group } = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ memberIds }) });
      if (!Array.isArray(saved?.memberIds)) throw new Error(t("projects.autonomy.saveFailed"));
      dispatch(roomAnswer(saved));
      return true;
    } catch (cause) {
      raiseTransientError(dispatch, cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      pendingMemberSaves.delete(group.id);
      for (const listener of memberSaveListeners) listener();
    }
  };
  return <>
    {error && <p role="alert" className="mb-2 text-[12px] text-ink">{error}</p>}
    {members.map(bot => <div key={bot.id} className="lk-row min-h-14 flex-wrap">
      <BotAvatar bot={bot} size={36} />
      <div className="min-w-16 flex-1"><div className="lk-row-title truncate">{bot.name}</div>
        {bot.id === lead?.id && <small className="lk-row-meta">{t("projects.settings.answersInMain")}</small>}
      </div>
      {bot.id === lead?.id && <span className="lk-badge">{t("ux.face-g3.lead")}</span>}
      <label className="order-last flex w-full items-center justify-between gap-2 pl-12 text-xs text-ink-secondary">
        <span>{t("ux.projsuggest.setting.title")}</span>
        <Switch checked={suggestsNextSteps(bot.suggestNextSteps, true)} disabled={savingSuggestion}
          aria-label={t("ux.projsuggest.setting.switchLabel")}
          onChange={async () => {
            setSavingSuggestion(true); setError(null);
            try {
              const { bot: updated } = await api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ suggestNextSteps: !suggestsNextSteps(bot.suggestNextSteps, true) }) }) as { bot: BotAnnouncement };
              dispatch({ type: "botPatched", ...fromAnswer(updated), bot: updated });
            } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
            finally { setSavingSuggestion(false); }
          }} />
      </label>
      {bot.id !== lead?.id && <>
        <button type="button" className={BTN} disabled={!project || saving} onClick={async () => {
          // The lead is the project's own setting (replies route by settings.leadBotId), not the channel's default responder.
          if (!project) return;
          const result = await projectClient.lead(group.id, project.settings.revision, bot.id);
          if (!result.ok) setError(result.reason);
          await refreshProject(group.id);
        }}>{t("projects.settings.makeLead")}</button>
        <button type="button" className={BTN} data-kind="quiet" disabled={saving} onClick={() => void saveMembers(group.memberIds.filter((id) => id !== bot.id))}>{t("projects.settings.remove")}</button>
      </>}
    </div>)}
    <div className="lk-row min-h-14">{t("ux.face-g3.you")}</div>
    <label className="mb-1 mt-3 block text-[13px] font-semibold text-ink" htmlFor="project-settings-add">{t("ux.face-g3.addBot")}</label>
    <input type="search" aria-label={t("ux.face-g3.searchBots")} placeholder={t("ux.face-g3.searchBots")} className={`${FIELD} mb-2`} value={filter}
      onChange={event => { setFilter(event.target.value); setPick(""); }} />
    <div className="flex gap-2"><select id="project-settings-add" className={FIELD} disabled={saving} value={pick} onChange={(event) => setPick(event.target.value)}>
      <option value="">{t("projects.settings.choose")}</option>{others.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
    </select><button type="button" className={BTN} disabled={!others.some(bot => bot.id === pick) || saving} onClick={async () => {
      if (await saveMembers([...group.memberIds, pick])) setPick("");
    }}>{t("projects.settings.add")}</button></div>
  </>;
}

export function ProjectMemory({ group }: { group: Group }) {
  const [query, setQuery] = useState("");
  const memory = useProjectMemories(group.id, query);
  const [notice, setNotice] = useState<string | null>(null);
  const [drafts, write] = useMemoryDrafts("project-add");
  const adding = drafts.get(group.id)?.text ?? "";
  const setAdding = (text: string) => write(group.id, text ? { version: 0, original: "", text } : undefined);
  const add = async () => { setNotice(null); if (await memory.add(adding.trim())) { setAdding(""); setNotice(t("projects.settings.memoryAdded")); } };
  return <>
    <p className="mb-3 text-[12px] text-ink-secondary">{t("projects.settings.memoryIntro")}</p>
    <label className="mb-1 block text-[13px] font-semibold text-ink" htmlFor="project-memory-add">{t("projects.settings.addMemory")}</label>
    <div className="mb-3 flex gap-2"><input id="project-memory-add" autoFocus className={FIELD} placeholder={t("projects.settings.addMemoryPlaceholder")} value={adding} maxLength={4096}
      onChange={(event) => setAdding(event.target.value)} onKeyDown={(event) => { if (enterSaves(event) && adding.trim() && !memory.busy && memory.records !== null) void add(); }} />
      <button type="button" className={BTN} disabled={memory.busy || memory.records === null || !adding.trim()} onClick={() => void add()}>{t("projects.settings.add")}</button></div>
    <input aria-label={t("projects.settings.searchMemory")} placeholder={t("projects.settings.searchMemory")} className={`${FIELD} mb-3`} value={query} onChange={(event) => setQuery(event.target.value)} />
    {notice && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{notice}</p>}
    {memory.error && <p role="alert" className="mb-2 whitespace-pre-wrap break-words text-[12px] text-ink">{memory.error}</p>}
    {memory.records === null || (memory.error && !memory.records.length) ? null : memory.preparing !== null ? <p role="status" className="text-[13px] text-ink-secondary">{memory.preparing}</p>
      : memory.records.length === 0 ? <EmptyState icon={Brain} title={query.trim() ? t("projects.settings.noMatch") : t("ux.face-g3.empty")} /> : null}
    <RoomMemoryRows memory={memory} project />
  </>;
}

function LimitSettings({ groupId, project, initialBudget }: { groupId: string; project: ProjectRead | null; initialBudget: ProjectBudget }) {
  const [budget, setBudget] = useState<ProjectBudget | undefined>(initialBudget);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    void refreshProject(groupId).then(fresh => {
      if (!live) return;
      const current = fresh?.budgets.find(b => b.id === initialBudget.id && b.active);
      if (fresh && (current?.revision !== initialBudget.revision || current?.periodStart !== initialBudget.periodStart)) {
        setError(t("projects.activity.changed"));
      }
      setBudget(current);
      setLoading(false);
    });
    return () => { live = false; };
  }, [groupId, initialBudget]);
  if (loading) return <p role="status">{t("pill.loading")}</p>;
  async function save(form?: HTMLFormElement) {
    if (!budget || budget.periodStart === undefined || busy) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    const fields = form && new FormData(form);
    const result = fields ? await projectClient.budget(groupId, {
      budgetId: budget.id, periodStart: budget.periodStart, expectedRevision: budget.revision, maxWorkMinutes: Number(fields.get("minutes")),
      ...(fields.has("tokens") ? { maxTokens: Number(fields.get("tokens")) } : {}),
    }) : await projectClient.limit(groupId, "remove", budget);
    const refreshed = await refreshProject(groupId);
    const changed = !result.ok && (result.status === 409 || result.status === 404);
    if (result.ok || changed) setBudget(refreshed?.budgets.find(b => b.id === budget.id && b.active));
    if (!result.ok) setError(refreshed && changed ? t("projects.activity.changed") : result.reason);
    else setNotice(t("choice" in result.data ? result.data.choice === "removed" ? "projectNotice.removed" : "projectNotice.kept" : "memoryReview.saved"));
    setBusy(false);
  }
  return <>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {budget?.periodStart !== undefined && project?.lifecycle === "open" && !project.closing ? <form key={`${budget.periodStart}:${budget.revision}`} className="space-y-3 text-[13px] text-ink"
      onSubmit={event => { event.preventDefault(); void save(event.currentTarget); }}>
      <h3 className="font-semibold">{limitLabel(budget)}</h3>
      <p>{limitUsage(budget)}</p>
      <label className="block">{t("projects.common.workMinutes")}<input autoFocus className={FIELD} type="number" name="minutes" required min={budget.maxWorkMinutes} max={100000} defaultValue={budget.maxWorkMinutes} /></label>
      {budget.maxTokens != null && <label className="block">{t("projects.common.tokens")}<input className={FIELD} type="number" name="tokens" required min={budget.maxTokens} defaultValue={budget.maxTokens} /></label>}
      {budget.removable && budget.maxTokens != null && <p>{t("projectNotice.usageCapInfo", { n: budget.maxTokens.toLocaleString() })}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={BTN} data-kind="primary" disabled={busy}>{t("projects.settings.save")}</button>
        {budget.removable && <button type="button" className={BTN} disabled={busy} onClick={() => void save()}>{t("projectNotice.remove")}</button>}
      </div>
    </form> : !notice && !error && <p role="alert">{t("projects.settings.notReady")}</p>}
  </>;
}

function Usage({ group, members }: { group: Group; members: Bot[] }) {
  const [usage, setUsage] = useState<UsageRead | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { let live = true; void projectClient.usage(group.id, { period: "week" }).then((result) => { if (!live) return; if (result.ok) setUsage(result.data); else setError(result.reason); }); return () => { live = false; }; }, [group.id]);
  const millions = (n: number) => `${(n / 1_000_000).toFixed(1)}M`;
  const total = usage ? usage.totals.input + usage.totals.output : 0;
  return <>
    {error && <p role="alert" className="text-[13px] text-ink">{error}</p>}
    {usage && <>
      <p className="mb-3 text-[12px] text-ink-secondary">{t("projects.settings.usageTotal", { total: millions(total) })}</p>
      {usage.byBot.map((row) => { const value = row.input + row.output; const bot = members.find((item) => item.id === row.botId);
        return <div key={row.botId} className="lk-row">
          {bot && <BotAvatar bot={bot} size={28} />}<span className="min-w-0 flex-1 truncate">{bot?.name ?? row.botId}</span><span>{millions(value)}</span>
        </div>; })}
    </>}
  </>;
}

function Advanced({ group, project, onEndProject }: { group: Group; project: ProjectRead | null; onEndProject?: (opener: HTMLButtonElement) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const boardEnabled = useStoreIfAny()?.state.config?.features?.projectsBoard !== false;
  const [showBoard, setShowBoard] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState<"asking" | "sending" | null>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  if (!project) return <p className="text-[13px] text-ink-secondary">{t("projects.settings.notReady")}</p>;
  const settings = project.settings;
  const blocked = projectWriteReason(project);
  const askMode = settings.workProfile === "ask";
  const done = async (result: { ok: boolean; reason?: string }, ok: string) => {
    if (result.ok) { setNotice(ok); setError(null); } else setError(result.reason ?? null);
    // Also after a refusal (a stale revision): the next press then carries the current one.
    await refreshProject(group.id);
  };
  const dismissStop = () => {
    setStopConfirmation(null);
    stopRef.current?.focus();
  };
  const confirmStop = async () => {
    setStopConfirmation("sending");
    const result = await projectClient.control(group.id, "stop");
    if (result.ok) dismissStop();
    else setStopConfirmation("asking");
    const { turns = 0, unconfirmed = 0 } = result.ok ? result.data.stopped : {};
    await done(result, unconfirmed > 0 ? t("projects.settings.stoppedSome", { stopped: turns, unconfirmed }) : `${t("projects.settings.stopped")}${turns > 0 ? ` (${turns})` : ""}`);
  };
  const running = group.workingThreads ? Object.keys(group.workingThreads).length : allHeldTasks(group).filter(task => threadStatus(group, task) === "working").length;
  const row = (label: string, help: string | null, control: ReactNode) => <FormRow label={label} help={help}>{control}</FormRow>;
  return <>
    {notice && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{notice}</p>}
    {error && <p role="alert" className="mb-2 text-[12px] text-ink">{error}</p>}
    {blocked && <p role="status">{blocked}</p>}
    {row(t("projects.settings.askMode"), t("projects.settings.askModeHelp"), <Switch disabled={!!blocked} checked={askMode} aria-label={t("projects.settings.askMode")}
      onChange={async () => done(await projectClient.profile(group.id, settings.revision, askMode ? "auto-in-roots" : "ask"), askMode ? t("projects.settings.askOff") : t("projects.settings.askOn"))} />)}
    {row(t("projects.settings.threadsAtOnce"), t("projects.settings.threadsAtOnceHelp"), <select disabled={!!blocked} aria-label={t("projects.settings.threadsAtOnce")} className="lk-field w-20" value={settings.parallelCards ?? 3}
      onChange={async (event) => done(await projectClient.parallelCards(group.id, settings.revision, Number(event.target.value)), t("memoryReview.saved"))}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</select>)}
    {row(t("projects.settings.pause"), t("projects.settings.pauseHelp"), <button disabled={!!blocked} type="button" className={BTN}
      onClick={async () => done(await projectClient.control(group.id, settings.runState === "paused" ? "resume" : "pause"), settings.runState === "paused" ? t("projects.settings.resumed") : t("projects.settings.paused"))}>{settings.runState === "paused" ? t("projects.settings.resume") : t("projects.settings.pauseButton")}</button>)}
    <div onKeyDown={event => {
      if (!stopConfirmation || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (stopConfirmation === "asking") dismissStop();
    }}>
      {row(t("projects.settings.stopAll"), t("ux.face-g3.running", { count: running }), <button disabled={!!blocked} ref={stopRef} type="button" className={BTN}
        onClick={() => setStopConfirmation(current => current ?? "asking")}>{t("projects.details.stopAll")}</button>)}
      {stopConfirmation && <ProjectBoardDialog size={440} native={false} title={t("ux.face-g3.stopAll")} returnFocusRef={stopRef}
        onClose={() => { if (stopConfirmation === "asking") dismissStop(); }}>
        <div role="group" aria-label={t("projects.details.confirmStopAria")} className="space-y-3">
        <p>{t("projects.details.stopPrompt")}</p>
        <div className="flex flex-wrap gap-2">
          <button autoFocus type="button" className={BTN} data-kind="quiet" disabled={stopConfirmation === "sending"} onClick={dismissStop}>{t("projects.details.keepWorking")}</button>
          <button type="button" className={BTN} data-kind="primary" disabled={!!blocked || stopConfirmation === "sending"} onClick={confirmStop}>{t("projects.details.stopWork")}</button>
        </div>
        </div>
      </ProjectBoardDialog>}
    </div>
    {boardEnabled && settings.parts?.board !== false && !blocked && <div className="mt-3">
      <button type="button" className={BTN} aria-expanded={showBoard} onClick={() => setShowBoard(!showBoard)}>{t("projects.tabs.board")}</button>
      {showBoard && <LazyBoundary inline onRetry={Board.retry}><Suspense fallback={<p role="status">{t("projects.board.loading")}</p>}>
        <Board.Component key={group.id} groupId={group.id} />
      </Suspense></LazyBoundary>}
    </div>}
    {onEndProject && <button type="button" className={`${BTN} mt-3`} onClick={event => onEndProject(event.currentTarget)}>{t("projects.end.title")}</button>}
  </>;
}
