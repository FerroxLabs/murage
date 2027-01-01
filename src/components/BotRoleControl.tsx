import { Circle, Crown, User, Users } from "lucide-react";

import { botRole, botRolePatch, type BotRole } from "@/lib/bot-role";
import { chiefTransferRoute, openChiefTransfer } from "@/lib/chief-transfer";
import { useStore, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { formerChiefOutcome } from "../../shared/chief-handover";
import { botSettingsWord } from "./settings/bot-settings-words";

const ROLE_TITLE = { chief: "roleChief", leader: "roleLeader", member: "roleMember", individual: "roleIndividual" } as const;
const ROLE_ICON = { chief: Crown, leader: Users, individual: Circle, member: User } as const;

/** Who holds a single-holder role today, if it is not this bot. Both roles
 * are handovers rather than errors in the harness — electing a second Chief
 * demotes the first to leader of its own team, and electing a second leader
 * of one team demotes that team's current one — so the control says whose
 * role is about to move instead of pretending the choice is free. */
function currentHolder(bots: Bot[], selfId: string, role: BotRole, section: string): Bot | undefined {
  return bots.find((candidate) => {
    if (candidate.id === selfId || candidate.hidden) return false;
    if (role === "chief") return botRole(candidate) === "chief";
    return botRole(candidate) === "leader" && (candidate.section?.trim() || "") === section;
  });
}

/** One row of the chart. A whole-row label rather than a bare radio: the
 * target is the card, not a 16px dot, which is what makes this usable with a
 * thumb at 390px. */
function RoleOption({
  role,
  bot,
  selected,
  disabled,
  detail,
  noteId,
  onSelect,
}: {
  role: BotRole;
  bot: Bot;
  selected: boolean;
  disabled: boolean;
  detail: string;
  noteId?: string;
  onSelect: () => void;
}) {
  const Icon = ROLE_ICON[role];
  return (
    <label
      className={cn(
        "lk-card min-w-0 cursor-pointer p-3 break-words",
        "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus",
        selected ? "border-ink ring-1 ring-inset ring-ink" : "hover:bg-raised",
        disabled && "cursor-not-allowed hover:bg-card",
      )}
      title={disabled ? "This engine cannot contact other bots" : undefined}
    >
      <input
        type="radio"
        name={`bot-role-${bot.id}`}
        className="sr-only"
        checked={selected}
        aria-describedby={noteId}
        disabled={disabled}
        onChange={onSelect}
      />
      <Icon aria-hidden="true" size={17} className="mb-1.5 text-ink-secondary" />
      <span className="block text-[14px] font-semibold text-ink">{botSettingsWord(ROLE_TITLE[role])}</span>
      <span className="mt-0.5 block text-[12.5px] leading-4 text-ink-secondary">{detail}</span>
    </label>
  );
}

/**
 * The four role choices; an existing leadership role moves through its handover.
 *
 * Every option always sends all three role fields together (see
 * `botRolePatch`). The harness refuses `individual` alongside a Chief role,
 * and a partial patch is the only way to ask for that combination by
 * accident.
 */
export function BotRoleControl({ bot, canCoordinate }: { bot: Bot; canCoordinate: boolean }) {
  const { state, dispatch } = useStore();
  const role = botRole(bot);
  const section = bot.section?.trim() || "";
  const teamName = section || "General";
  const chiefHolder = currentHolder(state.bots, bot.id, "chief", section);
  const holderEngine = chiefHolder
    ? state.instances.find((instance) => instance.instanceId === chiefHolder.modelSelection.instanceId)
    : undefined;
  // The same rule the harness applies when the role changes hands, judged
  // with this bot already in the Chief's chair.
  const afterHandover = state.bots.map((candidate) =>
    candidate.id === bot.id ? { ...candidate, chiefOfStaff: true, chiefScope: "workspace" as const } : candidate,
  );
  const holderStaysLeader = chiefHolder
    ? formerChiefOutcome(chiefHolder, afterHandover, holderEngine?.capabilities?.agentsMcp === true) === "leader"
    : false;
  const leadHolder = currentHolder(state.bots, bot.id, "leader", section);
  const chiefNoteId = chiefHolder ? "bot-chief-handover-" + bot.id : undefined;
  const leaderNoteId = leadHolder ? "bot-team-handover-" + bot.id : undefined;

  const select = (next: BotRole) => {
    if (next === role) return;
    // CHIEF-TRANSFER D2: while a workspace Chief exists the role only moves through the transfer sheet; no PATCH is sent from here
    const route = chiefTransferRoute(state.bots, bot, next);
    if (route) { openChiefTransfer(route); return; }
    dispatch({ type: "updateBot", botId: bot.id, patch: botRolePatch(next) });
  };

  // Today's rule, kept: a bot that leads has to be able to reach the bots it
  // leads. Working alone needs no such engine, so that branch stays open.
  const leadershipBlocked = !canCoordinate && role !== "chief" && role !== "leader";

  const option = (next: BotRole, detail: string, noteId?: string) => (
    <RoleOption
      role={next}
      bot={bot}
      selected={role === next}
      disabled={leadershipBlocked && (next === "chief" || next === "leader")}
      detail={detail}
      noteId={noteId}
      onSelect={() => select(next)}
    />
  );

  return (
    <div className="mt-2">
      <h2 className="settings-small-label mb-2 px-1 text-ink">{botSettingsWord("role")}</h2>
      <div role="radiogroup" aria-label={botSettingsWord("roleFor", { name: bot.name })} className="bot-role-grid">
        {option("chief", botSettingsWord("chiefDetail"), chiefNoteId)}
        {option("leader", botSettingsWord("leaderDetail"), leaderNoteId)}
        {option("member", botSettingsWord("memberDetail"))}
        {option("individual", botSettingsWord("individualDetail"))}
      </div>

      {chiefHolder && <p id={chiefNoteId} className="mt-2 px-1 text-[12.5px] text-ink-secondary">
        {`${chiefHolder.name} is Chief of Staff today. Choosing this hands the role over; ${chiefHolder.name} ${
          holderStaysLeader ? "stays on as a team leader" : "stays on as a team member"
        }.`}
      </p>}
      {leadHolder && <p id={leaderNoteId} className="mt-2 px-1 text-[12.5px] text-ink-secondary">
        {`${leadHolder.name} leads ${teamName} today. Choosing this hands the role over.`}
      </p>}

      {leadershipBlocked && (
        <div className="mt-3 text-[12.5px] leading-relaxed text-ink-secondary">
          Choose a Claude or ACP engine to let {bot.name} lead. Leading means contacting other bots, and its
          current engine cannot.
        </div>
      )}
      {!canCoordinate && (role === "chief" || role === "leader") && (
        <div className="mt-3 text-[12.5px] leading-relaxed text-warning">
          {bot.name} still holds this role, but its current engine cannot contact teammates. Choose a Claude or
          ACP engine to restore coordination.
        </div>
      )}
    </div>
  );
}
