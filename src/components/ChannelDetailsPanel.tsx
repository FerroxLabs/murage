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
import { createPortal } from "react-dom";
import { LayerSurface } from "./LayerSurface";
import { useFocusTrap } from "@/lib/focus-trap";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode, type RefObject } from "react";
import { FileText, FolderOpen, Link, Plus, Puzzle, Upload, X } from "lucide-react";

import { api, roomAnswer, useStore, type Action, type Bot, type Group, type GroupDefaultResponder } from "@/state/store";
import { raiseTransientError } from "@/state/chat-error";
import { t } from "@/lib/face-last2-words";
import { memorySource, useProjectMemories } from "@/lib/project-memory-ui";
import { Disclosure } from "./MemoryLearningControls";
import { DraftConflict } from "./DraftConflict";
import type { MemoryListRow } from "../../shared/memory";
import { useDraftRows } from "@/lib/use-memory-waiting";
import { type MemoryDraft, forgotten, shownDraft, startDraft, useMemoryDrafts } from "@/lib/memory-rows";
import type { WorkspaceListResponse } from "../../shared/workspace-files";
import { BotAvatar } from "./Avatar";
import { useMemberDraft, type MemberDraft, type MemberEditor } from "./ManageMembersPanel";
import { MoreHorizontal } from "lucide-react";
import { Menu, MenuRow } from "./ui/Menu";
import { Rows, Row } from "./ui/Row";
import { RadioRows } from "./ui/RadioRow";
import { IconButton } from "./ui/Button";
import { autoFallbackBot, deciderRoutesRooms, effectiveDefaultResponder } from "@/lib/group-routing";
import { shortPath } from "@/lib/short-path";
import { nativeActionMessage } from "@/lib/native-action-error";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { openTeamSettings } from "@/lib/team-manage";
import { addProjectFolders, changeProjectRoots, copiedSentence, copyIntoProject, droppedItems, dropOnMemory, MEMORY_DROP_FOLDER_LINE } from "@/lib/project-drop";
import { preloadConnectedApps } from "@/lib/connected-apps-preload";
import { SettingsAddressLink } from "./SettingsAddressLink";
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


const FIELD_LABEL = "text-xs font-semibold text-ink-secondary";
const FIELD_NOTE = "mt-1 text-[12.5px] text-ink-secondary";
const CARD = "mb-4 min-w-0";
const BUTTON = "lk-btn";

type DetailsProps = {
  group: Group;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  initialSection?: ChannelDetailsSection; overlay?: boolean;
  editor?: MemberEditor;
};

export function ChannelDetailsPanel(props: DetailsProps) {
  if (props.editor) return <Details {...props} editor={props.editor} />;
  return <StandaloneDetails {...props} />;
}

function StandaloneDetails(props: DetailsProps) {
  const editor = useMemberDraft(props.group, true, props.initialSection === "members");
  return <Details {...props} editor={editor} />;
}

