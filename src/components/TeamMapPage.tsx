import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, BookOpen, Brain, Crown, Link2, RefreshCw, Route, UserRound, Users } from "lucide-react";

import { BotAvatar } from "./Avatar";
import { api, formatTime, useStore, type Bot } from "@/state/store";
import { normalizeState } from "@/lib/mascot";
import {
  EMPTY_TEAM_MAP_SNAPSHOT,
  buildTeamMapEdges,
  buildTeamMapOrg,
  teamMapStatus,
  type TeamMapEdge,
  type TeamMapSection,
  type TeamMapSnapshot,
} from "@/lib/team-map";
import { BOT_ROLE_TITLE, botRole } from "@/lib/bot-role";
import { cn } from "@/lib/cn";
import { MemorySettings } from "./MemorySettings";
import { sharedIntoTeam, sharedRowLabel } from "@/lib/shared-teams";
import { SectionContextDialog } from "./SectionContextDialog";
import { OpenBotListButton } from "./OpenBotListButton";
import { Badge, Dot, type Tone } from "./ui/Badge";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { Button, IconButton, useButtonAction } from "./ui/Button";
import { Card } from "./ui/Card";
import { Chip } from "./ui/Chip";
import { Notice, QuietLine } from "./ui/Notice";
import { PageArea, Tiles } from "./ui/PageArea";
import { Lead, Row, Rows } from "./ui/Row";
import { Skeleton } from "./ui/Skeleton";
import { catalogModelLabel } from "../../shared/catalog-model-label";
import { useKnownModels } from "@/lib/use-known-models";
import { useWindowDrag } from "@/hooks/use-window-drag";

const STATUS_TONE: Record<string, Tone> = { Ready: "ok", Working: "accent", "Waiting for you": "warn", "No signal": "bad" };

const ROLE_ICON = { chief: Crown, leader: Users, individual: UserRound } as const;

function BotNode({ bot }: { bot: Bot }) {
  const { dispatch } = useStore();
  const status = teamMapStatus(bot);
  const role = botRole(bot);
  const chief = role === "chief";
  const does = bot.title || catalogModelLabel(bot.modelSelection.model);
  return (
    <Row
      // BotAvatar, not the bare mascot: the org chart shows the same
      // uploaded image and chosen shape as every other bot surface.
      lead={<BotAvatar bot={bot} state={normalizeState(bot.mascotExpression) ?? "idle"} size={28} motion="none" motionKey={0} animated={false} />}
      title={<span className="flex min-w-0 items-center gap-2 @max-[340px]/lk-page:flex-col @max-[340px]/lk-page:items-start @max-[340px]/lk-page:gap-0.5"><span className="max-w-full truncate">{bot.name}</span>{role !== "member" && <Badge tone={chief ? "accent" : undefined} icon={ROLE_ICON[role]}>{BOT_ROLE_TITLE[role]}</Badge>}</span>}
      meta={chief ? ["Leads the whole team", does !== BOT_ROLE_TITLE.chief && does].filter(Boolean).join(" · ") : does}
      trail={<Badge tone={STATUS_TONE[status.label]}>{status.label}</Badge>}
      onOpen={() => dispatch({ type: "select", id: bot.id })}
    />
  );
}

function EdgeRow({ edge, bots }: { edge: TeamMapEdge; bots: Bot[] }) {
  const { dispatch } = useStore();
  const source = bots.find((bot) => bot.id === edge.sourceBotId);
  const target = bots.find((bot) => bot.id === edge.targetBotId);
  if (!source || !target) return null;
  return (
    <Row
      lead={<BotAvatar bot={source} state="idle" size={28} motion="none" motionKey={0} animated={false} />}
      title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{source.name}</span><ArrowRight aria-label="to" className="lk-ico lk-flip text-ink-secondary" /><span className="truncate">{target.name}</span></span>}
      meta={edge.reason}
      trail={edge.state === "running" ? <Badge tone="accent">Running</Badge> : edge.state === "queued" ? <Badge tone="warn">Queued</Badge> : edge.lastAt ? formatTime(edge.lastAt) : "Connected"}
      onOpen={() => dispatch({ type: "select", id: edge.groupId ?? target.id })}
    />
  );
}

/** One team: its leader on top, its members beneath. A team with
 * no leader says so — the Chief's prompt says the same sentence, and the two
 * must not disagree. */
