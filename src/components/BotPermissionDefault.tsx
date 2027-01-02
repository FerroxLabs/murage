import { useEffect, useRef, useState, type CSSProperties } from "react";
import { t } from "@/lib/i18n";
import { api, useStoreActions, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { EMBER_COLORS, type EmberColor } from "@/lib/mascot";
import { FULL_ACCESS_DESKTOP_ONLY, isDesktopOnlyMode, permissionModeOf, type PermissionMode } from "@/lib/permission-mode";
import { Switch } from "./SettingsPrimitives";
import { botSettingsWord } from "./settings/bot-settings-words";
import { LevelExamples } from "./approval/LevelExamples";
import { LevelConfirmCard } from "./approval/LevelConfirmCard";
import { LevelStatusLine } from "./approval/LevelStatusLine";
import type { LevelChange } from "./approval/use-level-change";
import { appliedLevelText, fromWire, type ChangedThread, type LevelPreview } from "@/lib/level-change";
import { levelName } from "@/lib/fold-words";
import { ApproveAllReminderReset } from "./ApproveAll";

export const FULL_ACCESS_CHANNEL_OPTION = "Also skip approvals for my messages from Telegram, Slack and Discord";
export const NO_LIMITS_TERMS_NOTE = "No limits terms changed. Review the current terms.";
export const FULL_ACCESS_SETUP_OPTION = "Also approve setup requests: installing skills, proposing routines and trusting folders";

type FullAccessOption = "fullAccessChannelMessages" | "fullAccessSetupRequests";

/** The four levels, all in view (SETTINGSLEVELS-1028). Names are levelName's. */
const MODES: readonly PermissionMode[] = ["ask", "auto", "full", "unlimited"];

function modeDetail(mode: PermissionMode, onThisComputer: boolean, chosen: boolean): string {
  // UX-TRUST-MOMENTS-1012 section 8 rows 16, 17 and 10: what each level
  // still asks about, and routines keep their own level (T10)
  if (mode === "unlimited") {
    return `${t("ux.l1.level.underTable")} ${botSettingsWord("noLimitsScope")}`;
  }
  if (mode === "full") {
    if (!chosen) return t("ux.lcopyb.level.fullShort");
    return onThisComputer
      ? t("ux.lcopyb.level.fullHere")
      : t("ux.lcopyb.level.full");
  }
  if (mode === "auto") {
    return onThisComputer
      ? `Keeps going on this computer. ${t("ux.l1.level.autoDetail")}`
      : `Keeps going on its own. ${t("ux.l1.level.autoDetail")}`;
  }
  return t("ux.lcopyb.level.askDetail");
}

function shortModeDetail(mode: PermissionMode): string {
  if (mode === "ask") return t("ux.lcopyb.level.askDetail");
  if (mode === "auto") return botSettingsWord("levelShortAuto");
  if (mode === "full") return botSettingsWord("levelShortFull");
  return botSettingsWord("levelShortUnlimited");
}

/** Bot Settings' approval default: the level new conversations start at, and
 * Full access's two extras. Choosing goes through `onChoose`; a higher pick to
 * Full access or No limits shows the confirm card in place of the example
 * table (UX-TRUST-MOMENTS-1012 3.3). The server enforces every rule. */
export function BotPermissionDefault({
  bot,
  botId,
  botName,
  color,
  onThisComputer,
  desktop,
  change,
  termsPending = false,
  onReviewTerms,
  onChoose,
  onOption,
}: {
  botId?: string;
  botName?: string;
  color?: EmberColor;
  bot: Pick<Bot, "autoApprove" | "fullAccess" | "noLimits" | "fullAccessChannelMessages" | "fullAccessSetupRequests" | "fullAccessAcknowledgedAt" | "noLimitsAcknowledgedAt">;
  /** the bot drives this computer (changes the wording only) */
  onThisComputer: boolean;
  /** this renderer is the desktop app (useDesktopSurface): false on a phone
   * or the browser door, where Full access and its options are refused */
  desktop?: boolean;
  /** the level change in progress (useLevelChange); absent, the menu only reports the pick */
  change?: LevelChange;
  /** the owner has not accepted No limits as it now stands */
  termsPending?: boolean;
  onReviewTerms?: () => void;
  onChoose: (mode: PermissionMode) => void;
  onOption: (key: FullAccessOption, value: boolean) => void;
}) {
  const current = permissionModeOf(bot);
  const full = current === "full" || current === "unlimited";
  const remote = desktop === false;
  const card = change?.card;
  const levelRow = (mode: PermissionMode, index: number) => {
    // Not offered where the server would refuse it (server/full-access.ts).
    const unavailable = remote && isDesktopOnlyMode(mode);
    const chosen = current === mode;
    return (
      <button
        key={mode}
        type="button"
        role="radio"
        aria-checked={chosen}
        aria-label={levelName(mode)}
        aria-describedby={`level-${botId ?? "bot"}-${mode}`}
        data-level-option={mode}
        disabled={unavailable || change?.busy}
        title={unavailable ? FULL_ACCESS_DESKTOP_ONLY : undefined}
        onClick={() => current !== mode && onChoose(mode)}
        className="bot-look-card bot-level-option"
      >
        {levelName(mode)}
        <span aria-hidden="true" className="bot-level-ladder">{MODES.map((rung, step) => <i key={rung} data-filled={step <= index} />)}</span>
        <span className="text-[12.5px] font-normal leading-snug text-ink-secondary">
          {shortModeDetail(mode)}
          {chosen && botName && <span className="mt-2 block font-semibold text-ink">{botSettingsWord("levelCurrentHere", { name: botName })}</span>}
        </span>
      </button>
    );
  };
  const options: ReadonlyArray<{ key: FullAccessOption; label: string; hint: string }> = [
    { key: "fullAccessChannelMessages", label: current === "unlimited" ? t("ux.l1.level.channelNoLimits") : FULL_ACCESS_CHANNEL_OPTION, hint: t("ux.lcopyb.level.channelHint") },
    { key: "fullAccessSetupRequests", label: current === "unlimited" ? t("ux.l1.level.setupNoLimits") : FULL_ACCESS_SETUP_OPTION, hint: current === "unlimited" ? t("ux.l1.level.setupIncluded") : "Connecting an app still asks, because you sign in to it yourself." },
  ];
  const extras = (
    <div className="bot-look-card mt-3 px-3 py-2">
      {!full && <div className="py-1 text-[12px] text-ink-secondary">{t("ux.lcopyb.level.extrasOnly")}</div>}
      {options.map(({ key, label, hint }) => (
        <div key={key} className="flex items-center justify-between gap-4 py-1.5">
          <div className="min-w-0">
            <div className={cn("text-[13px]", full ? "text-ink" : "text-ink-secondary")}>{label}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-secondary">{hint}</div>
          </div>
          <Switch
            className="settings-switch"
            checked={key === "fullAccessChannelMessages" ? bot[key] !== false : current === "unlimited" || bot[key] === true}
            disabled={!full || remote || current === "unlimited" && key === "fullAccessSetupRequests"}
            aria-label={label}
            onClick={() => onOption(key, key === "fullAccessChannelMessages" ? bot[key] === false : bot[key] !== true)}
          />
        </div>
      ))}
    </div>
  );
  return (
    <div style={{ "--bot-wash": color && EMBER_COLORS[color] } as CSSProperties}>
      <div className="bot-level-options" role="radiogroup" aria-label={t("ux.lcopyb.level.newChats")}>
        {MODES.map(levelRow)}
      </div>
      <div className="mt-3 text-[15px] font-medium text-ink">{t("ux.lcopyb.level.newChats")}</div>
      <p className="mt-2 text-[13px] text-ink-secondary">
        New conversations start at this level. You can change it for one conversation from the message box.
      </p>
      <details className="bot-look-card mt-3 px-3 py-2">
        <summary className="cursor-pointer rounded py-1 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-focus">{botSettingsWord("levelWhatThisMeans")}</summary>
        <dl className="mt-2 space-y-3">
          {MODES.map(mode => <div key={mode} data-level-detail={mode}>
            <dt className="text-[13px] font-semibold">{levelName(mode)}</dt>
            <dd id={`level-${botId ?? "bot"}-${mode}`} className="mt-0.5 text-[12.5px] leading-snug text-ink-secondary">{modeDetail(mode, onThisComputer, current === mode)}</dd>
          </div>)}
        </dl>
        {!(card && change) && <LevelExamples current={current} only={remote ? current : undefined} className="mt-3 border-t border-hairline pt-3 [overflow-wrap:anywhere]" />}
      </details>
      {change?.line && <LevelStatusLine line={change.line} undoing={change.undoing} onUndo={() => void change.undo()} onReview={change.review} />}
      {card && change && <div className="bot-look-card mt-3 px-3 py-2">
        <LevelConfirmCard
          bot={botName ?? ""}
          target={card.target}
          keep={fromWire(card.preview.botLevel)}
          effect={{ kind: "default", conversations: card.preview.eligible.length, routines: card.preview.routines }}
          onThisComputer={change.drivesComputer}
          notice={card.notice}
          error={card.error}
          busy={change.busy}
          onKeep={change.keep}
          onUse={() => void change.use(true)}
          onOnlyNew={() => void change.use(false)}
        />
      </div>}
      {desktop === true && botId && <OpenConversationPermissions key={botId} botId={botId} botName={botName} mode={current} reviewAsk={change?.reviewAsk ?? 0}
        acknowledged={current === "unlimited" ? bot.noLimitsAcknowledgedAt !== undefined : current !== "full" || bot.fullAccessAcknowledgedAt !== undefined || bot.noLimitsAcknowledgedAt !== undefined}
        onConfirmLevel={() => onChoose(current)} />}
      {desktop === true && termsPending && current === "unlimited" && (
        <div className="bot-look-card mt-3 flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-[12.5px] text-ink-secondary">
          <span>{t("ux.l1.level.termsNote")}</span>
          <button type="button" onClick={onReviewTerms} className="shrink-0 rounded-md px-2 py-1 font-medium text-ink hover:bg-raised">Review</button>
        </div>
      )}
      {extras}
      <ApproveAllReminderReset />
      {remote && <div className="mt-1 text-[12.5px] text-ink-secondary">{FULL_ACCESS_DESKTOP_ONLY}</div>}
    </div>
  );
}

/** The line beside "Apply to my open chats": how many open chats would change,
 * and the level they are on now (the preview's own rows). Toward No limits the
 * line names no level: a chat that never chose one already runs at the bot's
 * No limits (server/store.ts projectBotForTask) while its row keeps the older
 * stored level. */
export function openChatsTitle(eligible: ReadonlyArray<Pick<ChangedThread, "from">>, target?: LevelPreview["targetLevel"]): string {
  const levels = new Set(eligible.map((chat) => chat.from));
  const count = eligible.length;
  if (target === "no-limits") return t("ux.lcopyb.level.openSet", { count });
  if (levels.size !== 1) return t(count === 1 ? "ux.lcopyb.level.openLowerOne" : "ux.lcopyb.level.openLowerMany", { count });
  const level = levelName(fromWire([...levels][0] as LevelPreview["botLevel"]));
  return t(count === 1 ? "ux.lcopyb.level.openOne" : "ux.lcopyb.level.openMany", { count, level });
}

type BulkPreview = Pick<LevelPreview, "rosterId" | "targetLevel" | "botRev" | "eligible" | "skipped">;

export async function applyPermissionPreviewOnce(applying: { current: boolean }, operation: () => Promise<void>) {
  if (applying.current) return;
  applying.current = true;
  try { await operation(); }
  finally { applying.current = false; }
}

/** "Apply to my open conversations": brings them up to the level the bot is
 * already on (afterRev is the preview's own revision: nothing was written),
 * and the door behind [Review conversations] on the F14 line. */
export function OpenConversationPermissions({ botId, botName = "", mode, acknowledged, reviewAsk = 0, onConfirmLevel }: { botId: string; botName?: string; mode: PermissionMode; acknowledged: boolean; reviewAsk?: number; onConfirmLevel: () => void }) {
  const { flushBotPatches } = useStoreActions();
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const applying = useRef(false);
  const path = `/api/bots/${botId}/permissions/refresh`;
  const loadPreview = () => flushBotPatches(botId).then(() => api(path, { method: "POST", body: JSON.stringify({ scope: "open" }) })) as Promise<BulkPreview>;
  useEffect(() => {
    let current = true;
    setMessage("");
    setConfirm(false);
    setPreview(null);
    // Compare saved levels, never an optimistic downgrade and its rollback.
    void loadPreview().then(value => {
      if (current) setPreview(value);
    }, () => { if (current) setPreview(null); });
    return () => { current = false; };
  }, [path, botId, mode, flushBotPatches]);
  const review = async () => {
    if (!acknowledged) { onConfirmLevel(); return; }
    setBusy(true); setMessage("");
    try { setPreview(await loadPreview()); setConfirm(true); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const reviewRef = useRef(review);
  reviewRef.current = review;
  useEffect(() => { if (reviewAsk > 0) void reviewRef.current(); }, [reviewAsk]);
  const apply = async () => {
    if (!preview) return;
    await applyPermissionPreviewOnce(applying, async () => {
      setBusy(true); setMessage("");
      try {
        const result = await api(path, { method: "POST", body: JSON.stringify({ scope: "open", rosterId: preview.rosterId, targetLevel: preview.targetLevel, afterRev: preview.botRev }) }) as { changed: ChangedThread[] };
        setMessage(appliedLevelText(botName, fromWire(preview.targetLevel), result.changed.length));
        setPreview(null); setConfirm(false);
      } catch (error) {
        setMessage(error instanceof Error ? error.message : String(error));
        setConfirm(false);
        setPreview(await loadPreview().catch(() => null));
      }
      finally { setBusy(false); }
    });
  };
  const label = preview && levelName(fromWire(preview.targetLevel));
  const applyAuto = acknowledged && mode === "auto" && preview?.targetLevel === "auto";
  return <div className="mt-3 text-[13px]">
    {!!preview?.eligible.length && !confirm && <div className="bot-look-card flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-ink">{openChatsTitle(preview.eligible, preview.targetLevel)}{applyAuto && ` → ${label}`}</div>
        <div className="mt-0.5 text-[11.5px] text-ink-secondary">{t("ux.lcopyb.level.higherKeep")}</div>
      </div>
      <button type="button" disabled={busy} onClick={() => void (applyAuto ? apply() : review())} className="bot-look-action shrink-0 font-medium">{t("ux.lcopyb.level.apply")}</button>
    </div>}
    {confirm && preview && <div role="dialog" data-box-exempt="inline confirm inside a section" aria-label="Apply approval level">
      <p>Raise {preview.eligible.length} conversations to {label}. Conversations already at a higher level keep it.</p>
      <p>{preview.skipped.length} conversations keep their current level. Busy conversations can be reviewed again later.</p>
      <p>Rooms: Follows the bot default.</p>
      <button type="button" disabled={busy || !preview.eligible.length} onClick={() => void apply()}>Apply to {preview.eligible.length} conversations</button>
      <button type="button" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </div>;
}
