// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// New project (1.0.26 prototype): one step. Say what it is for, optionally pick
// the folder it saves in, and it starts with one bot answering in Main. No goal,
// no plan, no budget: those were the old project model (D6). Create goes
// through the existing POST /api/projects in chat mode, then opens the project.
import { leaveSettingsPage } from "@/lib/settings-leave";
import type { LoadedLayerProps } from "./LazyOverlay";
import { t } from "@/lib/i18n";
import { type RefObject, useRef, useEffect, useState } from "react";
import { api, useStore, type Group } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { Folder, FolderOpen, Loader2, Plus, X } from "lucide-react";
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "./LayerSurface";
import { BotAvatar } from "./Avatar";
import { Button, IconButton } from "./ui/Button";
import { Field } from "./ui/Field";
import { Row, Rows, Lead } from "./ui/Row";
import { BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "./ui/BoxShell";
import "./ui/look-more.css";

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
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api("/api/projects/new-options").then(value => {
      if (live) setOptions(value as Options);
    }).catch(() => { if (live) setLoadFailed(true); });
    return () => { live = false; };
  }, [attempt]);
  const lead = options?.members.find((member) => member.id === state.selectedId)
    ?? options?.members.find((member) => member.id === state.lastDirectBotId)
    ?? options?.chief ?? options?.members[0] ?? null;
  const dialog = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialog, true, { name: "new-project-dialog", kind: "dialog", initialFocus: "input",
    returnFocusTo: layerLifecycle?.opener ?? returnFocusRef?.current, lease: layerLifecycle?.lease, onEscape: onClose });
  const [invalid, setInvalid] = useState(false);
  const canPick = Boolean(window.muragebox?.pickFolder);
  function submit() {
    if (busy) return;
    if (!what.trim()) { setInvalid(true); dialog.current?.querySelector("input")?.focus(); return; }
    if (!lead) { setError(t("projects.newErr.members")); return; }
    leaveSettingsPage(() => void create(lead.id));
  }
  async function create(leadId: string) {
    setBusy(true); setError("");
    try {
      const result = await api("/api/projects", { method: "POST", body: JSON.stringify({
        clientId, purpose: what.trim(), name: projectNameFrom(what), mode: "chat", members: [leadId], leadBotId: leadId,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone, folder: folder ?? "",
      }) }) as { group: Group };
      // The new room is in the store before it is selected: the stream's own frame may arrive after this answer.
      dispatch({ type: "groupPatched", origin: fromAnswer(result.group), group: result.group });
      dispatch({ type: "select", id: result.group.id });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("projects.new.createFailed")); } finally { setBusy(false); }
  }
  const pick = async () => {
    try {
      const chosen = await window.muragebox?.pickFolder?.(folder ?? undefined);
      if (chosen) { setFolder(chosen); setError(""); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const title = t("projects.new.title");
  const label = "mb-1.5 block text-[12.5px] font-medium";
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-2" onMouseDown={event => event.target === event.currentTarget && onClose()}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="new-project-title" tabIndex={-1}
        className={`${BOX_FRAME} lk-dialog w-full max-w-[560px] max-h-[calc(var(--vvh,100dvh)-16px)]`} data-size="560">
        <BoxHead className="lk-dialog-head">
          <h2 id="new-project-title" className="lk-dialog-title">{title}</h2>
          <IconButton icon={X} name={t("projects.dialog.closeTitled", { title })} onClick={onClose} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <form id="project-new-form" className="space-y-4" onSubmit={event => { event.preventDefault(); submit(); }}>
            <div>
              <label className={label} htmlFor="project-purpose">{t("projects.new.what")}</label>
              <Field id="project-purpose" label={t("projects.new.what")} maxLength={2000} placeholder={t("projects.new.whatPlaceholder")}
                aria-invalid={invalid} aria-describedby={invalid ? "purpose-error" : undefined} value={what}
                onChange={event => { setWhat(event.target.value); setInvalid(false); }} />
              {invalid && <p role="alert" id="purpose-error" className="mt-1 text-danger">{t("projects.new.sayWhat")}</p>}
            </div>
            <fieldset>
              <legend className={label}>{t("projects.page.sources")}</legend>
              <div className="rounded-xl border border-[var(--lk-line)]"><Rows><Row lead={<Lead icon={folder ? FolderOpen : Folder} />}
                title={folder ? <span className="flex min-w-0" title={folder}><span className="truncate">{folder.slice(0, -16)}</span><span className="shrink-0">{folder.slice(-16)}</span></span> : t("ux.face-g2.new.noFolder")}
                meta={folder && t("projects.page.savesHere")}
                actions={folder ? <IconButton icon={X} name={t("projects.new.removeFolder")} onClick={() => { setFolder(null); setError(""); }} />
                  : canPick && <Button icon={Plus} onClick={pick}>{t("ux.face-g2.new.add")}</Button>} /></Rows></div>
              <p className="mt-1.5 text-[12.5px] text-ink-secondary">{t("projects.new.sourcesHelp")}</p>
            </fieldset>
            <fieldset>
              <legend className={label}>{t("projects.new.startsWith")}</legend>
              {lead ? <div className="rounded-xl border border-[var(--lk-line)]"><Rows><Row lead={<BotAvatar bot={state.bots.find(bot => bot.id === lead.id) ?? { name: lead.name, color: "cyan" }} size={36} animated={false} />}
                title={t("ux.face-g2.new.answers", { name: lead.name })} meta={t("ux.face-g2.new.more")} /></Rows></div>
                : options ? <p>{t("projects.newErr.members")}</p>
                : loadFailed ? <div role="alert" className="flex items-center justify-between gap-2 text-danger">
                  {t("projects.new.membersLoadError")}
                  <Button onClick={() => { setLoadFailed(false); setAttempt(value => value + 1); }}>{t("ux.face-g2.new.retry")}</Button>
                </div> : <p className="flex gap-2" role="status"><Loader2 size={16} className="animate-spin" />{t("ux.face-g2.new.loading")}</p>}
            </fieldset>
          </form>
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          {error && <p role="alert" className="min-w-0 flex-1 break-words text-danger">{error}</p>}
          <Button kind="quiet" onClick={onClose}>{t("ux.face-g2.cancel")}</Button>
          <Button kind="primary" type="submit" form="project-new-form" disabled={busy || !lead}>{t("projects.new.create")}</Button>
        </BoxFoot>
      </div>
    </div>
  </LayerSurface>;
}
