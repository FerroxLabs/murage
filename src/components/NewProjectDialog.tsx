// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// New project (1.0.26 prototype): one step. Say what it is for, optionally pick
// the folder it saves in, and it starts with one bot answering in Main. No goal,
// no plan, no budget: those were the old project model (D6). Create goes
// through the existing POST /api/projects in chat mode, then opens the project.
import type { LoadedLayerProps } from "./LazyOverlay";
import { t } from "@/lib/i18n";
import { type RefObject, useEffect, useState } from "react";
import { api, useStore, type Group } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { BOARD_BUTTON, BOARD_INPUT, ProjectBoardDialog } from "./ProjectBoardDialog";
import "./project-board.css";

type Options = { members: Array<{ id: string; name: string }>; chief?: { id: string; name: string } };

/** The project's name from what it is for: "Plan the Lisbon book launch" -> "Lisbon book launch". */
export function projectNameFrom(what: string): string {
  const name = what.trim().replace(/^(plan|make|build|write)\s+(the\s+)?/i, "").replace(/^./, (c) => c.toUpperCase()).slice(0, 32).trim();
  return name || what.trim().slice(0, 32);
}

export default function NewProjectDialog({ layerLifecycle, onClose, returnFocusRef }: { onClose: () => void; returnFocusRef?: RefObject<HTMLElement | null> } & { layerLifecycle?: LoadedLayerProps }) {
  const { state, dispatch } = useStore();
  const [clientId] = useState(() => crypto.randomUUID());
  const [what, setWhat] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [options, setOptions] = useState<Options | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { let live = true; api("/api/projects/new-options").then((value) => { if (live) setOptions(value as Options); }).catch(() => { if (live) setError(t("projects.new.membersLoadError")); }); return () => { live = false; }; }, []);
  const lead = options?.members.find((member) => member.id === state.selectedId)
    ?? options?.members.find((member) => member.id === state.lastDirectBotId)
    ?? options?.chief ?? options?.members[0] ?? null;
  const canPick = Boolean(window.muragebox?.pickFolder);
  async function create() {
    if (busy) return;
    if (!what.trim()) { setError(t("projects.new.sayWhat")); return; }
    if (!lead) { setError(t("projects.newErr.members")); return; }
    setBusy(true); setError("");
    try {
      const result = await api("/api/projects", { method: "POST", body: JSON.stringify({
        clientId, purpose: what.trim(), name: projectNameFrom(what), mode: "chat", members: [lead.id], leadBotId: lead.id,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone, folder: folder ?? "",
      }) }) as { group: Group };
      // The new room is in the store before it is selected: the stream's own frame may arrive after this answer.
      dispatch({ type: "groupPatched", origin: fromAnswer(result.group), group: result.group });
      dispatch({ type: "select", id: result.group.id });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("projects.new.createFailed")); } finally { setBusy(false); }
  }
  return <ProjectBoardDialog layerLifecycle={layerLifecycle} native={false} title={t("projects.new.title")} onClose={onClose} returnFocusRef={returnFocusRef}
    actions={<>{error && <p role="alert" className="min-w-0 flex-1">{error}</p>}<button type="submit" form="project-new-form" className={BOARD_BUTTON} disabled={busy || !lead}>{t("projects.new.create")}</button></>}>
    <form id="project-new-form" className="space-y-4" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label className="block">{t("projects.new.what")}<input maxLength={2000} className={BOARD_INPUT} placeholder={t("projects.new.whatPlaceholder")} value={what} onChange={(event) => setWhat(event.target.value)} /></label>
      <fieldset><legend>{t("projects.page.sources")}</legend>
        {folder
          ? <p className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate">{folder} <small>{t("projects.page.savesHere")}</small></span><button type="button" className={BOARD_BUTTON} aria-label={t("projects.new.removeFolder")} onClick={() => setFolder(null)}>✕</button></p>
          : <p>{t("projects.new.noSources")}</p>}
        {canPick && <button type="button" className={BOARD_BUTTON} onClick={() => void window.muragebox?.pickFolder?.(folder ?? undefined).then((chosen) => { if (chosen) setFolder(chosen); })}>{t("projects.new.addFolder")}</button>}
        <p>{t("projects.new.sourcesHelp")}</p>
      </fieldset>
      <fieldset><legend>{t("projects.new.startsWith")}</legend>
        <p>{lead ? t("projects.new.leadAnswers", { name: lead.name }) : options ? t("projects.newErr.members") : t("projects.new.loadingMembers")}</p>
      </fieldset>
    </form>
  </ProjectBoardDialog>;
}
