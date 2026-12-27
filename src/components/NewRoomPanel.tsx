// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// New Channel, and New Project where this computer's own window is not at hand. Out of Sidebar.tsx since 1.0.28: it loads
// when it opens, not with the first paint.
import { useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { enterSaves } from "@/lib/composer-enter";
import { useFocusTrap } from "@/lib/focus-trap";
import { t } from "@/lib/i18n";
import { existingTeams, projectSection } from "@/lib/project-team";
import { useStore } from "@/state/store";
import { CHANNEL_PROJECT_GOAL_MAX } from "../../shared/project";
import { BotPickerList } from "./BotPickerList";
import { LayerSurface } from "./LayerSurface";
import type { LoadedLayerProps } from "./LazyOverlay";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

/** Pick members and an optional Work/Personal/project context, then create. */
export function NewRoomPanel({ layerLifecycle, onClose, kind = "channel" }: { layerLifecycle?: LoadedLayerProps; onClose: () => void; kind?: "channel" | "project" }) {
  const { state, dispatch } = useStore();
  const [name, setName] = useState("");
  const [section, setSection] = useState("");
  const [goal, setGoal] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const bots = state.bots.filter((b) => !b.hidden);
  const project = kind === "project";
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
    dispatch({
      type: "createGroup",
      memberIds: [...picked],
      name: name.trim() || undefined,
      section: project ? projectSection(section, teams) : section.trim() || undefined,
      ...(project ? { bulletin: goal.trim(), channelProject: { goal: goal.trim() } } : {}),
    });
    onClose();
  };
  // Portalled: the phone drawer is translated, so a fixed overlay inside it
  // is laid out against the drawer, not the screen.
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: project ? "new-project-form" : "new-channel-form", kind: "dialog", initialFocus: "input", onEscape: onClose, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      {/* Esc closes the panel from any control in it, its bot buttons too, and is used up here so the drawer and the
          page under it stay (src/lib/escape-layer.ts). */}
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="new-channel-title" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-24px)] w-[340px] max-w-[calc(100vw-24px)] rounded-2xl border border-hairline/50 bg-card shadow-2xl")} >
        <BoxHead className="px-4 pt-4"><div id="new-channel-title" className="text-[15px] font-semibold text-ink">{project ? "New Project" : "New Channel"}</div></BoxHead>
        <BoxBody className="px-4 pb-3 pt-0.5">
        <p className="mb-3 text-[12.5px] text-ink-secondary">
          {project ? "A place for work, files and chat. A goal is optional." : "A chat with some bots."}
        </p>
        <input
          aria-label={project ? "Project name" : "Channel name"}
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (enterSaves(e)) create();
          }}
          placeholder={project ? "Project name (for example, Website launch)" : "Channel name (for example, Website launch)"}
          className="mb-3 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        {project && (
          <>
            <label htmlFor="new-project-goal" className="mb-1 block text-[13px] font-semibold text-ink">
              What is it about?
            </label>
            <textarea
              id="new-project-goal"
              value={goal}
              maxLength={CHANNEL_PROJECT_GOAL_MAX}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={(e) => {
                if (enterSaves(e) && (e.metaKey || e.ctrlKey)) create();
              }}
              rows={3}
              placeholder="For example: Get the new website open in time for the spring."
              className="mb-1 w-full resize-y rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
            <p className="mb-3 text-[12px] text-ink-secondary">This becomes the instructions every bot in here follows.</p>
          </>
        )}
        {project ? (
          <label className="mb-3 block text-[13px] font-semibold text-ink">
            {t("project.team.label")}
            <select
              value={projectSection(section, teams) ?? ""}
              onChange={(e) => setSection(e.target.value)}
              aria-label="Project team"
              className="mt-1 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] font-normal text-ink focus:outline-none"
            >
              <option value="">{t("project.team.none")}</option>
              {teams.map((team) => (
                <option key={team} value={team}>
                  {team}
                </option>
              ))}
            </select>
          </label>
        ) : (
        <input
          value={section}
          maxLength={60}
          onChange={(e) => setSection(e.target.value)}
          onKeyDown={(e) => {
            if (enterSaves(e)) create();
          }}
          placeholder="Team (optional): Work, Personal, Client…"
          aria-label={project ? "Project team" : "Channel team"}
          className="mb-3 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        )}
        <BotPickerList
          bots={bots}
          picked={picked}
          onToggle={toggle}
          emptyHint="Create a bot first. Channels are made of bots."
          bounded={false}
        />
        </BoxBody>
        <BoxFoot className="border-t border-hairline/40 px-4 py-3">
        <button
          onClick={create}
          disabled={!ready}
          className="w-full rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:brightness-110 disabled:opacity-40"
        >
          {project ? "Create Project" : "Create Channel"}
          {picked.size ? ` · ${picked.size} ${picked.size === 1 ? "bot" : "bots"}` : ""}
        </button>
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}
