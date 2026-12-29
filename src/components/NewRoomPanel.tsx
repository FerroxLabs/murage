// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// New Channel, and New Project where this computer's own window is not at hand. Out of Sidebar.tsx since 1.0.28: it loads
// when it opens, not with the first paint.
import { useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { Button, IconButton } from "./ui/Button";
import { Field, Select, TextArea } from "./ui/Field";
import { Checkbox, Checkboxes } from "./ui/Checkbox";
import { BotAvatar } from "./Avatar";
import "./ui/look-more.css";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { enterSaves } from "@/lib/composer-enter";
import { useFocusTrap } from "@/lib/focus-trap";
import { t } from "@/lib/i18n";
import { existingTeams, projectSection } from "@/lib/project-team";
import { useStore } from "@/state/store";
import { CHANNEL_PROJECT_GOAL_MAX } from "../../shared/project";
import { LayerSurface } from "./LayerSurface";
import type { LoadedLayerProps } from "./LazyOverlay";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

/** Pick members and an optional Work/Personal/project context, then create. */
export function NewRoomPanel({ layerLifecycle, onClose, kind = "channel" }: { layerLifecycle?: LoadedLayerProps; onClose: () => void; kind?: "channel" | "project" }) {
  const { state, dispatch } = useStore();
  const [name, setName] = useState("");
  const [section, setSection] = useState("");
  const [adding, setAdding] = useState(false);
  const [goal, setGoal] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const bots = state.bots.filter((b) => !b.hidden);
  const project = kind === "project";
  const [search, setSearch] = useState("");
  const searchable = !project && bots.length > 8;
  const filter = searchable ? search.trim().toLowerCase() : "";
  const visible = filter ? bots.filter(bot => bot.name.toLowerCase().includes(filter)) : bots;
  const teams = existingTeams(state.bots, state.groups);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // A project needs its goal before it can be created: the goal is the only
  // thing that makes it one, and it doubles as the instructions every bot in
  // it follows, so the person says what the work is exactly once.
  const ready = picked.size > 0 && (!project || Boolean(goal.trim()));
  const create = () => {
    if (!ready) return;
    leaveSettingsPage(() => {
      dispatch({
        type: "createGroup",
        memberIds: [...picked],
        name: name.trim() || undefined,
        section: project ? projectSection(section, teams) : section.trim() || undefined,
        ...(project ? { bulletin: goal.trim(), channelProject: { goal: goal.trim() } } : {}),
      });
      onClose();
    });
  };
  // Portalled: the phone drawer is translated, so a fixed overlay inside it
  // is laid out against the drawer, not the screen.
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: project ? "new-project-form" : "new-channel-form", kind: "dialog", initialFocus: "input", onEscape: onClose, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  const label = "mb-1.5 block text-[12.5px] font-medium";
  const title = t(project ? "projects.new.title" : "ux.face-g2.new.channel");
  const nameLabel = t(project ? "ux.face-g2.new.projectName" : "ux.face-g2.new.channelName");
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 p-2"
      onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="new-channel-title" data-size="440"
      className={`${BOX_FRAME} lk-dialog w-full max-w-[440px] max-h-[calc(var(--vvh,100dvh)-24px)]`}>
      <BoxHead className="lk-dialog-head">
        <h2 id="new-channel-title" className="lk-dialog-title">{title}</h2>
        <IconButton icon={X} name={t("projects.dialog.close")} onClick={onClose} />
      </BoxHead>
      <BoxBody className="lk-dialog-body">
        <div>
          <label htmlFor="new-room-name" className={label}>{t("ux.face-g2.new.name")}</label>
          <Field id="new-room-name" label={nameLabel} maxLength={100} value={name} onChange={e => setName(e.target.value)}
            onKeyDown={e => { if (enterSaves(e)) create(); }} placeholder={t(project ? "ux.face-g2.new.projectHint" : "ux.face-g2.new.channelHint")} />
        </div>
        {project && <div>
          <label className={label} htmlFor="new-project-goal">{t("ux.face-g2.new.goal")}</label>
          <TextArea id="new-project-goal" label={t("ux.face-g2.new.goal")} value={goal} maxLength={CHANNEL_PROJECT_GOAL_MAX}
            onChange={e => setGoal(e.target.value)} onKeyDown={e => { if (enterSaves(e) && (e.metaKey || e.ctrlKey)) create(); }}
            rows={3} placeholder={t("ux.face-g2.new.goalHint")} />
          <p className="text-ink-secondary">{t("ux.face-g2.new.goalHelp")}</p>
        </div>}
        <div>
          <label htmlFor="new-room-team" className={label}>{t(project ? "project.team.label" : "ux.face-g2.new.team")}</label>
          <Select id="new-room-team" label={t(project ? "ux.face-g2.new.projectTeam" : "ux.face-g2.new.channelTeam")}
            value={adding ? "new" : section ? String(teams.indexOf(section)) : ""}
            onChange={event => {
              const value = event.target.value;
              setAdding(value === "new");
              setSection(value && value !== "new" ? teams[Number(value)] ?? "" : "");
            }}>
            <option value="">{t("project.team.none")}</option>
            {teams.map((team, index) => <option key={team} value={index}>{team}</option>)}
            {!project && <option value="new">{t("ux.face-g2.new.newTeam")}</option>}
          </Select>
          {adding && <Field autoFocus className="mt-1.5" label={t("ux.face-g2.menu.newTeam")} maxLength={60}
            value={section} onChange={e => setSection(e.target.value)} onKeyDown={e => { if (enterSaves(e)) create(); }} />}
        </div>
        <fieldset>
          <legend className={label}>{t("ux.face-g2.new.bots")}</legend>
          {searchable && <Field icon={Search} label={t("ux.face-g1a.find")} placeholder={t("ux.face-g1a.find")}
            value={search} onChange={event => setSearch(event.target.value)} />}
          {filter && !visible.length && <p className="lk-meta" role="status">{t("ux.face-g1a.noBots")}</p>}
          <Checkboxes label={t("ux.face-g2.new.bots")}>
            {visible.map(bot => <Checkbox key={bot.id} lead={<BotAvatar bot={bot} size={28} animated={false} />} label={bot.name}
              meta={bot.title} checked={picked.has(bot.id)} onChange={() => toggle(bot.id)} />)}
            {!bots.length && <p>{t("ux.face-g2.new.empty")}</p>}
          </Checkboxes>
        </fieldset>
      </BoxBody>
      <BoxFoot className="lk-dialog-foot">
        <span className="mr-auto text-[12px] text-ink-secondary">{!project && t("ux.face-g2.new.help")} {picked.size > 0 && t("ux.face-g2.new.selected", { n: picked.size })}</span>
        <Button kind="quiet" onClick={onClose}>{t("ux.face-g2.cancel")}</Button>
        <Button kind="primary" onClick={create} disabled={!ready}>{t(project ? "projects.new.create" : "ux.face-g2.new.create")}</Button>
      </BoxFoot>
    </div>
  </div></LayerSurface>;
}
