// "New Team" from the sidebar's + menu: a name, the bots, an optional lead and
// optional instructions, in one dialog. The rules and the create sequence live
// in lib/new-team.ts; this draws them and owns the draft.
import "@/lib/face-g1a-words";
import { imeComposing } from "@/lib/composer-enter";
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { useMemo, useRef, useState } from "react";

import { botRole, botRolePatch, type RoleBot } from "@/lib/bot-role";
import { cn } from "@/lib/cn";
import {
  LEADERSHIP_BLOCKED_HINT,
  TEAM_NAME_MAX,
  createTeam,
  defaultTeamLead,
  existingTeamNames,
  leadershipPromotionBlocked,
  newTeamProblem,
  teamCandidates,
} from "@/lib/new-team";
import { saveSectionContext } from "@/lib/section-context-client";
import { api, useStore, type Bot } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { Search, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";
import { Checkbox, Checkboxes } from "./ui/Checkbox";
import { Button, IconButton } from "./ui/Button";
import { Field, Select, TextArea } from "./ui/Field";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

export interface NewTeamDraftState {
  name: string;
  picked: Set<string>;
  /** undefined until the person chooses; the default lead applies until then */
  lead: string | undefined;
  instructions: string;
}

/** A bot's second line: which team it is in now, and that ticking moves it. */
export function newTeamBotDetail(bot: RoleBot, picked: boolean): string | undefined {
  const current = bot.section?.trim();
  if (!current) return undefined;
  const where = botRole(bot) === "leader" ? `Leads ${current}` : `Now in ${current}`;
  return picked ? `${where}. Moves to this team.` : where;
}

export interface NewTeamDialogBodyProps {
  dialogRef?: React.RefObject<HTMLDivElement | null>;
  bots: Bot[];
  existing: string[];
  canLead: (bot: Bot) => boolean;
  draft: NewTeamDraftState;
  busy: boolean;
  error: string | null;
  onName: (name: string) => void;
  onToggle: (id: string) => void;
  onLead: (id: string) => void;
  onInstructions: (text: string) => void;
  onCreate: () => void;
  onClose: () => void;
}

/** Rendering only, so the markup can be asserted without a store or a DOM. */
export function NewTeamDialogBody({ dialogRef,
  bots, existing, canLead, draft, busy, error, onName, onToggle, onLead, onInstructions, onCreate, onClose,
}: NewTeamDialogBodyProps) {
  const [search, setSearch] = useState("");
  const filter = bots.length > 8 ? search.trim().toLowerCase() : "";
  const visible = filter ? bots.filter(bot => bot.name.toLowerCase().includes(filter)) : bots;
  const chosen = bots.filter((bot) => draft.picked.has(bot.id));
  const problem = newTeamProblem({ name: draft.name, botIds: [...draft.picked] }, bots, existing);
  const lead = draft.lead ?? defaultTeamLead([...draft.picked], bots);
  const cannotLead = chosen.filter((bot) => botRole(bot) !== "leader" && !canLead(bot));
  const leadBlocked = Boolean(lead) && cannotLead.some((bot) => bot.id === lead);
  const disabled = busy || problem !== null || leadBlocked;
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-team-title"
      aria-describedby="new-team-help"
      className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-24px)] lk-dialog w-[640px] max-w-[calc(100vw-24px)]")}
    >
      <BoxHead className="lk-dialog-head">
        <h2 id="new-team-title" className="lk-dialog-title">{t("ux.face-g1a.team")}</h2>
        <IconButton icon={X} name={t("ux.l6a.hire.close")} disabled={busy} onClick={onClose} />
      </BoxHead>
      <BoxBody className="lk-dialog-body">
        <p id="new-team-help" className="lk-meta">{t("ux.face-g1a.teamIntro")}</p>
        <Field
          label={t("ux.face-g1a.teamName")}
          disabled={busy}
          maxLength={TEAM_NAME_MAX}
          value={draft.name}
          onChange={(e) => onName(e.target.value)}
          onKeyDown={(e) => {
            if (imeComposing(e.nativeEvent)) return;
            if (e.key === "Enter" && !disabled) onCreate();
          }}
          placeholder={t("ux.face-g1a.teamExample")}
        />
        <h3 className="lk-meta pt-2">{t("ux.face-g1a.bots")}</h3>
        {bots.length > 8 && <Field icon={Search} label={t("ux.face-g1a.find")} placeholder={t("ux.face-g1a.find")}
          value={search} onChange={event => setSearch(event.target.value)} />}
        {filter && !visible.length && <p className="lk-meta" role="status">{t("ux.face-g1a.noBots")}</p>}
        <Checkboxes label={t("ux.face-g1a.bots")}>
          {bots.length === 0 && <p className="lk-meta px-2">{t("ux.face-g1a.empty")}</p>}
          {visible.map(bot => (
            <Checkbox key={bot.id} label={bot.name} lead={<BotAvatar bot={bot} state="happy" size={28} />}
              meta={newTeamBotDetail(bot, draft.picked.has(bot.id))}
              data-bot-picker-row={bot.id} checked={draft.picked.has(bot.id)} disabled={busy}
              onChange={() => onToggle(bot.id)}
              onKeyDown={event => {
                if (event.key === "Enter" && !imeComposing(event.nativeEvent)) {
                  event.preventDefault();
                  onToggle(bot.id);
                }
              }}
            />
          ))}
        </Checkboxes>
        {chosen.length > 0 && (
          <label className="mt-3 block">
            <span className="mb-1 block text-[12px] font-medium text-ink-secondary">{t("ux.face-g1a.leadOptional")}</span>
            <Select
              label={t("ux.face-g1a.lead")} disabled={busy}
              value={lead}
              onChange={(e) => onLead(e.target.value)}
            >
              <option value="">{t("ux.face-g1a.noLead")}</option>
              {chosen.map((bot) => (
                <option key={bot.id} value={bot.id} disabled={cannotLead.includes(bot)}>
                  {cannotLead.includes(bot) ? `${bot.name} (can't lead yet)` : bot.name}
                </option>
              ))}
            </Select>
            {cannotLead.length > 0 && (
              <span className="mt-1 block text-[12px] leading-relaxed text-ink-secondary">
                {cannotLead.map((bot) => bot.name).join(", ")} can't lead yet. {LEADERSHIP_BLOCKED_HINT}.
              </span>
            )}
          </label>
        )}
        <label className="mt-3 block">
          <span className="mb-1 block text-[12px] font-medium text-ink-secondary">{t("ux.face-g1a.instructionsOptional")}</span>
          <TextArea
            label={t("ux.face-g1a.instructions")} disabled={busy}
            value={draft.instructions}
            onChange={(e) => onInstructions(e.target.value)}
            rows={3}
            placeholder={t("ux.face-g1a.instructionHint")}
          />
        </label>
        <div role="status" aria-live="polite" className={cn("mt-2 min-h-[1.25rem] text-[12.5px] leading-relaxed", error ? "text-danger" : "text-ink-secondary")}>
          {error ?? problem ?? ""}
        </div>
      </BoxBody>
      <BoxFoot className="lk-dialog-foot">
        <Button kind="quiet" onClick={onClose} disabled={busy}>{t("ux.l6a.hire.cancel")}</Button>
        <Button kind="primary" onClick={onCreate} disabled={disabled}>
          {busy ? t("ux.face-g1a.creating") : chosen.length > 1 ? t("ux.face-g1a.many", { count: chosen.length }) : t(chosen.length ? "ux.face-g1a.one" : "ux.face-g1a.createTeam")}
        </Button>
      </BoxFoot>
    </div>
  );
}