function Details({ group, onClose, triggerRef, initialSection = "about", overlay = true, editor }: DetailsProps & { editor: MemberEditor }) {
  const { state } = useStore();
  const { draft, begin, reset } = editor;
  const [memoryOpen, setMemoryOpen] = useState(initialSection === "memory");
  const dialogRef = useRef<HTMLDivElement>(null);

  const members = useMemo(
    () => group.memberIds.map((id) => state.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b)),
    [group.memberIds, state.bots],
  );

  // Move one portal target so switching between dock and modal keeps unsaved edits mounted.
  const [target] = useState(() => {
    const node = document.createElement("div");
    node.style.display = "contents";
    return node;
  });
  const place = useCallback((node: HTMLDivElement | null) => { node?.append(target); }, [target]);
  const layer = useFocusTrap(dialogRef, overlay, { name: "channel-details", kind: "dialog", returnFocusTo: triggerRef.current, onEscape: onClose });
  useEffect(() => {
    if (initialSection !== "about") dialogRef.current?.querySelector(`[data-section="${initialSection}"]`)?.scrollIntoView?.();
  }, [initialSection]);
  const content = <div ref={dialogRef} tabIndex={-1} role={overlay ? "dialog" : "complementary"} aria-modal={overlay || undefined}
    aria-label={`${group.name} details`} className={cn(BOX_FRAME, "lk-sheet w-[340px]! max-[520px]:w-full!")} data-docked={overlay ? undefined : ""}
    onKeyDown={event => { if (!overlay && !event.defaultPrevented && event.key === "Escape") { onClose(); triggerRef.current?.focus(); } }}>
    <BoxHead className="lk-sheet-head">
      <div className="lk-sheet-title">{t("ux.face-g3.channelDetails")}</div>
      <IconButton name="Close details" icon={X} onClick={() => { onClose(); triggerRef.current?.focus(); }} />
    </BoxHead>
    <BoxBody className="lk-sheet-body px-4!">
          {group.section?.trim() && (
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
      <AboutSection group={group} members={members} checked={draft?.memberIds}>
        <div data-section="members" className={CARD}>
          <div className="flex items-center justify-between">
            <h3 className={FIELD_LABEL}>{t("ux.face-g3.members", { count: members.length })}</h3>
            <button type="button" className={BUTTON} disabled={group.membersSaving} aria-expanded={!!draft} onClick={() => draft ? reset() : begin()}><Plus size={14} />{t("ux.face-g3.addBot")}</button>
          </div>
          {draft ? <MembersSection draft={draft} /> :
            <MemberSummary group={group} members={members} onEdit={begin} />}
        </div>
      </AboutSection>
      <div data-section="files">
        {group.channelProject && <SourcesSection group={group} folder={group.cwd ?? null} />}
        <FilesSection group={group} members={members} />
      </div>
      <div data-section="memory">
        <Disclosure label={t("projects.tabs.memory")} open={memoryOpen} onOpenChange={setMemoryOpen}>
          {memoryOpen && <MemorySection group={group} />}
        </Disclosure>
      </div>
    </BoxBody>
  </div>;
  return <>
    {overlay ? <LayerSurface handle={layer}>
      <div ref={place} className="overlay-inset fixed inset-x-0 top-0 h-[var(--vvh,100dvh)] bg-black/30"
        onMouseDown={event => event.target === event.currentTarget && onClose()} />
    </LayerSurface> : <div ref={place} className="contents" />}
    {createPortal(content, target)}
  </>;
}

/** Instructions, the lead responder and the folder. The three things that
 * decide how this channel behaves, in the order a person asks about them. */
/** The one unanswered instructions save per channel (SE12). Outside the component: switching tabs remounts About while it is unanswered,
 * and whichever About is open hears the answer. The room's pinned line saves through the same function, so About and the pinned line
 * never have two saves of one channel in flight. */
export type InstructionsAnswer = { text: string; kept?: string; keptName?: string; refused?: { cause: unknown } };
type InstructionsSave = { /** Started in Project settings, whose typed text its answer may clear. */ settings?: true; hear?: (answer: InstructionsAnswer) => void; kept?: () => void };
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
 * (About's Save waits, the pinned line is disabled), so a channel never has two in flight. A `bulletin` or `name` left out is not changed;
 * `was` is what the instructions said when the edit began, and the server refuses to write over anything newer. */
export function saveChannelInstructions(dispatch: (action: Action) => void, groupId: string, bulletin: string | undefined, name?: string, was?: string): InstructionsSave | undefined {
  if (instructionSaves.has(groupId)) return;
  const save: InstructionsSave = {}, text = bulletin ?? "";
  instructionSaves.set(groupId, save);
  savesChanged();
  const answered = (answer: InstructionsAnswer) => {
    instructionSaves.delete(groupId);
    savesChanged();
    if (save.hear) save.hear(answer);
    // no About open to show it in: the reason is not lost, it is raised as the banner
    else if (answer.refused) raiseTransientError(dispatch, reasonOf(answer.refused.cause));
  };
  api(`/api/groups/${groupId}`, { method: "PATCH", body: JSON.stringify({ bulletin, name, expectedBulletin: was }) }).then(
    (result: { group?: Group }) => {
      const group = result?.group;
      if ((name !== undefined || was !== undefined) && (typeof group?.name !== "string" || typeof group.bulletin !== "string")) {
        answered({ text, refused: { cause: new Error(t("projects.settings.saveFailed")) } });
        return;
      }
      if (group) dispatch(roomAnswer(group));
      save.kept?.();
      answered({ text, kept: typeof group?.bulletin === "string" ? group.bulletin : undefined, keptName: name === undefined ? undefined : group?.name });
    },
    (cause: unknown) => answered({ text, refused: { cause } }),
  );
  return save;
}

function AboutSection({ group, members, checked = group.memberIds, children }: { group: Group; members: Bot[]; checked?: string[]; children: ReactNode }) {
  const [editing, setEditing] = useState(false);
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
      const { group: saved } = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ cwd }) });
      dispatch(roomAnswer(saved));
      if (cwd && group.channelProject) await changeProjectRoots(group.id, null, [cwd]);
    } catch (cause) {
      setFolderError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFolderSaving(false);
    }
  };

  return (
    <>
      <div className={CARD}>
        <div className="flex items-center justify-between">
        <label htmlFor="channel-details-instructions" className={FIELD_LABEL}>
          Instructions
        </label>
        <button type="button" className="lk-btn underline" data-kind="quiet" onClick={() => setEditing(!editing)}>{t("projects.page.edit")}</button>
        </div>
        {!editing && <p className="rounded-xl bg-(--tile) p-3 text-[13px] whitespace-pre-wrap break-words text-ink-secondary">{instructions || t("projects.page.noInstructions")}</p>}
        <div hidden={!editing}>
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
          className="lk-field mt-2 w-full"
        />
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={saveInstructions} disabled={saving} className={BUTTON}>
            Save instructions
          </button>
          <span aria-live="polite" className="text-[12.5px] text-ink-secondary">
            {saved ? "Saved." : ""}
          </span>
        </div>
        </div>
        {saveError && <p role="alert" className="mt-2 text-[12.5px] text-danger">{saveError}</p>}
      </div>

      {children}
      <div className={CARD}>
        <h3 className={FIELD_LABEL}>{t("ux.face-g3.who")} {group.membersSaving && <span role="status" className={FIELD_NOTE}>{t("ux.face-g3.saving")}</span>}</h3>
        <RadioRows label={t("ux.face-g3.who")} value={responderValue} onPick={changeResponder} options={[
          { off: group.membersSaving, value: "everyone", title: t("ux.face-g3.everyone") },
          { off: group.membersSaving, value: "mentions", title: t("ux.face-g3.mentions") },
          ...(showAuto ? [{ off: group.membersSaving, value: "auto", title: t("ux.face-g3.auto") }] : []),
          ...members.map(member => ({ off: group.membersSaving || !checked.includes(member.id), value: `member:${member.id}`, title: t("ux.face-g3.leadName", { name: member.name }) })),
        ]} />
        <p className={FIELD_NOTE}>Naming a bot with @ always takes priority.</p>
        {responder.kind === "auto" && (
          <p className={FIELD_NOTE}>
            {`It picks the best bot for each message. If it can't decide, ${autoFallbackName ?? "the first bot"} answers.`}
          </p>
        )}
      </div>

      <div className={CARD}>
        <span className={FIELD_LABEL}>{t("ux.face-g3.folder")}</span> {folder && <span className="lk-badge">{t("projects.page.savesHere")}</span>}
        <p className={FIELD_NOTE}>Where every bot in here runs its file and shell tools.</p>
        <div
          className="lk-row mt-2 flex-col items-start! gap-0! truncate text-[12.5px] text-ink-secondary"
          title={folder}
        >
          {folder && <b className="truncate text-ink">{folderName(folder)}</b>}{folder ? shortPath(folder, capabilities.host.homeDir) : <span className="text-ink-secondary">Each bot&apos;s own folder</span>}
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
                <FolderOpen size={14} /> {folder ? t("ux.face-g3.change") : "Choose a folder"}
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

function MemberSummary({ group, members, onEdit }: { group: Group; members: Bot[]; onEdit: (id: string) => void }) {
  const { dispatch } = useStore();
  const responder = effectiveDefaultResponder(group, members);
  return <Rows>{members.map(bot => <Row key={bot.id} lead={<BotAvatar bot={bot} size={36} />} title={bot.name} meta={bot.title}
    actions={responder.kind === "member" && responder.botId === bot.id ? <span className="lk-badge">{t("ux.face-g3.lead")}</span> :
      <Menu label={bot.name} align="end" trigger={props => <IconButton icon={MoreHorizontal} name={bot.name} {...props} disabled={group.membersSaving} />}>
        <MenuRow label={t("projects.settings.makeLead")} onSelect={() => dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: { kind: "member", botId: bot.id } } })} />
        <MenuRow label={t("projects.settings.remove")} onSelect={() => onEdit(bot.id)} />
      </Menu>} />)}</Rows>;
}

