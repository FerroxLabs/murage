// Everything about one channel, in one place you can get to from its header.
//
// Before this, a channel's instructions were a one-line strip above the
// transcript, its folder was a chip, its lead was a dropdown, its members
// were a row of faces, and what it remembered was nowhere at all. Four
// sections, one panel: About, Members, Files, Memory.
//
// It opens and closes exactly like ManageMembersPanel — a modal over the
// channel, Escape closes it, Tab stays inside it, and focus goes back to the
// control that opened it — because a person should not have to learn two
// different panels in the same header.
import { imeComposing } from "@/lib/composer-enter";
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { FolderOpen, X } from "lucide-react";

import { api, useStore, type Action, type Bot, type Group, type GroupDefaultResponder } from "@/state/store";
import { raiseTransientError } from "@/state/chat-error";
import { fromAnswer } from "@/state/answer-tag";
import { groupNumbers } from "@/lib/record-numbers";
import { t } from "@/lib/i18n";
import type { MemoryRecord } from "../../shared/memory";
import { BotAvatar } from "./Avatar";
import { BotPickerList } from "./BotPickerList";
import { nextMemberIds } from "@/lib/room-members";
import { autoFallbackBot, deciderRoutesRooms, effectiveDefaultResponder } from "@/lib/group-routing";
import { shortPath } from "@/lib/short-path";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { openTeamSettings } from "@/lib/team-manage";
import {
  CHANNEL_DETAILS_SECTIONS,
  CHANNEL_DETAILS_SECTION_LABELS,
  channelNoun,
  roomMemorySentence,
  type ChannelDetailsSection,
} from "@/lib/channel-surface";

// Re-exported so a caller that already has this panel does not need to know
// the words live in a lib module of their own.
export {
  CHANNEL_DETAILS_SECTIONS,
  CHANNEL_DETAILS_SECTION_LABELS,
  channelNoun,
  roomMemorySentence,
  type ChannelDetailsSection,
};

type MemoryAudience = { id: string; kind: string; ownerKey: string; label: string };

const FIELD_LABEL = "text-[13px] font-semibold text-ink";
const FIELD_NOTE = "mt-0.5 text-[12.5px] text-ink-secondary";
const CARD = "rounded-xl border border-hairline/40 bg-panel/60 p-3.5";
const BUTTON =
  "rounded-lg bg-raised px-3 py-2 text-[13px] text-ink hover:brightness-110 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
const PRIMARY =
  "rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

export function ChannelDetailsPanel({
  group,
  onClose,
  triggerRef,
  initialSection = "about",
}: {
  group: Group;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  initialSection?: ChannelDetailsSection;
}) {
  const { state } = useStore();
  const [section, setSection] = useState<ChannelDetailsSection>(initialSection);
  const dialogRef = useRef<HTMLDivElement>(null);

  const members = useMemo(
    () => group.memberIds.map((id) => state.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b)),
    [group.memberIds, state.bots],
  );

  // Same focus contract as ManageMembersPanel: first control focused, Escape
  // closes, Tab cycles inside, and the opener gets focus back on the way out.
  const layer = useFocusTrap(dialogRef, true, { name: "channel-details", kind: "dialog", returnFocusTo: triggerRef.current, onEscape: onClose });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40 p-3"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${group.name} details`}
        className={cn(BOX_FRAME, "max-h-[min(760px,calc(var(--vvh,100dvh)-1.5rem))] w-[min(620px,calc(100vw-1.5rem))] rounded-2xl border border-hairline/50 bg-card shadow-2xl")}
      >
        <BoxHead className="items-start border-b border-hairline/40 px-4 py-3.5">
          <div className="min-w-0">
            <div className="truncate text-[15px] font-semibold text-ink">{group.name}</div>
            <div className="truncate text-[12.5px] text-ink-secondary">
              {members.length} {members.length === 1 ? "bot" : "bots"} in this {channelNoun(group)}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close details" title="Close" className={BUTTON}>
            <X size={15} />
          </button>
        </BoxHead>

        <div role="tablist" aria-label="Channel details sections" className="flex shrink-0 gap-1 border-b border-hairline/40 px-3 py-2">
          {CHANNEL_DETAILS_SECTIONS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={section === id}
              onClick={() => setSection(id)}
              className={cn(
                "rounded-lg px-3 py-1.5 text-[13px]",
                section === id ? "bg-accent/15 font-medium text-accent" : "text-ink-secondary hover:bg-raised hover:text-ink",
              )}
            >
              {CHANNEL_DETAILS_SECTION_LABELS[id]}
            </button>
          ))}
        </div>

        <BoxBody className="space-y-3 p-4">
          {section === "about" && group.section?.trim() && (
            <div className={CARD}>
              <span className={FIELD_LABEL}>Team</span>
              <p className={FIELD_NOTE}>This {channelNoun(group)} is filed under the {group.section.trim()} team.</p>
              <button
                type="button"
                onClick={() => {
                  const team = group.section!.trim();
                  onClose();
                  openTeamSettings(team, "members");
                }}
                className={cn(BUTTON, "mt-2 min-h-11")}
              >
                Manage {group.section.trim()} team
              </button>
            </div>
          )}
          {section === "about" && <AboutSection group={group} members={members} />}
          {section === "members" && <MembersSection group={group} onSaved={onClose} />}
          {section === "files" && <FilesSection group={group} members={members} />}
          {section === "memory" && <MemorySection group={group} />}
        </BoxBody>
      </div>
    </div></LayerSurface>;
}

