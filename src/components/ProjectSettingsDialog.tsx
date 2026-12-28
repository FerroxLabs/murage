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
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useFocusTrap } from "@/lib/focus-trap";
import type { LoadedLayerProps } from "./LazyOverlay";
import { LayerSurface } from "@/components/LayerSurface";
import { saveChannelInstructions, useInstructionsSave, type InstructionsAnswer } from "./ChannelDetailsPanel";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { api, useStore, type Bot, type BotAnnouncement, type Group } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { raiseTransientError } from "@/state/chat-error";
import { groupNumbers } from "@/lib/record-numbers";
import { projectCloseOffered, type ProjectRead, type UsageRead } from "@/lib/project-client";
import { projectClient, refreshProject } from "@/lib/use-project";
import { memorySource, useProjectMemories } from "@/lib/project-memory-ui";
import { leadOf, type ProjectSettingsTab } from "./ProjectPage";
import { Switch } from "./SettingsPrimitives";
import { suggestsNextSteps } from "../../shared/suggested-next";
import { enterSaves } from "@/lib/composer-enter";

const TABS: ProjectSettingsTab[] = ["general", "members", "memory", "usage", "advanced"];
const BTN = "min-h-9 rounded-lg border border-hairline px-3 text-[13px] text-ink hover:bg-raised disabled:opacity-50";
const PRI = "min-h-9 rounded-lg bg-accent px-3 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-50";
const FIELD = "w-full rounded-lg border border-hairline bg-app px-2.5 py-2 text-[13px] text-ink";

