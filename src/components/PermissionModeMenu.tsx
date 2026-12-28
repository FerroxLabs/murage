import { Suspense, useRef, useState, type ReactNode } from "react";
import { Check, List } from "lucide-react";
import { t } from "@/lib/i18n";
import { Dialog } from "./ui/Dialog";
import { PhoneSheet } from "./phone/PhoneSheet";
import { useNarrowViewport } from "@/lib/media-query";
import { useGrantOpener, type GrantPress } from "./approval/grant-press";
import { levelWords } from "./approval/level-words";
import { PERMISSION_MODES, PermissionModeIcon } from "./PermissionModes";
import { isDesktopOnlyMode, type PermissionMode } from "@/lib/permission-mode";
import { cn } from "@/lib/cn";
import { chatLevelName, levelName } from "@/lib/fold-words";
import { LazyBoundary, retryableLazy } from "@/components/LazyBoundary";

export { PERMISSION_MODES } from "./PermissionModes";

// The level table opens from a fold most menus never open, so it stays off the first paint.
const LevelExamplesChunk = retryableLazy(() => import("@/components/approval/LevelExamples").then((module) => ({ default: module.LevelExamples })));

/** An engine that brings its own tools (OpenClaw, the one driver with
 *  `ownTools`). At Ask its turn runs read-only with commands denied
 *  (server/drivers/acp/openclaw.ts); at the other levels Murage sends no
 *  directive, so the owner's own OpenClaw command settings apply. */
const ownApprovalsNote = (engine: string) => t("permissionMenu.ownTools", { engine });
const cannotAskNote = (engine: string) => t("permissionMenu.cannotAsk", { engine });

/** The composer chip's menu. Full access is the desktop app's decision alone
 * (server/full-access.ts), so away from it the choice is shown but not
 * offered, with the reason in its place. */