/** Instructions, the lead responder and the folder. The three things that
 * decide how this channel behaves, in the order a person asks about them. */
/** The one unanswered instructions save per channel (SE12). Outside the component: switching tabs remounts About while it is unanswered,
 * and whichever About is open hears the answer. The room's pinned line saves through the same function, so About and the pinned line
 * never have two saves of one channel in flight. */
type InstructionsAnswer = { text: string; kept?: string; refused?: { cause: unknown } };
type InstructionsSave = { hear?: (answer: InstructionsAnswer) => void };
const instructionSaves = new Map<string, InstructionsSave>();
const saveWatchers = new Set<() => void>();
const watchSaves = (watcher: () => void) => { saveWatchers.add(watcher); return () => { saveWatchers.delete(watcher); }; };
const savesChanged = () => { for (const watcher of saveWatchers) watcher(); };
const reasonOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** The channel's unanswered instructions save, if there is one (About's field and Save, the pinned line wait on it). */
export function useInstructionsSave(groupId: string): InstructionsSave | undefined {
  return useSyncExternalStore(watchSaves, () => instructionSaves.get(groupId));
}

/** Saves a channel's instructions, not optimistic: the room shows the text once the server has answered, and then the answer's text
 * with its record numbers, so a newer frame already held is kept (an open project answers with its brief's rules). A refusal leaves the
 * stored text; its reason goes to the About that hears it, or to the banner. Callers start one only while useInstructionsSave is empty
 * (About's Save waits, the pinned line is disabled), so a channel never has two in flight. */
export function saveChannelInstructions(dispatch: (action: Action) => void, groupId: string, text: string): void {
  const save: InstructionsSave = {};
  instructionSaves.set(groupId, save);
  savesChanged();
  const answered = (answer: InstructionsAnswer) => {
    instructionSaves.delete(groupId);
    savesChanged();
    if (save.hear) save.hear(answer);
    // no About open to show it in: the reason is not lost, it is raised as the banner
    else if (answer.refused) raiseTransientError(dispatch, reasonOf(answer.refused.cause));
  };
  api(`/api/groups/${groupId}`, { method: "PATCH", body: JSON.stringify({ bulletin: text }) }).then(
    (result: { group?: Group }) => {
      if (result?.group) dispatch({ type: "groupPatched", origin: fromAnswer(result.group), group: { id: groupId, bulletin: result.group.bulletin, ...groupNumbers(result.group) } });
      answered({ text, kept: typeof result?.group?.bulletin === "string" ? result.group.bulletin : undefined });
    },
    (cause: unknown) => answered({ text, refused: { cause } }),
  );
}