export default function ProjectSettingsDialog({ group, members, project, initialTab, onClose, onContext, onDelete, onEndProject, layerLifecycle }: {
  group: Group; members: Bot[]; project: ProjectRead | null; initialTab: ProjectSettingsTab; onClose: () => void; onContext: () => void;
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
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("projects.page.settings")} className={`${BOX_FRAME} max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-[720px] max-w-[calc(100vw-1.5rem)] rounded-2xl border border-hairline/50 bg-card shadow-2xl`}>
      <BoxHead className="flex items-center justify-between px-5 pt-4"><h2 className="text-[17px] font-semibold text-ink">{t(`projects.settings.tabs.${tab}`)}</h2>
        <button type="button" className="min-h-9 min-w-9 rounded-lg hover:bg-raised" aria-label={t("projects.settings.close")} onClick={onClose}>✕</button></BoxHead>
      <BoxBody className="flex min-h-0">
      <nav aria-label={t("projects.page.settings")} className="flex w-40 shrink-0 flex-col gap-0.5 border-r border-hairline/40 p-2">
        {TABS.map((key) => <button key={key} type="button" aria-current={tab === key ? "page" : undefined} onClick={() => setTab(key)}
          className={`min-h-9 rounded-lg px-2.5 text-left text-[13px] ${tab === key ? "bg-accent/15 font-medium text-ink" : "text-ink-secondary hover:bg-raised"}`}>{t(`projects.settings.tabs.${key}`)}</button>)}
      </nav>
      <div className="min-w-0 flex-1 p-5 pt-3">
        {tab === "general" && <General group={group} project={project} onClose={onClose} onContext={onContext} onDelete={onDelete} />}
        {tab === "members" && <Members group={group} members={members} project={project} />}
        {tab === "memory" && <Memory group={group} />}
        {tab === "usage" && <Usage group={group} members={members} />}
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
    <textarea id="project-settings-instructions" rows={7} readOnly={Boolean(pending)} className={FIELD} value={instructions} onChange={(event) => { const text = event.target.value; setInstructions((edit) => ({ text, was: edit?.was ?? group.bulletin })); setSaved(false); }} />
    <p className="mb-3 mt-1 text-[12px] text-ink-secondary">{t("projects.settings.instructionsHelp")}</p>
    <p className="mb-1 text-[13px] font-semibold text-ink">{t("projects.page.sources")}</p>
    <button type="button" className={`${BTN} mb-4`} onClick={() => { onClose(); onContext(); }}>{t("projects.settings.manageInContext")}</button>
    {archiveError && <p role="alert">{archiveError}</p>}
    {stopGoal && <p>{t("projects.close.signOff")}</p>}
    {canArchive && <p id={archiveEffectsId} className="mb-2 text-[12px] text-ink-secondary">{t("projects.settings.archiveEffects")}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={PRI} disabled={Boolean(pending)} onClick={save}>{t("projects.settings.save")}</button>
      {unsaved && !pending && !saveError && <span className="text-[12px] text-ink-secondary">{t("markdownEditor.status.dirty")}</span>}
      {saveError && <p role="alert" className="text-[12px] text-ink">{saveError}</p>}
      {saved && <span role="status" className="text-[12px] text-ink-secondary">{t("projects.settings.saved")}</span>}
      <span className="flex-1" />
      {canArchive && <button type="button" className={BTN} aria-describedby={archiveEffectsId} disabled={archiving} onClick={archive}>
        {t(stopGoal ? "projects.close.stopAndClose" : "projects.settings.archive")}
      </button>}
      <button type="button" className={BTN} onClick={onDelete}>{t("projects.settings.delete")}</button>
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
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [savingSuggestion, setSavingSuggestion] = useState(false);
  const saving = useSyncExternalStore(subscribeMemberSaves, () => pendingMemberSaves.has(group.id), () => false);
  const others = state.bots.filter((bot) => !group.memberIds.includes(bot.id));
  const saveMembers = async (memberIds: string[]) => {
    if (pendingMemberSaves.has(group.id)) return false;
    pendingMemberSaves.add(group.id);
    for (const listener of memberSaveListeners) listener();
    try {
      const { group: saved }: { group?: Group } = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ memberIds }) });
      if (!Array.isArray(saved?.memberIds)) throw new Error(t("projects.autonomy.saveFailed"));
      dispatch({ type: "groupPatched", origin: fromAnswer(saved), group: { id: group.id, memberIds: saved.memberIds, defaultResponder: saved.defaultResponder, ...groupNumbers(saved) } });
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
    {members.map((bot) => <div key={bot.id} className="flex flex-wrap items-center gap-2 border-b border-hairline/40 py-2 text-[13px] text-ink">
      <span className="min-w-0 flex-1 truncate">{bot.name}{bot.id === lead?.id && <small className="text-ink-secondary"> · {t("projects.settings.answersInMain")}</small>}</span>
      <label className="flex min-h-11 shrink-0 items-center gap-2">
        <span>{t("ux.projsuggest.setting.title")}</span>
        <Switch checked={suggestsNextSteps(bot.suggestNextSteps, true)} disabled={savingSuggestion}
          aria-label={t("ux.projsuggest.setting.switchLabel")}
          onClick={async () => {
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
        <button type="button" className={BTN} disabled={saving} onClick={() => void saveMembers(group.memberIds.filter((id) => id !== bot.id))}>{t("projects.settings.remove")}</button>
      </>}
    </div>)}
    <label className="mb-1 mt-3 block text-[13px] font-semibold text-ink" htmlFor="project-settings-add">{t("projects.settings.addBot")}</label>
    <div className="flex gap-2"><select id="project-settings-add" className={FIELD} disabled={saving} value={pick} onChange={(event) => setPick(event.target.value)}>
      <option value="">{t("projects.settings.choose")}</option>{others.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
    </select><button type="button" className={BTN} disabled={!pick || saving} onClick={async () => {
      if (await saveMembers([...group.memberIds, pick])) setPick("");
    }}>{t("projects.settings.add")}</button></div>
  </>;
}

function Memory({ group }: { group: Group }) {
  const [query, setQuery] = useState("");
  const memory = useProjectMemories(group.id, query);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState("");
  const you = t("projects.settings.you");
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
    {memory.records === null ? null : memory.records.length === 0 ? <p className="text-[13px] text-ink-secondary">{query.trim() ? t("projects.settings.noMatch") : t("projects.settings.noMemory")}</p>
      : <ul aria-label={t("projects.page.memory")}>{memory.records.map((record) => <li key={record.id} className="mb-2 rounded-lg bg-raised p-2.5 text-[13px] text-ink">
        {editing === record.id ? <>
          <textarea aria-label={t("projects.settings.edit")} rows={2} className={FIELD} value={draft} onChange={(event) => setDraft(event.target.value)} />
          <div className="mt-1.5 flex gap-2"><button type="button" className={BTN} disabled={memory.busy || !draft.trim()} onClick={async () => { if (await memory.edit(record, draft.trim())) { setEditing(null); setNotice(t("projects.settings.memoryUpdated")); } }}>{t("projects.settings.save")}</button>
            <button type="button" className={BTN} onClick={() => setEditing(null)}>{t("projects.settings.cancel")}</button></div>
        </> : <>
          <span className="block">{record.text}</span>
          <small className="block text-ink-secondary">{[memorySource(record, you), record.createdAt ? new Date(record.createdAt).toLocaleDateString() : null].filter(Boolean).join(" · ")}</small>
          <div className="mt-1.5 flex gap-2"><button type="button" className={BTN} onClick={() => { setEditing(record.id); setDraft(record.text); }}>{t("projects.settings.edit")}</button>
            <button type="button" className={BTN} disabled={memory.busy} onClick={async () => { setNotice(null); if (await memory.forget(record)) setNotice(t("memoryReview.forgotten")); }}>{t("projects.settings.forget")}</button></div>
        </>}
      </li>)}</ul>}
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
        return <div key={row.botId} className="mb-2 text-[13px] text-ink"><div className="flex justify-between"><span>{bot?.name ?? row.botId}</span><span>{millions(value)}</span></div>
          <div className="h-1.5 rounded bg-raised"><i className="block h-full rounded bg-accent" style={{ width: `${total ? (value / total) * 100 : 0}%` }} /></div></div>; })}
    </>}
  </>;
}

