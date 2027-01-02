// Settings v10 A9-bots (roster): the Bots list with its bulk bar (level, Archive) and the Move all review. The body is
// presentational so the rows and the reviews can be checked without the store; BotsRosterLive.tsx is the container. Every bot is drawn, active and archived, in one list.
import { useId, useState, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { ConfirmClearsAppChoices } from "@/components/settings/ConfirmClearsAppChoices";
import { FULL_ACCESS_ASKS_UNLESS_ALLOWED, FULL_ACCESS_WARNING } from "@/components/FullAccessWarning";
import { LOCAL_COMPUTER_AUTO_WARNING, localComputerFullAccessWarning } from "@/components/LocalComputerAutoWarning";
import { levelName } from "@/lib/fold-words";
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import "@/lib/settings-copy";
import { settingsPageLabel } from "@/lib/settings-sections";
import { rosterGroups } from "@/lib/settings-roster";
import { stateForBot } from "@/lib/mascot";
import type { RoleBot } from "@/lib/bot-role";
import { moveAllReview, type BulkLevelReview, type MoveAllOutcome } from "@/lib/bots-bulk";
import type { Bot } from "@/state/store";
import { permissionModeOf, type PermissionMode } from "@/lib/permission-mode";
import type { ArchiveReviewBot } from "../../shared/settings-v10/archive-review";
import type { NoLimitsPlan } from "../../shared/settings-v10/no-limits-plan";
import { BotAvatar } from "./Avatar";
import { botSettingsWord } from "./settings/bot-settings-words";
import { Checkbox } from "./ui/Checkbox";

const LEVELS: PermissionMode[] = ["ask", "auto", "full"];

type RosterBot = RoleBot & Pick<Bot, "id" | "name" | "autoApprove" | "fullAccess" | "noLimits" | "hidden"> &
  Partial<Pick<Bot, "color" | "avatarUrl" | "avatarCrop" | "avatarZoom" |
    "avatarFocusX" | "avatarFocusY" | "mascotBody" | "mascotExpression" | "mascotProp" | "title" | "busy">>;

export interface BotsRosterBodyProps {
  bots: RosterBot[];
  onOpen?: (id: string) => void;
  levelFor?: (id: string) => PermissionMode;
  answerProblem?: (id: string) => ReactNode;
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onClear: () => void;
  target: PermissionMode;
  onTarget: (level: PermissionMode) => void;
  onApply: () => void;
  onArchive: () => void;
  /** Brings one archived bot back (the same PATCH {hidden:false} as the sidebar's Archived bots panel). */
  onRestore: (id: string) => void;
  onMoveAll: () => void;
  busy: boolean;
  /** Per-bot result lines from the last bulk save or archive. */
  results: Array<{ botId: string; text: string }>;
  levelReview: BulkLevelReview[] | null;
  onConfirmLevel: () => void;
  onCancelLevel: () => void;
  /** Bots the owner chose "Set to Auto" for in the review; every other bot that needs the this-computer answer stays at Ask. */
  setAuto: ReadonlySet<string>;
  onToggleSetAuto: (id: string) => void;
  archiveReview: ArchiveReviewBot[] | null;
  onConfirmArchive: () => void;
  onCancelArchive: () => void;
  moveAll: { plan: NoLimitsPlan; outcome: MoveAllOutcome | null } | null;
  onConfirmMoveAll: () => void;
  onCancelMoveAll: () => void;
}

export function BotsRosterBody(props: BotsRosterBodyProps) {
  const { bots, selected } = props;
  const rowPrefix = useId();
  const [query, setQuery] = useState("");
  const active = bots.filter((bot) => !bot.hidden);
  const archived = bots.filter((bot) => bot.hidden);
  const levelOf = (bot: RosterBot) => props.levelFor?.(bot.id) ?? permissionModeOf(bot);
  const asks = active.filter(bot => levelOf(bot) === "ask").length;
  const total = active.length.toLocaleString(localeCode());
  const count = active.length === 1 ? "rosterOnlyBotAsks"
    : asks === active.length ? "rosterAllAsk"
    : asks === 1 ? "rosterOneAsks" : "rosterSomeAsk";
  const needle = query.trim().toLocaleLowerCase(localeCode());
  const matches = (bot: RosterBot) => [bot.name, bot.section ?? ""].some(value => value.toLocaleLowerCase(localeCode()).includes(needle));
  const { outside, groups } = rosterGroups(active.filter(matches));
  const shownArchived = archived.filter(matches);
  const find = botSettingsWord("findBotTeam");
  // Archive acts on the ticked active bots only; with only archived bots ticked it would open "Archive 0 bots?".
  const archivable = active.some((bot) => selected.has(bot.id));
  const row = (bot: RosterBot) => {
    const problem = props.answerProblem?.(bot.id);
    const level = levelOf(bot);
    const detail = rowPrefix + "-" + bot.id;
    return (
      <li key={bot.id} data-bot-row={bot.id} className="relative flex min-h-[60px] items-center gap-3 px-3.5 py-2 text-[13px] hover:bg-raised/50">
        <span className="relative z-10 shrink-0">
          <Checkbox bare label={botSettingsWord("selectBot", { name: bot.name })} checked={selected.has(bot.id)} onChange={() => props.onToggle(bot.id)} />
        </span>
        <button type="button" aria-label={sw("settings.browse.openBot", { name: bot.name })} aria-describedby={detail} onClick={() => props.onOpen?.(bot.id)}
          className="flex min-w-0 flex-1 items-center gap-3 text-start after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-focus">
          <span className="shrink-0" aria-hidden="true"><BotAvatar bot={{ ...bot, color: bot.color ?? "orange" }} label="" size={30}
            animated={false} state={stateForBot(bot)} /></span>
          <span className="min-w-0 flex-1">
            <strong className="block break-words text-sm text-ink">{bot.name}</strong>
            <span id={detail} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-ink-secondary">
              {problem && <span data-bot-answer-problem className="min-w-0 break-words [&>span]:font-medium [&>span]:text-warning">{problem}</span>}
              <span>{bot.hidden ? "Archived" : level === "ask" ? botSettingsWord("askFirst") : levelName(level)}</span>
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        </button>
        {bot.hidden && <button type="button" data-bots-restore={bot.id} disabled={props.busy}
          className="relative z-10 min-h-8 rounded-md bg-control px-2.5" onClick={() => props.onRestore(bot.id)}>Restore</button>}
      </li>
    );
  };
  const group = (title: string, rows: RosterBot[]) => rows.length > 0 && (
    <div key={title} className="mt-7">
      <h2 className="settings-small-label mb-2 px-1">{title} · {rows.length.toLocaleString(localeCode())}</h2>
      <ul className="lk-card divide-y divide-hairline/40" aria-label={title}>
        {rows.map(row)}
      </ul>
    </div>
  );
  return (
    <section aria-label={settingsPageLabel("bots")}>
      {(archived.length > 0 || (active.length > 0 && asks === 0)) && <p className="text-[13px] text-ink-secondary">
        {active.length > 0 && botSettingsWord(active.length === 1 ? "rosterOne" : "rosterMany", { n: total })}
        {active.length > 0 && archived.length > 0 && " "}
        {archived.length > 0 && botSettingsWord("rosterArchived", { n: archived.length.toLocaleString(localeCode()) })}
      </p>}
      {asks > 0 && <p className="text-[13px] text-ink-secondary">
        {botSettingsWord(count, { n: total, asks: asks.toLocaleString(localeCode()) })}
      </p>}
      <label className="settings-search-field mt-3 flex min-h-11 items-center gap-2 rounded-[10px] border px-3">
        <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <input type="search" aria-label={find} placeholder={find} maxLength={100} value={query} onChange={event => setQuery(event.target.value)}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-ink-secondary" />
      </label>
      {selected.size > 0 ? (
        <div role="toolbar" aria-label="Bulk actions" className="sticky top-2 z-20 mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline/50 bg-raised px-3 py-2 text-[13px]">
          <span>{`${selected.size} of ${bots.length} selected`}</span>
          <select aria-label="Set approval level" disabled={props.levelReview !== null} value={props.target} onChange={(event) => props.onTarget(event.target.value as PermissionMode)}>
            {LEVELS.map((level) => <option key={level} value={level}>{levelName(level)}</option>)}
          </select>
          <button type="button" data-bots-action="apply" disabled={props.busy} onClick={props.onApply}>Apply</button>
          <button type="button" data-bots-action="archive" disabled={props.busy || !archivable} onClick={props.onArchive}>Archive</button>
          <button type="button" data-bots-action="clear" onClick={props.onClear}>Clear</button>
        </div>
      ) : null}
      {group(botSettingsWord("outsideTeams"), outside)}
      {groups.map(({ section, bots }) => group(section, bots))}
      {group(botSettingsWord("archivedBots"), shownArchived)}
      {!outside.length && !groups.length && !shownArchived.length && (
        <p role="status" className="mt-3 text-sm text-ink-secondary">{sw(needle ? "settings.browse.none" : "settings.browse.noBots")}</p>
      )}
      <button type="button" data-bots-action="move-all" disabled={props.busy} onClick={props.onMoveAll} className="mt-3 text-[13px]">Move all to No limits</button>
      {props.results.length ? (
        <ul aria-label="Results" className="mt-2 text-[12.5px]">
          {props.results.map((result) => <li key={result.botId} data-result-for={result.botId}>{result.text}</li>)}
        </ul>
      ) : null}
      {props.levelReview ? <LevelReview {...props} review={props.levelReview} /> : null}
      {props.archiveReview ? <ConfirmClearsAppChoices bots={props.archiveReview} action="archive" onConfirm={props.onConfirmArchive} onCancel={props.onCancelArchive} /> : null}
      {props.moveAll ? <MoveAllReview {...props} state={props.moveAll} /> : null}
    </section>
  );
}

function LevelReview({ review, target, setAuto, onToggleSetAuto, onConfirmLevel, onCancelLevel }: BotsRosterBodyProps & { review: BulkLevelReview[] }) {
  const changing = review.filter((item) => item.previous !== target);
  const same = review.filter((item) => item.previous === target);
  return (
    <div role="dialog" aria-modal="true" aria-label={`Review before ${levelName(target)}`} data-box-exempt="inline review that replaces part of the Bots roster section, not a box over the page">
      <h2 className="text-[15px] font-semibold">{`Review before ${levelName(target)}`}</h2>
      {changing.some((item) => item.acks.acknowledgeFullAccess) ? <p data-level-review-note="full-access">{`${FULL_ACCESS_WARNING} ${t("ux.l1.confirm.fullStill")} ${FULL_ACCESS_ASKS_UNLESS_ALLOWED}`}</p> : null}
      <ul>
        {changing.map((item) => (
          <li key={item.botId}>
            {`${item.name} (now ${levelName(item.previous)})`}
            {item.acks.acknowledgeFullAccess ? <span data-level-review-first="full-access">{" First time at Full access for this bot."}</span> : null}
            {item.acks.acknowledgeLocalAuto ? (
              <label data-level-review-local={item.botId} className="mt-1 block">
                <span className="block">{target === "full" ? localComputerFullAccessWarning() : LOCAL_COMPUTER_AUTO_WARNING}</span>
                <input type="checkbox" aria-label={`Set ${item.name} to ${levelName(target)} on this computer`} checked={setAuto.has(item.botId)} onChange={() => onToggleSetAuto(item.botId)} />
                {` Set to ${levelName(target)}. Unticked, ${item.name} stays at Ask.`}
              </label>
            ) : null}
          </li>
        ))}
        {same.map((item) => <li key={item.botId}>{`${item.name} is already set to ${levelName(target)}, so nothing changes for it.`}</li>)}
      </ul>
      <p>Each bot is saved by itself, with its own review. A bot that changed since this review is not saved: its row reads Changed since the review.</p>
      <button type="button" data-level-review="cancel" onClick={onCancelLevel}>Cancel</button>
      <button type="button" data-level-review="confirm" onClick={onConfirmLevel}>{`Apply to ${changing.filter((item) => !item.acks.acknowledgeLocalAuto || setAuto.has(item.botId)).length} bots`}</button>
    </div>
  );
}

function MoveAllReview({ state, onConfirmMoveAll, onCancelMoveAll }: BotsRosterBodyProps & { state: { plan: NoLimitsPlan; outcome: MoveAllOutcome | null } }) {
  const view = moveAllReview(state.plan);
  const { outcome } = state;
  return (
    <div role="dialog" aria-modal="true" aria-label="Move all to No limits" data-box-exempt="inline review that replaces part of the Bots roster section, not a box over the page">
      <h2 className="text-[15px] font-semibold">Move all to No limits?</h2>
      <p>{t("ux.l1.level.underTable")}</p>
      {outcome?.kind === "changed" ? <p role="alert">The list changed while this was open. Nothing was moved. Review the new list.</p> : null}
      {outcome?.kind === "notMoved" ? <p role="alert">{`Nothing was moved. Every bot, routine and chat keeps its previous level.${outcome.message ? ` ${outcome.message}` : ""}`}</p> : null}
      {outcome?.kind === "pending" ? <p role="status">Pending: Murage is checking the outcome or restoring the previous levels.</p> : null}
      {outcome?.kind === "moved" ? <p role="status">Moved.</p> : null}
      <p>{`${view.activeBots} active bots and ${view.archivedBots} archived bots follow No limits.`}</p>
      <h3>{`${view.routines.length} routines. Each one's own level is cleared.`}</h3>
      <ul aria-label="Routines">
        {view.routines.map((item) => <li key={item.id}>{item.text}{item.withdrawn ? ". It was waiting for you to approve Auto, and that request is withdrawn." : ""}</li>)}
      </ul>
      <h3>{`${view.chats.length} chats. Each one's own level is cleared.`}</h3>
      <ul aria-label="Chats">
        {view.chats.map((item) => <li key={item.id}>{item.text}{item.guest ? ", a chat a guest started: it still never runs at No limits" : ""}</li>)}
      </ul>
      <p>If anything on this list changes while this question is open, or something gets a level of its own, nothing is moved and Murage shows you the new list.</p>
      <button type="button" data-move-all="cancel" onClick={onCancelMoveAll}>{outcome?.kind === "moved" ? "Close" : "Leave them as they are"}</button>
      {outcome?.kind === "moved" || outcome?.kind === "pending" ? null : <button type="button" data-move-all="confirm" onClick={onConfirmMoveAll}>{outcome ? "Try again" : "Move all to No limits"}</button>}
    </div>
  );
}