export function NewTeamDialog({ layerLifecycle, onClose, onDone }: { layerLifecycle?: LoadedLayerProps; onClose: () => void; onDone: (feedback: { error: boolean; text: string }) => void }) {
  const { state, dispatch } = useStore();
  const [draft, setDraft] = useState<NewTeamDraftState>({ name: "", picked: new Set(), lead: undefined, instructions: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const bots = useMemo(() => teamCandidates(state.bots), [state.bots]);
  const existing = useMemo(() => existingTeamNames(state.bots, state.groups), [state.bots, state.groups]);
  const canLead = (bot: Bot) => {
    const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
    return !leadershipPromotionBlocked(botRole(bot), engine?.capabilities?.agentsMcp === true);
  };


  const create = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const result = await createTeam(
      {
        name: draft.name,
        botIds: bots.filter((bot) => draft.picked.has(bot.id)).map((bot) => bot.id),
        leadId: draft.lead ?? defaultTeamLead([...draft.picked], bots),
        instructions: draft.instructions,
      },
      bots,
      {
        request: (path, init) => api(path, init),
        applyBots: (filed) => {
          for (const bot of filed) dispatch({ type: "botPatched", ...fromAnswer(bot), bot });
        },
        setRole: (botId, role) => dispatch({ type: "updateBot", botId, patch: botRolePatch(role) }),
        saveInstructions: (section, text) => saveSectionContext(section, text, api),
      },
    );
    busyRef.current = false;
    setBusy(false);
    if (!result.ok) {
      // Nothing was filed, so the draft stays for another try.
      setError(result.error);
      return;
    }
    onDone(result.error ? { error: true, text: result.error } : { error: false, text: result.text });
    onClose();
  };

  // Portalled out of the translated phone drawer, whose transform would
  // otherwise be the containing block of this fixed overlay.
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "new-team", kind: "dialog", initialFocus: "input", onEscape: () => { if (!busyRef.current) onClose(); }, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 in-[[data-skin=light]]:bg-black/30"
      onMouseDown={(e) => e.target === e.currentTarget && !busyRef.current && onClose()}
    >
      <NewTeamDialogBody
        dialogRef={dialogRef}
        bots={bots}
        existing={existing}
        canLead={canLead}
        draft={draft}
        busy={busy}
        error={error}
        onName={(name) => { setError(null); setDraft((d) => ({ ...d, name })); }}
        onToggle={(id) => {
          setError(null);
          setDraft((d) => {
            const picked = new Set(d.picked);
            if (picked.has(id)) picked.delete(id);
            else picked.add(id);
            // A lead who is no longer on the team is no lead.
            const lead = d.lead && !picked.has(d.lead) ? undefined : d.lead;
            return { ...d, picked, lead };
          });
        }}
        onLead={(lead) => setDraft((d) => ({ ...d, lead }))}
        onInstructions={(instructions) => setDraft((d) => ({ ...d, instructions }))}
        onCreate={() => void create()}
        onClose={onClose}
      />
    </div></LayerSurface>;
}