function Advanced({ group, project, onEndProject }: { group: Group; project: ProjectRead | null; onEndProject?: (opener: HTMLButtonElement) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stopConfirmation, setStopConfirmation] = useState<"asking" | "sending" | null>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  if (!project) return <p className="text-[13px] text-ink-secondary">{t("projects.settings.notReady")}</p>;
  const settings = project.settings;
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
  const row = (label: string, help: string | null, control: ReactNode) => <div className="flex items-center gap-3 border-b border-hairline/40 py-3 text-[13px] text-ink"><span className="min-w-0 flex-1">{label}{help && <small className="block text-ink-secondary">{help}</small>}</span>{control}</div>;
  return <>
    {notice && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{notice}</p>}
    {error && <p role="alert" className="mb-2 text-[12px] text-ink">{error}</p>}
    {row(t("projects.settings.askMode"), t("projects.settings.askModeHelp"), <button type="button" role="switch" aria-checked={askMode} aria-label={t("projects.settings.askMode")} className={BTN}
      onClick={async () => done(await projectClient.profile(group.id, settings.revision, askMode ? "auto-in-roots" : "ask"), askMode ? t("projects.settings.askOff") : t("projects.settings.askOn"))}>{askMode ? t("projects.settings.on") : t("projects.settings.off")}</button>)}
    {row(t("projects.settings.threadsAtOnce"), t("projects.settings.threadsAtOnceHelp"), <select aria-label={t("projects.settings.threadsAtOnce")} className="w-20 rounded-lg border border-hairline bg-app px-2 py-1.5" value={settings.parallelCards ?? 3}
      onChange={async (event) => done(await projectClient.parallelCards(group.id, settings.revision, Number(event.target.value)), t("memoryReview.saved"))}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</select>)}
    {row(t("projects.settings.pause"), t("projects.settings.pauseHelp"), <button type="button" className={BTN}
      onClick={async () => done(await projectClient.control(group.id, settings.runState === "paused" ? "resume" : "pause"), settings.runState === "paused" ? t("projects.settings.resumed") : t("projects.settings.paused"))}>{settings.runState === "paused" ? t("projects.settings.resume") : t("projects.settings.pauseButton")}</button>)}
    <div onKeyDown={event => {
      if (!stopConfirmation || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (stopConfirmation === "asking") dismissStop();
    }}>
      {row(t("projects.settings.stopAll"), null, <button ref={stopRef} type="button" className={BTN}
        onClick={() => setStopConfirmation(current => current ?? "asking")}>{t("projects.details.stopAll")}</button>)}
      {stopConfirmation && <div role="group" aria-label={t("projects.details.confirmStopAria")} className="space-y-2 rounded-lg border border-hairline p-3">
        <p>{t("projects.details.stopPrompt")}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={BTN} disabled={stopConfirmation === "sending"} onClick={confirmStop}>{t("projects.details.stopWork")}</button>
          <button autoFocus type="button" className={BTN} disabled={stopConfirmation === "sending"} onClick={dismissStop}>{t("projects.details.keepWorking")}</button>
        </div>
      </div>}
    </div>
    {onEndProject && <button type="button" className={`${BTN} mt-3`} onClick={event => onEndProject(event.currentTarget)}>{t("projects.end.title")}</button>}
  </>;
}