function TeamCard({
  section,
  shared = [],
  onEditContext,
}: {
  section: TeamMapSection<Bot>;
  /** Bots from other teams shared with this one: under a dashed line (SPEC-X 13.2). */
  shared?: Array<{ bot: Bot; from: string }>;
  onEditContext: () => void;
}) {
  const { dispatch } = useStore();
  const leaderless = section.chiefs.length === 0 && section.members.length > 0;
  return (
    <Card
      title={section.name}
      count={section.chiefs.length + section.members.length}
      className="[&_.lk-card-aside]:min-w-13 [&_.lk-card-aside]:flex-1"
      aside={
        <>
          <span className="lk-meta min-w-0 flex-1 truncate">{leaderless && "No team leader yet"}</span>
          <IconButton icon={BookOpen} name={`Edit ${section.name} team instructions`} onClick={onEditContext} />
        </>
      }
    >
      <Rows>{[...section.chiefs, ...section.members].map((bot) => <BotNode key={bot.id} bot={bot} />)}</Rows>
      {shared.length > 0 && (
        <div className="border-t border-dashed border-accent/50 px-2 py-2" data-team-map-shared={section.name}>
          <Rows>{shared.map(({ bot, from }) => <Row key={bot.id} lead={<Lead icon={Link2} />} title={sharedRowLabel(bot.name, from)} onOpen={() => dispatch({ type: "select", id: bot.id })} />)}</Rows>
        </div>
      )}
    </Card>
  );
}