function MembersSection({ draft }: { draft: MemberDraft }) {
  const { rows, memberIds, changed, save, stale } = draft;
  return (
    <div className={CARD}>
      <span className={FIELD_LABEL}>Members</span>
      <p className={FIELD_NOTE}>Tick a bot to add it, untick to take it out. What it already said stays in the chat.</p>
      <div className="mt-2">
        {rows}
        {stale && <p role="alert">{t("ux.face-g3.stale")}</p>}
      </div>
      {!memberIds.length && <p className="mt-2 text-[12.5px] text-ink-secondary">A channel needs at least one bot.</p>}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={!memberIds.length || !changed}
          onClick={() => save(() => {}, true)}
          className={BUTTON}
        >
          Save members
        </button>
        {draft.saved && <span role="status">{t("ux.face-g3.saved")}</span>}
      </div>
    </div>
  );
}

/** Two kinds of files belong to a channel: the one folder its own turns run
 * in, and the workspace each member keeps for the task it is on. Both are
 * listed here rather than only the first, because "where did that file go"
 * has both answers. */
export function FilesSection({ group, members, folder: shared, sourceRevision }: { group: Group; members: Bot[]; folder?: string | null; sourceRevision?: number }) {
  const { capabilities } = useDesktopCapabilities();
  const [error, setError] = useState<string | null>(null);
  // A project page passes the folder its bots save to (ProjectPage projectFolder); a plain channel has only its own.
  const folder = shared !== undefined ? shared ?? undefined : group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd ?? undefined;
  const reveal = window.muragebox?.revealWorkspace;
  const [dropping, setDropping] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [dropError, setDropError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const upload = useRef<HTMLInputElement>(null);
  // D8: files AND folders dropped here are copied into the project folder, folders with their subfolders. A project with
  // no folder still takes the drop: the server refuses it with its own line and nothing is attached to the chat instead.
  const into = shared !== undefined ? shared ?? undefined : group.cwd;
  const copy = async (files: Parameters<typeof copyIntoProject>[1]) => {
    setDropError(null); setNotice(null);
    try {
      const { copied, error: refused } = await copyIntoProject(group.id, files);
      if (copied.length) {
        setRevision(value => value + 1);
        if (into) setNotice(copiedSentence(copied.length, folderName(into)));
      }
      if (refused) setDropError(refused);
    } catch (cause) { setDropError(reasonOf(cause)); }
  };
  const dropProps = group.channelProject ? {
    onDrop: (event: DragEvent) => {
      event.preventDefault();
      setDropping(false);
      setDropError(null);
      setNotice(null);
      void droppedItems(event.dataTransfer).then(({ files }) => copy(files)).catch((cause) => setDropError(reasonOf(cause)));
    },
  } : null;

  const openWorkspace = (bot: Bot) => {
    window.dispatchEvent(new CustomEvent("murage:open-files", { detail: { botId: bot.id, threadId: bot.threadId } }));
  };

  return (
    <>
      <div
        className={cn(CARD, dropping && "outline-2 outline-dashed outline-accent")}
        // Marked as a drop zone only when it takes the drop; otherwise the chat's own drop handler attaches the file.
        data-drop="files" data-file-drop-zone={dropProps ? "" : undefined}
        onDragOver={dropProps ? (event) => { event.preventDefault(); setDropping(true); } : undefined}
        onDragLeave={dropProps ? () => setDropping(false) : undefined}
        onDrop={dropProps?.onDrop}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={FIELD_LABEL}>This {channelNoun(group)}&apos;s folder</span>
          {shared !== undefined && folder && <>
            <button type="button" className={BUTTON} onClick={() => upload.current?.click()}><Upload size={15} />{t("ux.face-last2.copy")}</button>
            <input ref={upload} type="file" multiple hidden onChange={(event) => {
              const picked = [...(event.target.files ?? [])].map((file) => ({ path: file.name, file }));
              event.target.value = "";
              void copy(picked);
            }} />
          </>}
        </div>
        <p className={FIELD_NOTE}>Work the bots do together lands here.</p>
        <div
          className="lk-row mt-2 flex-col items-start! gap-0! truncate text-[12.5px] text-ink-secondary"
          title={folder}
        >
          {folder && <b className="truncate text-ink">{folderName(folder)}</b>}{folder ? shortPath(folder, capabilities.host.homeDir) : <span className="text-ink-secondary">No shared folder. Each bot uses its own.</span>}
        </div>
        {shared !== undefined && folder && <ProjectFolderFiles key={`${group.id}:${folder}`} groupId={group.id} revision={revision + (sourceRevision ?? 0)} />}
        {dropProps && <p className={FIELD_NOTE}>{t("ux.face-g3.copyFiles")}</p>}
      {dropProps && <p className={cn(FIELD_NOTE, "mt-2 rounded-lg border border-dashed border-hairline/60 px-3 py-2 text-center")}>Drop files or folders here to add them to the project folder</p>}
        {dropError && <p role="alert" className="mt-2 text-[12.5px] text-danger">{dropError}</p>}
        {notice && <p role="status" className="mt-2 text-[12.5px] text-ink-secondary">{notice}</p>}
      </div>

      {shared === undefined && <div className={CARD}>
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
      </div>}
    </>
  );
}

function ProjectFolderFiles({ groupId, revision }: { groupId: string; revision: number }) {
  const [preview, setPreview] = useState<{ file: string } | null>(null);
  const [result, setResult] = useState<{ content: string } | { error: string } | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const native = window.muragebox?.workspaceFileAction;
  const openFile = native && ((file: string) => {
    setOpenError(null);
    void native({ projectId: groupId }, file, "open").catch(cause => setOpenError(nativeActionMessage(cause, t("filesWorkspace.nativeError"))));
  });
  const path = `/api/groups/${encodeURIComponent(groupId)}/project/files`;
  useEffect(() => {
    if (!preview) return;
    const request = new AbortController();
    void api(`${path}?view=preview&path=${encodeURIComponent(preview.file)}`, { signal: request.signal })
      .then(({ content }: { content: string }) => { if (!request.signal.aborted) setResult({ content }); })
      .catch(cause => { if (!request.signal.aborted) setResult({ error: reasonOf(cause) }); });
    return () => request.abort();
  }, [path, preview]);
  return <>
    <ProjectFolderBranch path={path} directory="" revision={revision} onOpen={openFile}
      onPreview={(file) => { setOpenError(null); setResult(null); setPreview({ file }); }} />
    {preview && result && ("error" in result ? <p role="alert">{result.error}</p> :
      <pre aria-label={preview.file} className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-raised p-2 text-[12px]">{result.content}</pre>)}
    {preview && openFile && <button type="button" className={BUTTON}
      aria-label={t("filesWorkspace.openInAppNamed", { name: preview.file })}
      onClick={() => openFile(preview.file)}>{t("filesWorkspace.openInApp")}</button>}
    {openError && <p role="alert">{openError}</p>}
  </>;
}

function ProjectFolderBranch({ path, directory, revision, onPreview, onOpen }: {
  path: string; directory: string; revision: number; onPreview: (path: string) => void; onOpen?: (path: string) => void;
}) {
  type Listing = Pick<WorkspaceListResponse, "entries" | "cursor" | "incomplete">;
  const [listing, setListing] = useState<(Listing & { revision: number }) | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [continuation, setContinuation] = useState<{ revision: number; cursor: string }>();
  const cursor = continuation?.revision === revision ? continuation.cursor : undefined;
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ view: "tree", directory });
    if (cursor) query.set("cursor", cursor);
    void api(`${path}?${query}`, { signal: request.signal }).then((page: Listing) => {
      if (request.signal.aborted) return;
      if (!Array.isArray(page?.entries)) throw new Error(t("filesWorkspace.loadError"));
      setError(null);
      setListing(held => ({ ...page, revision, entries: held?.revision === revision && cursor ? [...held.entries, ...page.entries] : page.entries }));
    }).catch(cause => { if (!request.signal.aborted) setError(reasonOf(cause)); });
    return () => request.abort();
  }, [path, directory, cursor, revision]);
  return <>
    {error && <p role="alert">{error}</p>}
    {listing && !listing.entries.length && !listing.incomplete && <p className={FIELD_NOTE}>{t("filesWorkspace.folderEmpty")}</p>}
    {listing && <ul className="mt-2 space-y-0.5">
      {listing.entries.map(entry => {
        const open = expanded.includes(entry.relativePath);
        const folder = entry.kind === "directory" && entry.state === "local";
        return <li key={entry.relativePath}>
          {folder ? <>
            <button type="button" className="max-w-full break-words py-1 text-left hover:underline" aria-expanded={open}
              onClick={() => setExpanded(held => open ? held.filter(path => path !== entry.relativePath) : [...held, entry.relativePath])}>
              <span aria-hidden="true">{open ? "▾ " : "▸ "}</span>{entry.name}
            </button>
            {open && <div className="pl-4"><ProjectFolderBranch path={path} directory={entry.relativePath} revision={revision} onPreview={onPreview} onOpen={onOpen} /></div>}
          </> : <button type="button" className="max-w-full break-words py-1 text-left hover:underline disabled:no-underline"
            disabled={entry.state !== "local" || entry.kind !== "file"} onClick={() => onPreview(entry.relativePath)}
            onDoubleClick={onOpen && (() => onOpen(entry.relativePath))}>{entry.name}</button>}
        </li>;
      })}
    </ul>}
    {listing?.revision === revision && listing.cursor && listing.cursor !== cursor && <button type="button" className={BUTTON} onClick={() => {
      if (listing.cursor) setContinuation({ revision, cursor: listing.cursor });
    }}>{t("filesWorkspace.showMore")}</button>}
    {listing?.incomplete && !listing.cursor && <p>{t("filesWorkspace.folderTruncated")}</p>}
  </>;
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