function AboutSection({ group, members }: { group: Group; members: Bot[] }) {
  const { state, dispatch } = useStore();
  const { capabilities } = useDesktopCapabilities();
  const [instructions, setInstructions] = useState(group.bulletin);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const pending = useInstructionsSave(group.id);
  const saving = pending !== undefined;
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderSaving, setFolderSaving] = useState(false);
  useEffect(() => setInstructions(group.bulletin), [group.id, group.bulletin]);

  const responder = effectiveDefaultResponder(group, members);
  const responderValue = responder.kind === "member" ? `member:${responder.botId}` : responder.kind;
  // Offered while the decision model routes rooms; kept while the room is
  // already on it, so the select is never blank.
  const showAuto = deciderRoutesRooms(state.config) || responder.kind === "auto";
  const autoFallbackName = responder.kind === "auto" ? autoFallbackBot(responder, members)?.name : undefined;
  const pinned = group.pinnedCwd;
  const locked = pinned !== undefined;
  const folder = locked ? pinned ?? undefined : group.cwd;

  // "Saved." only once the server has answered: a closed project refuses the brief with its own sentence, shown here (SE12). Not optimistic
  // and one at a time: while a save is unanswered the field and Save wait, so an answer always speaks for the text on screen.
  const flash = () => { setSaved(true); window.setTimeout(() => setSaved(false), 2_000); };
  const hearRef = useRef<(answer: InstructionsAnswer) => void>(() => {});
  hearRef.current = ({ text, kept, refused }) => {
    // a failed text goes back to what the server holds, with the reason beside it
    if (refused) { setInstructions(group.bulletin); setSaveError(reasonOf(refused.cause)); }
    // accepted: the field shows what the server keeps (an open project's brief rules), not the text typed
    else if (instructions === text) { setInstructions(kept ?? text); flash(); }
  };
  useEffect(() => {
    if (!pending) return;
    const hear = (answer: InstructionsAnswer) => hearRef.current(answer);
    pending.hear = hear;
    return () => { if (pending.hear === hear) pending.hear = undefined; };
  }, [pending]);
  const saveInstructions = () => {
    if (pending) return;
    setSaveError(null);
    if (instructions === group.bulletin) { flash(); return; }
    setSaved(false);
    saveChannelInstructions(dispatch, group.id, instructions);
  };

  const changeResponder = (value: string) => {
    let next: GroupDefaultResponder;
    if (value === "everyone") next = { kind: "everyone" };
    else if (value === "mentions") next = { kind: "mentions" };
    else if (value === "auto") {
      const kept = group.defaultResponder?.kind === "auto" ? group.defaultResponder.fallbackBotId : undefined;
      next = kept ? { kind: "auto", fallbackBotId: kept } : { kind: "auto" };
    }
    else next = { kind: "member", botId: value.slice("member:".length) };
    dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: next } });
  };

  // The folder PATCH is made directly rather than through patchGroup: the
  // server validates the path, and a folder it rejects must not stick.
  const saveFolder = async (cwd: string | null) => {
    setFolderSaving(true);
    setFolderError(null);
    try {
      await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ cwd }) });
    } catch (cause) {
      setFolderError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFolderSaving(false);
    }
  };

  return (
    <>
      <div className={CARD}>
        <label htmlFor="channel-details-instructions" className={FIELD_LABEL}>
          Instructions
        </label>
        <p className={FIELD_NOTE}>Every bot in here follows these. Who does what, the tone, what good looks like.</p>
        <textarea
          id="channel-details-instructions"
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          readOnly={saving}
          onBlur={saveInstructions}
          onKeyDown={(event) => {
            if (imeComposing(event.nativeEvent)) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) saveInstructions();
          }}
          rows={7}
          placeholder="For example: Keep the tone warm and plain. Check with me before anything goes out."
          className="mt-2 w-full resize-y rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
        />
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={saveInstructions} disabled={saving} className={PRIMARY}>
            Save instructions
          </button>
          <span aria-live="polite" className="text-[12.5px] text-ink-secondary">
            {saved ? "Saved." : ""}
          </span>
        </div>
        {saveError && <p role="alert" className="mt-2 text-[12.5px] text-danger">{saveError}</p>}
      </div>

      <div className={CARD}>
        <label htmlFor="channel-details-lead" className={FIELD_LABEL}>
          Who answers
        </label>
        <p className={FIELD_NOTE}>A plain message goes here. Naming a bot with @ always beats this.</p>
        <select
          id="channel-details-lead"
          value={responderValue}
          onChange={(event) => changeResponder(event.target.value)}
          className="mt-2 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink focus:border-accent focus:outline-none"
        >
          <optgroup label="One bot leads">
            {members.map((member) => (
              <option key={member.id} value={`member:${member.id}`}>
                Lead: {member.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="Or">
            <option value="everyone">Everyone responds</option>
            <option value="mentions">Only when mentioned</option>
            {showAuto && <option value="auto">Murage picks who answers</option>}
          </optgroup>
        </select>
        {responder.kind === "auto" && (
          <p className={FIELD_NOTE}>
            {`It picks the best bot for each message. If it can't decide, ${autoFallbackName ?? "the first bot"} answers.`}
          </p>
        )}
      </div>

      <div className={CARD}>
        <span className={FIELD_LABEL}>Folder</span>
        <p className={FIELD_NOTE}>Where every bot in here runs its file and shell tools.</p>
        <div
          className="mt-2 truncate rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12.5px] text-ink"
          title={folder}
        >
          {folder ? shortPath(folder, capabilities.host.homeDir) : <span className="text-ink-secondary">Each bot&apos;s own folder</span>}
        </div>
        {locked ? (
          <p className={FIELD_NOTE}>Fixed for this task after its first turn. Start a new task to work somewhere else.</p>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {window.muragebox?.pickFolder && (
              <button
                type="button"
                disabled={folderSaving}
                onClick={async () => {
                  const chosen = await window.muragebox?.pickFolder?.(group.cwd);
                  if (chosen) await saveFolder(chosen);
                }}
                className={cn(BUTTON, "flex items-center gap-1.5")}
              >
                <FolderOpen size={14} /> Choose a folder
              </button>
            )}
            {group.cwd && (
              <button type="button" disabled={folderSaving} onClick={() => void saveFolder(null)} className={BUTTON}>
                Clear
              </button>
            )}
          </div>
        )}
        {folderError && (
          <p role="alert" className="mt-2 text-[12.5px] text-danger">
            {folderError}
          </p>
        )}
      </div>
    </>
  );
}

/** The same roster picker the header's faces open, inside the panel, so a
 * person looking at a channel's details never has to go back out to change
 * who is in it. */
function MembersSection({ group, onSaved }: { group: Group; onSaved: () => void }) {
  const { state, dispatch } = useStore();
  const [picked, setPicked] = useState<Set<string>>(() => new Set(group.memberIds));

  // An archived bot stays listed while it is still a member, or a channel
  // could keep a member with no way to remove it.
  const bots = useMemo(
    () => state.bots.filter((bot) => !bot.hidden || group.memberIds.includes(bot.id)),
    [state.bots, group.memberIds],
  );

  const toggle = (id: string) =>
    setPicked((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const memberIds = nextMemberIds(
    group.memberIds,
    picked,
    bots.map((bot) => bot.id),
  );
  const changed = memberIds.length !== group.memberIds.length || memberIds.some((id, index) => id !== group.memberIds[index]);

  return (
    <div className={CARD}>
      <span className={FIELD_LABEL}>Members</span>
      <p className={FIELD_NOTE}>Tick a bot to add it, untick to take it out. What it already said stays in the chat.</p>
      <div className="mt-2">
        <BotPickerList bots={bots} picked={picked} onToggle={toggle} emptyHint="Create a bot first. Channels are made of bots." bounded={false} />
      </div>
      {!memberIds.length && <p className="mt-2 text-[12.5px] text-ink-secondary">A channel needs at least one bot.</p>}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={!memberIds.length || !changed}
          onClick={() => {
            dispatch({ type: "patchGroup", groupId: group.id, patch: { memberIds } });
            onSaved();
          }}
          className={PRIMARY}
        >
          Save members
        </button>
      </div>
    </div>
  );
}

/** Two kinds of files belong to a channel: the one folder its own turns run
 * in, and the workspace each member keeps for the task it is on. Both are
 * listed here rather than only the first, because "where did that file go"
 * has both answers. */
export function FilesSection({ group, members }: { group: Group; members: Bot[] }) {
  const { capabilities } = useDesktopCapabilities();
  const [error, setError] = useState<string | null>(null);
  const folder = group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd ?? undefined;
  const reveal = window.muragebox?.revealWorkspace;

  const openWorkspace = (bot: Bot) => {
    window.dispatchEvent(new CustomEvent("murage:open-files", { detail: { botId: bot.id, threadId: bot.threadId } }));
  };

  return (
    <>
      <div className={CARD}>
        <span className={FIELD_LABEL}>This {channelNoun(group)}&apos;s folder</span>
        <p className={FIELD_NOTE}>Work the bots do together lands here.</p>
        <div
          className="mt-2 truncate rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12.5px] text-ink"
          title={folder}
        >
          {folder ? shortPath(folder, capabilities.host.homeDir) : <span className="text-ink-secondary">No shared folder. Each bot uses its own.</span>}
        </div>
      </div>

      <div className={CARD}>
        <span className={FIELD_LABEL}>Each bot&apos;s own files</span>
        <p className={FIELD_NOTE}>What a member made while working on its current task.</p>
        <div className="mt-2 flex flex-col gap-1">
          {members.map((bot) => (
            <div key={bot.id} className="flex items-center gap-2.5 rounded-lg px-1.5 py-1">
              <BotAvatar bot={bot} state="happy" size={26} animated={false} />
              <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{bot.name}</span>
              <button type="button" onClick={() => openWorkspace(bot)} className={BUTTON}>
                Open files
              </button>
              {reveal && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    void reveal(bot.id, bot.threadId).catch(() =>
                      setError(`${bot.name}'s folder could not be opened. It may not exist yet.`),
                    );
                  }}
                  className={BUTTON}
                >
                  Show folder
                </button>
              )}
            </div>
          ))}
        </div>
        {error && (
          <p role="alert" className="mt-2 text-[12.5px] text-danger">
            {error}
          </p>
        )}
      </div>
    </>
  );
}

/** What this channel remembers, in sentences, with the only two answers a
 * person ever wants: change it, or make it stop. */
export function MemorySection({ group }: { group: Group }) {
  const [records, setRecords] = useState<MemoryRecord[] | null>(null);
  const [scopeId, setScopeId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);

  /** The room's memories, read again; null when the read failed (the panel then says so) or the panel closed. */
  const load = useCallback(async (): Promise<MemoryRecord[] | null> => {
    setError(null);
    try {
      const status = (await api("/api/memory/status")) as { scopes?: MemoryAudience[] };
      const scope = (status.scopes ?? []).find((item) => item.kind === "room" && item.ownerKey === group.id);
      if (!alive.current) return null;
      if (!scope) {
        setScopeId(null);
        setRecords([]);
        return [];
      }
      setScopeId(scope.id);
      const listed = (await api("/api/memory/action", {
        method: "POST",
        body: JSON.stringify({ action: "list", scopeId: scope.id, state: "active" }),
      })) as { records?: MemoryRecord[] };
      if (!alive.current) return null;
      setRecords(listed.records ?? []);
      return listed.records ?? [];
    } catch (cause) {
      if (!alive.current) return null;
      setRecords([]);
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }, [group.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (body: Record<string, unknown>, success: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api("/api/memory/action", { method: "POST", body: JSON.stringify(body) });
      if (!alive.current) return;
      setNotice(success);
      setEditing(null);
      await load();
    } catch (cause) {
      if (!alive.current) return;
      // The panel has no Refresh, so a write that met a newer copy (server/memory/settings.ts:502 "Refresh and try again") reads the
      // memories again and says so once that read shows the memory moved on (SE33). A failed read leaves its own line.
      // Only a refusal the server answered (400 settings.ts:502, 409 MEMORY_CHANGED) can mean "changed elsewhere"; a lost reply never does.
      const status = (cause as { status?: number } | null)?.status;
      const refused = typeof body.id === "string" && (status === 400 || status === 409);
      const fresh = refused ? await load() : [];
      if (!alive.current || fresh === null) return;
      const seen = body.version ?? body.revision;
      const moved = refused && !fresh.some(record => record.id === body.id && record.version === seen);
      if (moved) setEditing(null); // the current copy shows, not the old draft
      setError(moved ? t("learningScreen.error.changed") : cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <div className={CARD}>
      <span className={FIELD_LABEL}>What this {channelNoun(group)} remembers</span>
      <p className={FIELD_NOTE}>
        {records === null ? "Reading…" : roomMemorySentence(group.name, records.length)} Only the bots in here can see it.
      </p>
      {records !== null && records.length === 0 && !scopeId && (
        <p className={FIELD_NOTE}>Nothing has been kept from this chat yet. Anything worth keeping will show up here.</p>
      )}
      <div className="mt-2 flex flex-col gap-2">
        {(records ?? []).map((record) => (
          <div key={`${record.id}:${record.version}`} className="rounded-lg border border-hairline/40 bg-inset p-3">
            {editing === record.id ? (
              <>
                <label className="sr-only" htmlFor={`memory-edit-${record.id}`}>
                  Edit what is remembered
                </label>
                <textarea
                  id={`memory-edit-${record.id}`}
                  autoFocus
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  rows={3}
                  className="w-full resize-y rounded-lg border border-hairline/40 bg-card px-3 py-2 text-[13px] text-ink focus:border-accent focus:outline-none"
                />
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    disabled={busy || !draft.trim() || draft === record.text}
                    onClick={() =>
                      void act(
                        { action: "correct", id: record.id, version: record.version, text: draft.trim() },
                        "Changed. That is what it remembers now.",
                      )
                    }
                    className={PRIMARY}
                  >
                    Save
                  </button>
                  <button type="button" disabled={busy} onClick={() => setEditing(null)} className={BUTTON}>
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="whitespace-pre-wrap break-words text-[13px] text-ink">{record.text}</p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setDraft(record.text);
                      setEditing(record.id);
                    }}
                    className={BUTTON}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        { action: "forget", kind: "record", id: record.id, revision: record.version },
                        "Forgotten. It is gone from here.",
                      )
                    }
                    className={BUTTON}
                  >
                    Forget
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
      {notice && (
        <p aria-live="polite" className="mt-2 text-[12.5px] text-ink-secondary">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[12.5px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
