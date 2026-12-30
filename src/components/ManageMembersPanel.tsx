// Both editors share pending membership. Responder changes apply immediately.
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useStore, type Group } from "@/state/store";
import { t } from "@/lib/i18n";
import { MoreHorizontal, UserMinus, UserRoundCheck, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { IconButton } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Menu, MenuRow } from "./ui/Menu";
import { effectiveDefaultResponder } from "@/lib/group-routing";
import { nextMemberIds } from "@/lib/room-members";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

type Edit = { opened: string[]; picked: Set<string>; stale?: boolean };
export type MemberEditor = ReturnType<typeof useMemberDraft>;
export type MemberDraft = NonNullable<MemberEditor["draft"]>;

export function useMemberDraft(group: Group, open: boolean, initial = false) {
  const { state, dispatch } = useStore();
  const fresh = (ids: string[]): Edit => ({ opened: ids, picked: new Set(ids) });
  const [draft, setEdit] = useState<Edit | "saved" | undefined>(() => initial ? fresh(group.memberIds) : undefined);
  const edit = draft === "saved" ? fresh(group.memberIds) : draft;
  useEffect(() => { if (!open) setEdit(undefined); }, [open]);
  const begin = (remove?: string) => {
    const next = fresh(group.memberIds);
    if (remove) next.picked.delete(remove);
    setEdit(next);
  };
  const reset = () => setEdit(undefined);
  if (!edit) return { begin, reset };

  const { opened, picked } = edit;
  // Archived bots must stay removable while they are still members.
  const bots = state.bots.filter(bot => !bot.hidden || group.memberIds.includes(bot.id));
  const memberIds = nextMemberIds(group.memberIds, picked, bots.map(bot => bot.id));
  const changed = memberIds.length !== group.memberIds.length || memberIds.some((id, i) => id !== group.memberIds[i]);
  const members = group.memberIds.flatMap(id => bots.find(bot => bot.id === id) ?? []);
  const responder = effectiveDefaultResponder(group, members);
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setEdit({ ...edit, picked: next });
  };
  const save = (onSaved: () => void, keepEditing = false) => {
    if (!memberIds.length) return;
    if (opened.length !== group.memberIds.length || opened.some((id, i) => group.memberIds[i] !== id)) {
      setEdit({ ...edit, stale: true });
      return;
    }
    const done = () => {
      setEdit(current => current === draft ? keepEditing ? "saved" : undefined : current);
      onSaved();
    };
    if (changed) dispatch({ type: "patchGroup", groupId: group.id, onSuccess: done, patch: { memberIds } });
    else done();
  };

  const rows = <>
    {bots.length === 0 && <p>Create a bot first. Channels are made of bots.</p>}
    {bots.map(bot => {
      const checked = picked.has(bot.id);
      const lead = responder.kind === "member" && responder.botId === bot.id;
      return <div key={bot.id} className="flex items-center gap-1">
        <Checkbox checked={checked} disabled={group.membersSaving} onChange={() => toggle(bot.id)} label={bot.name} meta={lead && !checked ? <span role="status">{t("ux.face-g3.afterSave")}</span> : bot.title}
          lead={<BotAvatar bot={bot} size={36} />} trail={lead && checked && <span className="lk-badge">{t("ux.face-g3.lead")}</span>} />
        {checked && !lead && !group.membersSaving && group.memberIds.includes(bot.id) && <Menu label={bot.name} align="end"
          trigger={props => <IconButton icon={MoreHorizontal} name={bot.name} {...props} />}>
          <MenuRow label={t("projects.settings.makeLead")} icon={UserRoundCheck} onSelect={() => dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: { kind: "member", botId: bot.id } } })} />
          <MenuRow label={t("projects.settings.remove")} icon={UserMinus} onSelect={() => toggle(bot.id)} />
        </Menu>}
      </div>;
    })}
  </>;
  return { begin, reset, draft: {
    rows, memberIds, changed, save, saved: draft === "saved", stale: edit.stale, restore: () => setEdit(edit),
  } };
}

type ManageProps = {
  group: Group;
  draft?: MemberDraft;
  keepEditing?: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
};

export function ManageMembersPanel(props: ManageProps) {
  if (props.draft) return <ManageDialog {...props} draft={props.draft} />;
  return <StandaloneMembers {...props} />;
}

function StandaloneMembers(props: ManageProps) {
  const { draft } = useMemberDraft(props.group, true, true);
  return draft && <ManageDialog {...props} draft={draft} />;
}

function ManageDialog({ group, draft, keepEditing, onClose, triggerRef }: ManageProps & { draft: MemberDraft }) {
  // Cancel undoes only what changed after the modal opened over Details.
  const restore = useRef(draft.restore);
  const cancel = () => { if (keepEditing) restore.current(); onClose(); };
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "manage-members", kind: "dialog", returnFocusTo: triggerRef.current, onEscape: cancel });
  const { rows, memberIds, save, stale } = draft;

  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-0 flex justify-end bg-black/30"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Manage members of ${group.name}`}
        className={`${BOX_FRAME} lk-sheet w-[340px] max-[520px]:w-full`}
      >
        <BoxHead className="lk-sheet-head">
          <div className="lk-sheet-title">{t("ux.face-g3.members", { count: memberIds.length })}</div>
          <IconButton icon={X} name={t("projects.dialog.close")} onClick={cancel} />
        </BoxHead>
        <BoxBody className="lk-sheet-body">
        {rows}
        {!memberIds.length && <div className="mt-2 text-[12px] text-ink-secondary">A channel needs at least one bot.</div>}
        {stale && (
          <div role="alert" className="mt-2 text-[12px] text-danger">
            This channel's members changed while the panel was open. Close it and try again.
          </div>
        )}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <button
            onClick={cancel}
            className="lk-btn" data-kind="quiet"
          >
            Cancel
          </button>
          <button
            onClick={() => save(onClose, keepEditing)}
            disabled={!memberIds.length}
            className="lk-btn" data-kind="primary"
          >
            Save{memberIds.length ? ` · ${memberIds.length} ${memberIds.length === 1 ? "bot" : "bots"}` : ""}
          </button>
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}