export function PermissionModeMenu({
  botName,
  current,
  desktop,
  onPick,
  engineCannotAsk: cannotAskEngine,
  engineOwnApprovals,
  scope,
  footer,
  botDefault,
  phone,
  onClose,
}: {
  phone?: boolean;
  onClose?: () => void;
  /** The bot’s default for new chats, independent of this chat’s level. */
  botDefault?: PermissionMode;
  botName: string;
  /** Below the levels: this chat's Refresh permissions (1.0.4 SL-K K3), desktop only. */
  footer?: ReactNode;
  /** The composer's menu: in a routine's own conversation it sets that
   * routine's level; anywhere else, only this conversation's. Absent says
   * nothing about it. */
  scope?: { routine?: string };
  /** The engine's name when it cannot ask before acting (engineCannotAsk). */
  engineCannotAsk?: string;
  /** The engine's name when it runs on its own tools and approvals. */
  engineOwnApprovals?: string;
  current: PermissionMode;
  /** useDesktopSurface(): false on a phone or the browser door */
  desktop: boolean | undefined;
  onPick: (mode: PermissionMode, press: GrantPress) => void;
}) {
  const opener = useGrantOpener();
  const [notice, setNotice] = useState<string | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const tableRef = useRef<HTMLDetailsElement>(null);
  const closeTable = () => {
    if (tableRef.current) tableRef.current.open = false;
    setTableOpen(false);
    tableRef.current?.querySelector("summary")?.focus();
  };
  const narrow = useNarrowViewport();
  const sheet = phone || narrow;
  const words = levelWords();
  const routine = scope?.routine;
  const title = routine ? t("ux.l7.level.routineTitle", { routine }) : words.title;
  const defaultMode = botDefault ?? current;
  const scopeLine = routine
    ? phone ? t("ux.l7.level.routineScope") : `Changes the level of the routine ${routine}. Every run of it works here.`
    : words.scope.replace("{level}", chatLevelName(defaultMode)).replace("{bot}", () => botName);
  const detail = routine ? undefined : t("ux.l1.level.chipHeader", { bot: botName, level: levelName(defaultMode) });
  const own = engineOwnApprovals && ownApprovalsNote(engineOwnApprovals);
  const restricted = cannotAskEngine && cannotAskNote(cannotAskEngine);
  const native = cannotAskEngine && desktop !== false && t("noLimits.v1.engineAsks", { engine: cannotAskEngine });
  const engineLine = own || restricted;
  const body = (
    <div role={phone ? undefined : "menu"} aria-label={phone ? undefined : `Permission mode for ${botName}`}
      aria-description={phone ? undefined : detail}
      className={sheet ? "[overflow-wrap:anywhere]" : "lk-menu absolute bottom-full left-0 z-30 mb-2 max-h-[80dvh] w-[420px]"}>
      <div className={sheet ? "lk-meta pb-2" : "lk-menu-head"}>
        {!sheet && <b>{routine ? `How should runs of ${routine} be approved?` : title}</b>}
        {scope && <span data-phone-level-scope={phone ? "" : undefined}>{scopeLine}</span>}
      </div>
      <div role={phone ? "radiogroup" : undefined} aria-label={phone ? t("ux.l7.level.title", { bot: botName }) : undefined}
        aria-description={phone && !routine ? t("ux.l7.level.chatScope") : undefined}>
        {PERMISSION_MODES.map((entry) => {
          const unavailable = desktop === false && isDesktopOnlyMode(entry.mode);
          const on = current === entry.mode;
          const note = entry.mode === "unlimited" ? native : restricted;
          return (
            <button key={entry.mode} type="button" role={phone ? "radio" : "menuitemradio"}
              aria-checked={on} aria-disabled={unavailable || undefined}
              data-phone-level={phone ? entry.mode : undefined} data-level-option={phone ? undefined : entry.mode}
              aria-description={unavailable ? undefined : [entry.detail, note].filter(Boolean).join(" ")}
              onKeyDown={opener.onKeyDown}
              onClick={(event) => unavailable ? setNotice(t("ux.l1.level.onComputer")) : onPick(entry.mode, opener.press(event))}
              className={cn("lk-menu-row", on && "bg-raised shadow-sm", unavailable && "cursor-not-allowed opacity-60")} data-two="">
              <span className="lk-lead"><PermissionModeIcon mode={entry.mode} size={16} className="lk-ico" /></span>
              <span className="lk-pick-main">
                <span className="lk-menu-label">{entry.chip}</span>
                <span className="lk-pick-meta">{unavailable ? t("ux.l1.level.onComputer") : words[entry.mode]}</span>
              </span>
              {on && <Check aria-hidden className="lk-ico" />}
            </button>
          );
        })}
      </div>
      {desktop === false && <p className="lk-meta px-2 py-1" data-level-lock data-phone-level-lock={phone ? "" : undefined}>{t("ux.l1.level.lockLine")}</p>}
      <p role="status" className="lk-meta px-2 empty:hidden">{notice}</p>
      {engineLine && <p className="lk-meta px-2 py-1" data-phone-level-engine>
        {native && !own && <b>{PERMISSION_MODES.slice(0, 3).map(entry => entry.chip).join(", ")} · </b>}
        {engineLine}
      </p>}
      <div className="lk-menu-line" />
      <details ref={tableRef} data-level-table onToggle={(event) => setTableOpen(event.currentTarget.open)}>
        <summary role="button" className="lk-menu-row min-h-11 list-none"><List aria-hidden className="lk-ico" />{words.compare}</summary>
        {tableOpen && (
          <Dialog wide title={t("ux.l1.level.tableHeading")} onClose={closeTable}>
            <LazyBoundary inline onRetry={LevelExamplesChunk.retry}>
              <Suspense fallback={null}><LevelExamplesChunk.Component current={current} only={desktop === false ? current : undefined} compare /></Suspense>
            </LazyBoundary>
            <div className="lk-meta space-y-2 [overflow-wrap:anywhere]">
              {detail && <p>{detail}</p>}
              {PERMISSION_MODES.map(entry => <p key={entry.mode}><b>{entry.chip}</b> {entry.detail}</p>)}
              {own && <p>{own}</p>}
              {restricted && <p>{restricted}</p>}
              {native && <p>{native}</p>}
            </div>
          </Dialog>
        )}
      </details>
      {footer}
    </div>
  );
  return sheet && onClose
    ? <PhoneSheet title={title} onClose={onClose} bodyData={phone ? { "data-phone-level-sheet": "" } : undefined}>{body}</PhoneSheet>
    : body;
}