export function TeamMapPage() {
  useKnownModels();
  const windowDrag = useWindowDrag();
  const { state, dispatch } = useStore();
  const [snapshot, setSnapshot] = useState<TeamMapSnapshot>(EMPTY_TEAM_MAP_SNAPSHOT);
  /** The last read worked: only then is the page "Live", and only after a read can it say there are no hand-offs. */
  const [read, setRead] = useState<"none" | "ok" | "failed">("none");
  const [error, setError] = useState<string | null>(null);
  const [contextEditor, setContextEditor] = useState<{ section: string; label: string } | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(Boolean(state.teamMapMemoryOpen));
  const bots = useMemo(() => state.bots.filter((bot) => !bot.hidden), [state.bots]);
  const org = useMemo(() => buildTeamMapOrg(bots), [bots]);
  const edges = useMemo(() => buildTeamMapEdges(bots, snapshot), [bots, snapshot]);
  const [everRead, setEverRead] = useState(false);

  const load = useCallback(async () => {
    try {
      setSnapshot(await api("/api/team-map"));
      setError(null);
      setRead("ok");
      setEverRead(true);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
      setRead("failed");
      throw requestError;
    }
  }, []);
  const refresh = useButtonAction(load, { working: "Refreshing", done: "Refreshed" });

  useEffect(() => {
    const quiet = () => { load().catch(() => { /* load has put the failure on the page already */ }); };
    quiet();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") quiet();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const working = bots.filter((bot) => bot.busy || bot.activity === "working").length;
  const waiting = bots.filter((bot) => bot.activity === "waiting-on-you").length;

  const branches = [
    ...org.teams.map((section) => (
      <TeamCard
        key={section.key || "__general__"}
        section={section}
        shared={sharedIntoTeam(bots, section.key)}
        onEditContext={() => setContextEditor({ section: section.key, label: section.name })}
      />
    )),
    ...(org.individuals.length
      ? [
          <Card key="__individuals__" title="Individual assistants" count={org.individuals.length}>
            <p className="lk-meta px-4 pb-2">No team leader; each one reports to the Chief of Staff directly.</p>
            <Rows>{org.individuals.map((bot) => <BotNode key={bot.id} bot={bot} />)}</Rows>
          </Card>,
        ]
      : []),
  ];

  return (
    <main aria-labelledby="team-map-title" className={cn(BOX_FRAME, "min-w-0 flex-1 bg-app text-ink")}>
      <BoxHead {...windowDrag} className="pt-[calc(1.25rem+env(safe-area-inset-top))] [&_.lk-wrap]:pt-0">
        <PageArea head>
          <div className="lk-page-head">
            {/* Phones only, on the title's row (OpenBotListButton.tsx). */}
            <span className="empty:hidden [&>button]:min-h-11 [&>button]:min-w-11 [&>button]:px-[13px] md:hidden"><OpenBotListButton /></span>
            <div className="flex min-w-0 flex-1 items-center gap-2 @max-[520px]/lk-page:basis-[60%]">
              <Users aria-hidden="true" className="size-5 shrink-0 @max-[520px]/lk-page:hidden" />
              <h1 id="team-map-title" className="lk-page-title flex-initial truncate">Team map</h1>
              {read === "ok" && <Badge tone="ok">Live</Badge>}
            </div>
            <div className="lk-page-acts">
              <Button icon={Brain} aria-expanded={memoryOpen} onClick={() => setMemoryOpen(open => !open)}>{memoryOpen ? "Close memory" : "Manage memory"}</Button>
              <IconButton icon={RefreshCw} name="Refresh team map" action={refresh} />
            </div>
          </div>
        </PageArea>
      </BoxHead>

      <BoxBody className="[&>.lk-page>.lk-wrap]:pt-1">
        <PageArea>
          {read === "failed" && error && (
            <Notice tone="bad" title="Could not read the team map." text={everRead ? "This is what Murage read last." : undefined} action={<Button action={refresh}>Try again</Button>}>
              {/* 44 px for a finger with the line drawn where it was: the padding is taken back by the margins. */}
              <details className="lk-meta mt-1"><summary className="relative -mb-3 -mt-2 w-fit cursor-pointer pb-4 pt-3">Details</summary><p className="mt-3 break-words">{error}</p></details>
            </Notice>
          )}
          {memoryOpen && <div className="max-w-3xl"><MemorySettings /></div>}
          {/* A number is a fact only once the roster has answered. */}
          {state.hydrated && bots.length > 0 && (
            <div className="lk-chips">
              <Fact dot="plain">{bots.length === 1 ? "1 bot" : `${bots.length} bots`}</Fact>
              {waiting > 0 && <Chip dot="warn" onClick={() => dispatch({ type: "showNeedsYou" })}>{`${waiting} waiting on you`}</Chip>}
              <Fact dot={working > 0 ? "accent" : "plain"}>{working > 0 ? `${working} working` : "None working"}</Fact>
            </div>
          )}

          {/* The chart, drawn as one. The Chief sits above everything, and the
              two branches under it — teams with their leaders, and the
              individual assistants who have no leader at all — share one grid
              under that card. */}
          <section aria-label="Org chart" className="lk-stack">
            {!state.hydrated && bots.length === 0 && <Skeleton shape="tiles" count={3} label="Loading your team" />}
            {org.chief && <Card className="border-accent/45"><Rows><BotNode bot={org.chief} /></Rows></Card>}
            {/* H105: no Chief is a fact only once the roster has answered */}
            {!org.chief && state.hydrated && (
              <Notice icon={Crown} title="No Chief of Staff yet." text="Open an agent's profile, set its Role to Chief of Staff, and it takes the top of this chart; team leaders and individual assistants report to it." />
            )}
            {/* As many teams side by side as fit, and the ones there are fill the row. */}
            {branches.length > 0 && <div className="[&>.lk-tiles]:grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))]"><Tiles>{branches}</Tiles></div>}
          </section>

          {edges.length > 0 ? (
            <Card title="Bot handoffs" aside={<span className="lk-meta">Running and queued first</span>}>
              <Rows>{edges.slice(0, 12).map((edge) => <EdgeRow key={`${edge.sourceBotId}:${edge.targetBotId}`} edge={edge} bots={bots} />)}</Rows>
            </Card>
          ) : read === "ok" && state.hydrated && (
            <QuietLine icon={Route}>{`No hand-offs yet. Ask ${org.chief?.name ?? "a Chief of Staff"} to delegate a task and it shows here, live.`}</QuietLine>
          )}
        </PageArea>
      </BoxBody>
      {contextEditor && (
        <SectionContextDialog
          section={contextEditor.section}
          label={contextEditor.label}
          onClose={() => setContextEditor(null)}
        />
      )}
    </main>
  );
}

/** A number drawn as a chip that opens nothing, so it is not a button. */
function Fact({ dot, children }: { dot: Tone | "plain"; children: string }) {
  return <span className="lk-chip pointer-events-none"><Dot tone={dot === "plain" ? undefined : dot} />{children}</span>;
}