type ProjectSourceRow = { id: string; kind?: "folder" | "link" | "app" | "file"; name: string; path?: string; url?: string; toolkit?: string; openable?: boolean | null; savesHere?: boolean };
// Links, connected apps and copied-in files, sent back to PUT /project/sources in the shape it stores.
type ProjectReference = { kind: "link"; url: string; label?: string } | { kind: "app"; toolkit: string; label: string } | { kind: "file"; path: string };
const asReference = (row: ProjectSourceRow): ProjectReference | null => row.kind === "link" ? { kind: "link", url: row.url!, ...(row.name !== row.url ? { label: row.name } : {}) }
  : row.kind === "app" ? { kind: "app", toolkit: row.toolkit!, label: row.name } : row.kind === "file" ? { kind: "file", path: row.path! } : null;
const SOURCE_ICON = { folder: <FolderOpen size={16} />, link: <Link size={16} />, app: <Puzzle size={16} />, file: <FileText size={16} /> };

/** Sources (D7): the project folder first ("Saves here"), then the folders bots may also use. ＋ Add opens the
 * native folder picker or the file chooser; a drop adds a dropped folder where it is and copies files in. */
export function SourcesSection({ group, folder, onFilesCopied }: { group: Group; folder: string | null; onFilesCopied?: () => void }) {
  const [sources, setSources] = useState<ProjectSourceRow[] | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [apps, setApps] = useState<Array<{ toolkit: string; label: string }> | null>(null);
  const [dropping, setDropping] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const pickFolder = window.muragebox?.pickFolder;
  const base = `/api/groups/${encodeURIComponent(group.id)}`;
  const load = useCallback(async () => {
    try { setSources(((await api(`${base}/project/sources`)) as { sources: ProjectSourceRow[] }).sources); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [base]);
  useEffect(() => { void load(); }, [load]);
  const savesHere = sources?.find((source) => source.savesHere)?.name ?? (folder ? folderName(folder) : "");
  // Until the server's list arrives, the folder the project saves to is shown on its own.
  const rows = sources ?? (folder ? [{ id: "saves-here", kind: "folder" as const, name: folderName(folder), path: folder, savesHere: true }] : []);

  const run = async (work: () => Promise<string | null>) => {
    setApps(null); setError(null); setNotice(null);
    try { setNotice(await work()); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    await load();
  };
  const changeRoots = (change: Parameters<typeof changeProjectRoots>[1]) => changeProjectRoots(group.id, change);
  const addFolders = (paths: string[]) => addProjectFolders(group.id, paths);
  // Links, app references and copied-in files: the whole list is sent back, read fresh, with the list it replaces.
  const changeReferences = async (change: (references: ProjectReference[]) => ProjectReference[]) => {
    const rows = ((await api(`${base}/project/sources`)) as { sources: ProjectSourceRow[] }).sources;
    const previous = rows.map(asReference).filter((entry): entry is ProjectReference => entry !== null);
    // `previous` is the list this edit was made from: if another window changed it meanwhile the route refuses (409).
    await api(`${base}/project/sources`, { method: "PUT", body: JSON.stringify({ previous, sources: change(previous) }) });
  };
  const removeSource = async (source: ProjectSourceRow) => {
    const gone = asReference(source);
    if (gone) await changeReferences((references) => references.filter((entry) => JSON.stringify(entry) !== JSON.stringify(gone)));
    else await changeRoots((roots) => roots.filter((root) => root.path !== source.path));
    return null;
  };
  // From a connected app: the owner's connected apps, read from the existing inventory. The entry is a label only;
  // bots use the app through their own access to it, and writing back follows that app's own rules (design r4 6.4).
  const showApps = async () => {
    const { services, apps: cards, authoritative, confirmed } = await preloadConnectedApps();
    // A remembered or not-yet-known list is not offered as "Connected": the owner is asked to try again.
    if (!authoritative || confirmed === false) throw new Error("Couldn't check your connected apps just now. Try again.");
    setApps(Object.entries(services).filter(([toolkit, status]) => status.connected && /^[a-z0-9_-]{1,64}$/.test(toolkit))
      .map(([toolkit]) => ({ toolkit, label: cards?.[toolkit]?.label || toolkit })));
  };
  const addApp = async (app: { toolkit: string; label: string }) => {
    await changeReferences((references) => [...references.filter((entry) => !(entry.kind === "app" && entry.toolkit === app.toolkit)), { kind: "app", ...app }]);
    setApps(null);
    return "Added as a reference the bots can read. Writing back follows that app's own rules.";
  };
  const addLink = async (url: string) => { await changeReferences((references) => [...references, { kind: "link", url: url.trim() }]); setLink(null); return "Added. Bots read the page when they need it."; };
  const copy = async (files: Parameters<typeof copyIntoProject>[1]) => {
    // The computer lists them here itself, by what it placed and where (design r4 6.4).
    const { copied, error: refused } = await copyIntoProject(group.id, files, { sources: true });
    if (copied.length) onFilesCopied?.();
    if (refused) throw new Error(copied.length ? `${copiedSentence(copied.length, savesHere)}. ${refused}` : refused);
    return copied.length ? copiedSentence(copied.length, savesHere) : null;
  };

  return (
    <div
      className={cn(CARD, dropping && "outline-2 outline-dashed outline-accent")}
      role="region"
      aria-label="Sources"
      data-drop="sources" data-file-drop-zone=""
      onDragOver={(event) => { event.preventDefault(); setDropping(true); }}
      onDragLeave={() => setDropping(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDropping(false);
        const taken = droppedItems(event.dataTransfer);
        void run(async () => {
          const { files, folders } = await taken;
          // A folder with a path here is added where it is; everything else is copied in.
          const loose = files.filter((file) => !folders.some((folder) => file.path.startsWith(`${folder.name}/`)));
          const added = folders.length ? await addFolders(folders.map((folder) => folder.path)) : null;
          // Files dropped here are copied in and listed as `file` sources, "copied in as a reference" (design r4 6.4).
          const copied = loose.length ? await copy(loose) : null;
          return added && copied ? "Added as sources. Folders are worked on in place; files are copied in." : added ?? copied;
        });
      }}
    >
      <div className="flex items-center justify-between">
        <span className={FIELD_LABEL}>Sources</span>
        <div className="relative">
          <Menu align="end" label={t("projects.page.sources")} trigger={props => <button type="button" className={BUTTON} {...props}><Plus size={15} />{t("projects.settings.add")}</button>}>
            {pickFolder && <MenuRow icon={FolderOpen} label={t("ux.face-last2.original")} detail={t("ux.face-g3.inPlace")}
              onSelect={() => void run(async () => { const path = await pickFolder(); return path ? addFolders([path]) : null; })} />}
            <MenuRow icon={Puzzle} label="From a connected app" detail="Google Drive, Dropbox, Notion…" keepOpen
              onSelect={() => { if (apps) setApps(null); else void showApps().catch(cause => setError(cause instanceof Error ? cause.message : String(cause))); }} />
            {apps !== null && <div role="group" aria-label="From a connected app">
              {apps.map(app => <MenuRow key={app.toolkit} icon={Puzzle} label={app.label} detail="Connected" onSelect={() => void run(() => addApp(app))} />)}
              {!apps.length && <p className="p-2 text-xs text-ink-secondary">No connected apps yet. Connect one in Settings, then add it here.</p>}
            </div>}
            <MenuRow icon={Upload} label={t("ux.face-last2.copy")} off={!folder} onSelect={() => chooser.current?.click()} />
            <MenuRow icon={Link} label="A link" detail="Bots read the page when they need it" onSelect={() => setLink(link === null ? "" : null)} />
          </Menu>
          <input ref={chooser} type="file" multiple hidden aria-label={t("ux.face-last2.copy")} onChange={(event) => {
            const picked = [...(event.target.files ?? [])].map((file) => ({ path: file.name, file }));
            event.target.value = "";
            void run(() => copy(picked));
          }} />
        </div>
      </div>
      {link !== null && <form className="mt-2 flex gap-1" onSubmit={event => { event.preventDefault(); void run(() => addLink(link)); }}>
        <input autoFocus type="url" required aria-label="Link address" placeholder="https://" className="lk-field min-w-0 flex-1" value={link} onChange={event => setLink(event.target.value)} />
        <button type="submit" className={BUTTON}>Add link</button>
      </form>}
      <div className="mt-2 flex flex-col gap-1">
        {rows.map((source) => (
          <div key={source.id} className="lk-row" data-source={source.id}>
            <span aria-hidden="true">{SOURCE_ICON[source.kind ?? "folder"]}</span>
            <span className="min-w-0 flex-1">
              {source.name}
              {source.savesHere && <>{" "}<span className="lk-badge">Saves here</span></>}
              <small className="block truncate text-ink-secondary" title={source.url ?? source.path}>
                {source.kind === "link" ? source.url : source.kind === "app" ? `${source.toolkit} · Read-only reference` : source.kind === "file" ? "Copied in as a reference" : source.path}
              </small>
              {source.kind === "app" && source.openable === false && (
                <small className="block text-ink-secondary">No bot on this project can open this yet · <SettingsAddressLink address={{ scope: "app", section: "connections", name: null }}>Connect</SettingsAddressLink></small>
              )}
            </span>
            {!source.savesHere && <button type="button" className="lk-tool" title="Remove source" aria-label="Remove source" onClick={() => void run(() => removeSource(source))}><X size={15} /></button>}
          </div>
        ))}
      </div>
      <p className={FIELD_NOTE}>{t("ux.face-g3.inPlace")}</p>
      <p className={cn(FIELD_NOTE, "mt-2 rounded-lg border border-dashed border-hairline/60 px-3 py-2 text-center")}>Drop files or folders here to add them as sources</p>
      {error && <p role="alert" className="mt-2 text-[12.5px] text-danger">{error}</p>}
      {notice && <p role="status" className="mt-2 text-[12.5px] text-ink-secondary">{notice}</p>}
    </div>
  );
}

/** What this channel remembers, in sentences, with the only two answers a
 * person ever wants: change it, or make it stop. */
export function MemorySection({ group }: { group: Group }) {
  const memory = useProjectMemories(group.id);
  const { records, preparing, scopeId, error } = memory;
  return (
    <MemoryDropZone group={group} className={CARD} after={memory.reload}>
      <span className={FIELD_LABEL}>What this {channelNoun(group)} remembers</span>
      <p className={FIELD_NOTE}>
        {records === null ? error ? null : "Reading…" : preparing ?? roomMemorySentence(group.name, records.length)}
      </p>
      {records !== null && records.length === 0 && !scopeId && (
        <p className={FIELD_NOTE}>Nothing has been kept from this chat yet. Anything worth keeping will show up here.</p>
      )}
      <RoomMemoryRows memory={memory} />
      {error && (
        <p role="alert" className="mt-2 text-[12.5px] text-danger">
          {error}
        </p>
      )}
    </MemoryDropZone>
  );
}

export function RoomMemoryRows({ memory, project = false }: { memory: ReturnType<typeof useProjectMemories>; project?: boolean }) {
  const [drafts, write, copies] = useMemoryDrafts<MemoryDraft & { row?: MemoryListRow }>(`room:${memory.groupId}`);
  const scopeHint = useId();
  const [confirm, setConfirm] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const { busy } = memory;
  const records = useDraftRows(project ? null : memory.records, drafts, write) ?? memory.records;
  return <>
    {notice && !memory.error && <p role="status" className={FIELD_NOTE}>{notice}</p>}
    {!!records?.length && <ul aria-label={t("projects.page.memory")} className="mt-2 flex flex-col gap-2">{records.map(record => {
      const { id, version, text } = record, open = drafts.get(id), key = id + ":" + version;
      const draft = open && shownDraft(open, record);
      const type = (text: string) => draft && write(id, { ...draft, text });
      const save = async () => {
        setNotice(undefined);
        if (!draft) return;
        const result = await memory.edit(id, draft.version, draft.text.trim());
        if (result === "conflict") write(id, { ...draft, conflict: true });
        else if (result) {
          write(id);
          setNotice(project ? t("projects.settings.memoryUpdated") : "Changed. That is what it remembers now.");
        }
      };
      const forget = async () => {
        setNotice(undefined);
        if (confirm !== key) { setConfirm(key); return; }
        setConfirm(undefined);
        if (await memory.forget(record)) setNotice(t("memoryReview.forgotten"));
      };
      return <li key={key} className="rounded-lg border border-hairline/40 bg-inset p-3 text-[13px] text-ink">
        {draft?.conflict ? null : draft ? <>
          {(draft.original !== text || draft.version !== version) && <p className="whitespace-pre-wrap break-words">{text}</p>}
          <textarea id={`memory-edit-${id}`} aria-label={project ? t("projects.settings.edit") : "Edit what is remembered"}
            autoFocus={!project} readOnly={busy} rows={project ? 2 : 3} className="w-full resize-y rounded-lg border border-hairline/40 bg-card px-3 py-2 text-[13px] text-ink focus:border-accent focus:outline-none" value={draft.text}
            onChange={event => type(event.target.value)} />
          <div className="mt-2 flex gap-2">
            <button type="button" className={BUTTON} disabled={busy || !draft.text.trim() || draft.text === text} onClick={save}>{t("projects.settings.save")}</button>
            <button type="button" className={BUTTON} disabled={busy} onClick={() => write(id)}>{t("projects.settings.cancel")}</button>
          </div>
        </> : <>
          <p className="whitespace-pre-wrap break-words">{text}</p>
          {project && <small className="block text-ink-secondary">{[memorySource(record, t("projects.settings.you")), record.createdAt ? new Date(record.createdAt).toLocaleDateString() : null].filter(Boolean).join(" · ")}</small>}
          <div className="mt-2 flex gap-2">
            <button type="button" className={BUTTON} disabled={busy} onClick={() => { setConfirm(undefined); write(id, { ...startDraft(record), row: record }); }}>{t("projects.settings.edit")}</button>
            <button type="button" className={BUTTON} disabled={busy} aria-describedby={confirm === key ? scopeHint : undefined} onClick={forget} onBlur={() => setConfirm(undefined)}>{t(confirm === key ? "memoryPanel.forget.title" : "projects.settings.forget")}</button>
          </div>
          {confirm === key && <p id={scopeHint} role="status" className={FIELD_NOTE}>{t("ux.face-last2.copies")}</p>}
        </>}
        <DraftConflict alert={project ? undefined : t("learningScreen.error.changed")} label={project ? t("projects.settings.edit") : "Edit what is remembered"} copies={copies(id)} text={draft?.text} current={text} onReload={draft?.conflict ? () => write(id, { ...startDraft(record), row: record }) : undefined} />
      </li>;
    })}</ul>}
  </>;
}

/** D8 Memory drop (design r4 6.5), the one drop target for a project's memory: the channel panel's Memory and the project
 * page's Context both wrap their memory in it. Each dropped file is read by its own intake turn on the server; a folder
 * is refused here, unsent. A plain channel gets the children only. */
export function MemoryDropZone({ group, className, after, children }: { group: Group; className?: string; after: () => Promise<unknown> | void; children: ReactNode }) {
  const [dropping, setDropping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // one line per dropped file, each with its own Undo (design r4 6.5: Undo removes every item of that drop)
  const [dropped, setDropped] = useState<Array<{ line: string; undo?: Record<string, unknown> }>>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const chooser = useRef<HTMLInputElement>(null);
  if (!group.channelProject) return <div className={className}>{children}</div>;
  const take = (taken: { folder: boolean; file: File | null }[]) => {
    if (!taken.length) return;
    setError(null);
    setNotice(null);
    setDropped([]);
    if (taken.some((item) => item.folder)) { setError(MEMORY_DROP_FOLDER_LINE); return; }
    void (async () => {
      setBusy(true);
      try {
        for (const { file } of taken) {
          if (!file) continue;
          setNotice(`Reading ${file.name}…`);
          const answer = await dropOnMemory(group.id, file);
          if (!alive.current) return;
          setNotice(null);
          setDropped((lines) => [...lines, { line: answer.line, undo: answer.undo }]);
          await after();
        }
      } catch (cause) {
        if (!alive.current) return;
        setNotice(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (alive.current) setBusy(false);
      }
    })();
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDropping(false);
    // read before any await: the browser empties the drop once the handler yields
    const taken = [...(event.dataTransfer?.items ?? [])].filter((item) => item.kind === "file").map((item) => ({ folder: !!item.webkitGetAsEntry?.()?.isDirectory, file: item.getAsFile() }));
    take(taken);
  };
  const undoDrop = async (undo: Record<string, unknown>) => {
    setDropped((lines) => lines.filter((line) => line.undo !== undo));
    setBusy(true);
    setError(null);
    try { await api("/api/memory/action", { method: "POST", body: JSON.stringify(undo) }); forgotten([]); await after(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (alive.current) setBusy(false); }
  };
  return (
    <div className={cn(className, dropping && "outline-2 outline-dashed outline-accent")} data-drop="memory" data-file-drop-zone=""
      onDragOver={(event) => { event.preventDefault(); setDropping(true); }} onDragLeave={() => setDropping(false)} onDrop={onDrop}>
      {children}
      <p className={cn(FIELD_NOTE, "mt-2 rounded-lg border border-dashed border-hairline/60 flex flex-col items-center px-3 py-2 text-center")}>Drop a file here to remember what&apos;s in it
        <button type="button" className="lk-btn mt-2 max-[520px]:min-h-11" disabled={busy} onClick={() => chooser.current?.click()}>{t("ux.face-last2.choose")}</button>
        <input ref={chooser} hidden type="file" multiple onChange={event => {
          const files = Array.from(event.currentTarget.files ?? [], file => ({ file, folder: false }));
          event.currentTarget.value = "";
          take(files);
        }} />
      </p>
      {dropped.map(({ line, undo }, index) => (
        <p key={index} role="status" className="mt-2 text-[12.5px] text-ink-secondary">
          {line}
          {undo && <> · <button type="button" disabled={busy} className="lk-btn" data-kind="quiet" onClick={() => void undoDrop(undo)}>Undo</button></>}
        </p>
      ))}
      {notice && <p aria-live="polite" className="mt-2 text-[12.5px] text-ink-secondary">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-[12.5px] text-danger">{error}</p>}
    </div>
  );
}
