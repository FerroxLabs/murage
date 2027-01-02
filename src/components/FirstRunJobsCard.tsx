// STEPS FOUR AND FIVE, RENDERED.
//
// The behaviour of both was already built, tested and shipped as pure
// modules: `src/lib/first-run-jobs.ts` decides what each job still needs and
// where pressing it goes, `src/lib/first-run-flow.ts` reads what the person
// typed and assembles every result screen out of it. NOTHING RENDERED EITHER
// OF THEM. `firstRunCardBody` had no case for `jobs` or `do-it`, both fell to
// `default: return null`, and `FirstRunCard` returns null on a null body, so
// the last two steps of the flow drew literally nothing. Not a blank card:
// nothing. This file is the renderer half.
//
// THE SPLIT IN HERE IS THE SAME ONE THAT MADE THE MODULES TESTABLE. Every
// screen is a presentational component that takes the module's own output and
// renders it, and they are exported, so a test can put every machine and every
// possible input through the real components without a server, a clock or a
// DOM. The two stateful cards below hold nothing but where the person is and
// what they typed.
//
import FluxWordmark from "./FluxWordmark";
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";

import {
  confirmedConnectLabel,
  connectApp,
  connectAppStatusForLabel,
  connectLabelTaken,
  firstFreeConnectLabel,
  readConnectAppStatus,
  type ConfirmedConnectLabel,
  type ConnectAppAccount,
} from "@/lib/connect-app";
import { ConnectLabelForm } from "./ConnectLabelForm";
import { languageCode, t } from "@/lib/i18n";
import { sortLanguage } from "@/lib/first-run-sort";
import { ChatComposer } from "@/lib/composer-focus";
import type { PressedStart } from "@/state/send-delivery";
import { heldForgetStamp } from "@/lib/forget-stamp";
import { settingsCover } from "@/lib/settings-frame";
import { canSignInHere, cloudChatSignedIn, fluxConfigured } from "@/lib/cloud-signin-status";
import { fuigoTapRequest } from "./engine/UseFuigoInstead";
import { draftKey, draftFingerprint, isDraftHeld, readComposerDraft, subscribeDraft, subscribeDraftHeld, useComposerDraft } from "@/lib/drafts";
import { signInForJob, fluxSigninBridge, cancelFluxSignin } from "@/lib/flux-signin";
import { RoutinePayer, pressAsShown, routinePayer, usePayerWords } from "./RoutinePayer";
import { EngineSignInButton, secondaryButton } from "./EngineSignInButton";
import { BrowserSignInDialog, browserSignInHere, offerShownHere, runOfferSignIn, type BrowserSignInTarget } from "./cloud/BotSignInOffer";
import { opensPurchasePages } from "@/lib/native-shell";
import { FIRST_RUN_COPY, firstRunAddress, setUpJobsLabel } from "@/lib/first-run-copy";
import { inTableOrder, jobTitle, setPendingLocal, writePendingJobs } from "@/lib/first-run-pending";
import { usePendingJobs } from "./today/use-pending-jobs";
import { enableFirstRunReview, firstRunReview, installFirstRunCrew } from "@/lib/first-run-crew";
import { localPickerModel } from "../../shared/local-models";
import {
  briefRoutineRequest,
  businessResult,
  dayResult,
  escapeHatchScreen,
  finishFirstRunJob,
  firstRunInputScreen,
  firstRunStage,
  morningOffer,
  notesResult,
  parseLines,
  workingLines,
  type FirstRunBusinessResult,
  type FirstRunCrewReading,
  type FirstRunDayResult,
  type FirstRunFlowStage,
  type FirstRunInputScreen,
  type FirstRunItem,
  type FirstRunMorningOffer,
  type FirstRunNotesResult,
} from "@/lib/first-run-flow";
import {
  FIRST_RUN_JOB_IDS,
  FIRST_RUN_JOB_SHAPES,
  afterConnect,
  chiefLead,
  chiefQuestion,
  chiefStatusLine,
  firstRunConnectScreen,
  firstRunJobRows,
  firstRunJobWorld,
  firstRunSearchRouting,
  typedMayShowWorking,
  typedReply,
  type FirstRunConnectScreen,
  type FirstRunJobId,
  type FirstRunJobNeed,
  type FirstRunJobRow,
  type FirstRunJobWorld,
  type FirstRunSearchRouting,
} from "@/lib/first-run-jobs";
import { FLUX_KEY_NOT_A_KEY, FLUX_KEY_REJECTED, fluxAtOpen, fluxBridge, currentFluxKey, readFluxStatus, saveAndProveFluxKey } from "@/lib/flux-key-paste";
import { afterPaint, startFirstRunTiming } from "@/lib/first-run-timing";
import type { LocaleKey } from "@/locales";
import { localPlace } from "@/lib/provider-model-picker";
import { occurrenceWords, scheduleWords } from "@/lib/routine-sheet-model";
import type { Routine } from "@/lib/routines";
import { routinesReply } from "@/state/hydrate-bodies";
import { FirstRunWorking } from "./FirstRunWorking";
import { useDesktopSurface } from "@/lib/use-surface";
import { isCloudHome } from "@/lib/cloud-workspace";
import { cloudBookmarkLine, cloudJobCopy, cloudJobRows } from "@/lib/first-run-cloud";
import { api, useStore, type Bot } from "@/state/store";
import type { SetupJobApp, SetupView } from "../../shared/setup";
import {
  FIRST_RUN_CHIP,
  FIRST_RUN_FOCUS,
  FIRST_RUN_PRIMARY,
  FIRST_RUN_QUIET,
  FirstRunBubble,
  FirstRunFailure,
  FirstRunLine,
  FirstRunNote,
  answerSetupStep,
  createSetupRoutine,
  failureText,
  FirstRunPayerFix,
  payerRefused,
  forgetSetupView,
  openOutside,
  reopenSetupStep,
  useSetupView,
} from "./FirstRunChrome";
import { FirstRunFluxConnect } from "./FirstRunFluxCard";
import { FLUX_SIGNUP_URL } from "./FluxRouterConnection";

/** What the Chief says it is doing the moment a job is picked. */
export const JOB_PRESS_WORDS = {
  brief: "firstRun.press.brief",
  day: "firstRun.press.day",
  notes: "firstRun.press.notes",
  research: "firstRun.press.research",
  business: "firstRun.press.business",
} as const satisfies Record<FirstRunJobId, LocaleKey>;

const jobsCopy = FIRST_RUN_COPY.chat.jobs;
const flowCopy = FIRST_RUN_COPY.flow["do-it"];
const appsCopy = FIRST_RUN_COPY.apps.apps;

// ── what the two cards need to know about this machine ─────────────────

/**
 * The world the job rules read, built from the live view and from how a web
 * search would leave this computer.
 *
 * `/api/config` is read once. Until it answers, the routing is the DEFAULT
 * route rather than a guess: `firstRunSearchRouting(undefined)` is
 * `anonymous`, which is the route an unconfigured machine really takes, and
 * `researchNote` says nothing at all on it. So a slow config read costs a
 * sentence that would not have been shown anyway, rather than showing one
 * about an account the person may not have.
 */
export function useFirstRunWorld(view: SetupView | null): FirstRunJobWorld | null {
  const [search, setSearch] = useState<FirstRunSearchRouting | null>(null);
  useEffect(() => {
    let live = true;
    void api("/api/config")
      .then((config) => {
        if (live) setSearch(firstRunSearchRouting(config?.webSearch));
      })
      // A config this card could not read is not a reason to say anything
      // about somebody's search account.
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => (view ? firstRunJobWorld(view, search ?? "anonymous", isCloudHome() ? cloudJobRows() : undefined) : null), [view, search]);
}

/** The job the person chose, read back off the step that recorded it. A note
 *  from an older build, or from a job that no longer exists, reads as no
 *  choice rather than throwing its way into the card. */
export function chosenJob(view: SetupView | null): FirstRunJobId | null {
  const note = (view?.steps.find((step) => step.id === "chat")?.note ?? "").trim();
  return (FIRST_RUN_JOB_IDS as readonly string[]).includes(note) ? (note as FirstRunJobId) : null;
}

/**
 * "OR JUST TELL ME WHAT YOU NEED", CARRIED BETWEEN TWO MESSAGES.
 *
 * The escape hatch goes STRAIGHT to the notes box, past the connect screen,
 * which is the one place in this flow that deliberately skips a gate. The
 * jobs card and the do-it card are two separate messages in the transcript
 * and two separate components, so the fact has to live somewhere they can
 * both see.
 *
 * Session-scoped on purpose, and never persisted: it is a thing that happened
 * in this conversation, in this window, like the typed text beside it. A
 * restart puts the person back at the jobs, which is exactly what §8 asks for.
 */
let escaped = false;
export function takeEscapeHatch(): void {
  escaped = true;
}
export function tookEscapeHatch(): boolean {
  return escaped;
}
export function forgetEscapeHatch(): void {
  escaped = false;
}

// ── step four: what can I take off your plate ──────────────────────────

/**
 * A row as this card draws it. The tag and the note are the two things that
 * need the machine, so both are nullable, and on a view that has not arrived
 * they are simply absent rather than guessed at.
 */
type JobRowView = Pick<FirstRunJobRow, "id" | "title" | "sub" | "note" | "recommended"> & {
  tag: FirstRunJobRow["tag"] | null;
};

/**
 * THE FIVE JOBS BEFORE THE MACHINE IS KNOWN.
 *
 * The question, the titles and what each job is are true on every computer,
 * so they are shown. The TAG is not: "ready now" on a machine nobody has
 * looked at is exactly the small lie this release exists to delete, so the
 * rows arrive untagged and unpressable and fill in the moment the view lands.
 * `readSetupView` retries a failed read, so "the moment" really arrives.
 */
const unknownRows = (cloud: boolean): readonly JobRowView[] => jobsCopy.rows.map((row, index) => ({
  id: row.id,
  ...(cloud ? cloudJobCopy(row.id) : { title: row.title, sub: row.sub }),
  recommended: index === 0 ? jobsCopy.tags.recommended : "",
  tag: null,
  note: null,
}));
const UNKNOWN_ROWS = unknownRows(false);
const UNKNOWN_CLOUD_ROWS = unknownRows(true);

function checkingEngine(view: SetupView | null, selection?: Bot["modelSelection"]) {
  return !isCloudHome() && !!selection && !selection.connectionId && !!view?.pendingAgents?.includes(selection.instanceId);
}

/**
 * THE CHIEF'S OWN SCREEN.
 *
 * One question, five answers, and every row says live what it is still
 * waiting on. The tags are recomputed on every render from the view, so a
 * person who comes back from a browser window with Gmail connected sees it
 * immediately without pressing anything.
 *
 * A view that has not arrived yet still gets the question and the five rows,
 * because those are true on every machine. What it does NOT get is a tag or a
 * pressable row: "ready now" on a machine nobody has looked at is the exact
 * small lie this release exists to delete.
 */
export function FirstRunJobsCard({ settled, bot }: { settled: boolean; bot?: Bot | null }) {
  const { view } = useSetupView();
  const { state: { instances } } = useStore();
  const world = useFirstRunWorld(view);
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const [acted, setActed] = useState(false);
  /**
   * THE JOB THAT WAS PRESSED, FROM THE PRESS UNTIL THE NEXT CARD TAKES OVER.
   *
   * Picking "Brief me every morning" used to change nothing visible for as
   * long as the answer took, and on Cloud that was seconds. Set in the click
   * handler, so the row and the Chief working show in the same render as the
   * press. It outlives the request on purpose: the do-it card arrives when
   * the server settles this one, and the gap between the two is still the
   * Chief working, not a pause.
   */
  const [picked, setPicked] = useState<FirstRunJobId | "">("");
  /** The ticks. Only the brief comes ticked (FIRSTRUN-1019 1.12); every ticked job gets set up. */
  const [pick, setPick] = useState<ReadonlySet<FirstRunJobId>>(() => new Set<FirstRunJobId>(["brief"]));
  const toggle = (id: FirstRunJobId) => setPick((before) => {
    const next = new Set(before);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  useEffect(() => {
    if (settled) setPicked("");
  }, [settled]);
  /**
   * `acted` COVERS THE GAP BETWEEN THE PRESS AND THE SERVER, AND NOTHING MORE.
   *
   * THE DEFECT. It was written true when a job was chosen and never written
   * false, so `done` was a ONE-WAY LATCH and every row below stayed
   * `disabled` for the life of the card. That is release block #2 again, one
   * layer down: the server's own latch was fixed by giving the plan an
   * `unsettle` list, and this copy of it sits in component state where
   * `unsettle` cannot reach. The owner hit it on a clean install — the card
   * reported `settled: false`, the checklist reported `chat.done: false`,
   * both were telling the truth, and the rows still did nothing. No request
   * was made, so there was nothing in the log to find either.
   *
   * The server is the authority on whether the question is still open, and it
   * says so by unsettling this card. So when it does, the local latch goes
   * with it. `answerSetupStep` drops the cached view, so `settled` turns true
   * within one read of the press and this never re-opens a card that was
   * genuinely answered.
   */
  useEffect(() => {
    if (!settled) setActed(false);
  }, [settled]);
  const done = acted || settled;

  const choose = async (id: FirstRunJobId, viaEscape: boolean) => {
    if (busy || done) return;
    setBusy(id);
    setPicked(id);
    setFailure("");
    const timing = startFirstRunTiming(`job ${id}`);
    try {
      if (viaEscape) takeEscapeHatch();
      else forgetEscapeHatch();
      // The picked row and the Chief working are painted before anything leaves.
      await afterPaint();
      await answerSetupStep("chat", id, timing);
      setActed(true);
    } catch (cause) {
      forgetEscapeHatch();
      setPicked("");
      setFailure(failureText(cause, flowCopy.failure));
    } finally {
      timing.done();
      setBusy("");
    }
  };

  /**
   * "SET UP THESE n". The first ticked job, in table order, runs now and is answered exactly as before
   * (`answerSetupStep("chat", id)`), so the `chat` note stays ONE job id for every shipped reader (guard 4). The rest are
   * written to the queue first, so they survive a restart, and start by themselves one after another (ruling 4).
   */
  const commit = async () => {
    if (busy || done) return;
    const ticked = inTableOrder(pick);
    if (ticked.length === 0) return;
    const [first, ...rest] = ticked;
    setBusy(first);
    setPicked(first);
    setFailure("");
    const timing = startFirstRunTiming(`job ${first}`);
    try {
      forgetEscapeHatch();
      await afterPaint();
      setPendingLocal(await writePendingJobs(api, rest));
      await answerSetupStep("chat", first, timing);
      setActed(true);
    } catch (cause) {
      setPicked("");
      setFailure(failureText(cause, flowCopy.failure));
    } finally {
      timing.done();
      setBusy("");
    }
  };

  const rows: readonly JobRowView[] | null = world ? firstRunJobRows(world) : null;
  // On a Cloud home in a browser: how to get back in. Null everywhere else.
  const bookmark = isCloudHome() ? cloudBookmarkLine() : null;
  // ChatView has already applied this thread's pin. A connection can reuse an engine's model id.
  const selection = bot?.modelSelection;
  const engine = selection?.model && !selection.connectionId && view?.agents.some(agent => agent.id === selection.instanceId)
    ? instances.find(row => row.instanceId === selection.instanceId) : undefined;
  const option = engine?.models.options.find(row => row.id === selection?.model);
  const model = option && (localPickerModel(option.id)?.model ?? option.label);
  const refused = view?.signedOutAgents.some(agent => agent.id === selection?.instanceId);
  const checking = checkingEngine(view, selection);
  const lead = world && !checking ? chiefLead(world) : jobsCopy.lead;
  const statusLine = checking ? t("jobConnect.check")
    : world && !(refused && world.fluxReady) ? chiefStatusLine(world, engine?.displayName, model) : "";

  return (
    <FirstRunBubble>
      {statusLine && <FirstRunLine quiet>{statusLine}</FirstRunLine>}
      {/* WHAT THE CHIEF CALLS SOMEBODY WHO SKIPPED THE NAME.
          THE DEFECT. This passed `view.ownerName` straight through, and a
          skipped hello leaves that "", so the one sentence the approved flow
          gives the word "there" to asked a bare "What can I take off your
          plate?" instead. `firstRunAddress` is the render fallback that word
          was written as: it fills this sentence and writes nothing, because
          storing "there" on the owner profile would put a word the person
          never typed into what every other surface reads, and would make the
          greeting say "Good to meet you, there." */}
      <div className="mt-2 text-[17px] font-semibold text-ink">{chiefQuestion(firstRunAddress(view?.ownerName))}</div>
      <FirstRunLine>{lead}</FirstRunLine>

      {lead === jobsCopy.leadNoBrain && <FirstRunLine quiet>{jobsCopy.waiting}</FirstRunLine>}
      <ul className="mt-3 grid gap-2">
        {(rows ?? (world === null && isCloudHome() ? UNKNOWN_CLOUD_ROWS : UNKNOWN_ROWS)).map((row, index) => {
          const on = pick.has(row.id);
          return (
            <li key={row.id}>
              <label
                data-state={picked === row.id ? "picked" : undefined}
                className={`flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left ${
                  on ? "border-accent bg-accent/10" : index === 0 ? "border-accent/60 bg-inset" : "border-hairline/40 bg-inset"
                } ${done ? "opacity-60" : ""}`}
              >
                <span className="flex min-w-0 items-start gap-3">
                  <input
                    type="checkbox"
                    className={`mt-1 size-4 shrink-0 accent-accent ${FIRST_RUN_FOCUS}`}
                    checked={on}
                    disabled={done || !rows || Boolean(busy)}
                    onChange={() => toggle(row.id)}
                  />
                  <span className="min-w-0">
                    <span className="block text-[14px] font-medium text-ink">
                      {row.title}
                      {row.recommended && (
                        <span className="ml-2 rounded-full border border-accent/60 px-2 py-0.5 align-middle text-[11.5px] font-medium text-accent">
                          {row.recommended}
                        </span>
                      )}
                    </span>
                    <span className="block text-[12.5px] leading-relaxed text-ink-secondary">{row.sub}</span>
                  </span>
                </span>
                {!checking && row.tag && (
                  <span
                    className={`shrink-0 text-[12.5px] ${
                      row.tag.tone === "ready" ? "text-success" : row.tag.tone === "accent" ? "text-accent" : "text-ink-secondary"
                    }`}
                  >
                    {row.tag.text}
                  </span>
                )}
              </label>
              {row.note && <p className="mt-1 px-3 text-[12.5px] text-ink-secondary">{row.note}</p>}
            </li>
          );
        })}
      </ul>
      {!done && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={pick.size === 0 || !rows || Boolean(busy)}
            onClick={() => void commit()}
            className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}
          >
            {setUpJobsLabel(pick.size)}
          </button>
          <button
            type="button"
            disabled={!rows || Boolean(busy)}
            onClick={() => setPick(new Set<FirstRunJobId>(FIRST_RUN_JOB_IDS))}
            className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}
          >
            {jobsCopy.tickAll}
          </button>
        </div>
      )}
      {done && acted && pick.size > 0 && (
        <FirstRunLine quiet>{`${jobsCopy.settledPrefix} ${inTableOrder(pick).map(jobTitle).join(", ")}`}</FirstRunLine>
      )}

      {picked && !settled && <FirstRunWorking bot={bot} words={t(JOB_PRESS_WORDS[picked])} />}
      {!done && !picked && (
        <button
          type="button"
          disabled={!rows || Boolean(busy)}
          onClick={() => void choose("notes", true)}
          className={`mt-2 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}
        >
          {jobsCopy.escape}
        </button>
      )}
      <FirstRunFailure message={failure} />
      {bookmark && <FirstRunLine quiet>{bookmark}</FirstRunLine>}
    </FirstRunBubble>
  );
}

// ── step five: the screens, each one taking the module's own answer ────

/** A quiet eyebrow over a block, which is how every result screen separates
 *  its parts without a second heading. */
function Eyebrow({ children }: { children: ReactNode }) {
  return <div className="mt-3 text-[12px] font-semibold uppercase tracking-[0.14em] text-ink-secondary">{children}</div>;
}

/** Who runs the sign-in page for an app, for the unfinished line. Both
 *  first-run apps are Google's (SETUP_JOB_APPS). */
export function connectProvider(need: FirstRunJobNeed): string {
  return need === "gmail" || need === "googlecalendar" ? "Google" : need;
}

export function FirstRunConnectView({
  screen,
  busy,
  failure,
  desktop,
  labelling = "",
  labelInitial,
  takenLabel,
  onConnect,
  onConfirmLabel = () => {},
  onCancelLabel = () => {},
  onSkipToInput,
  onElsewhere,
  unfinished = "",
  onRetry = () => {},
  onOtherAccount = () => {},
  parked = false,
  onNotNow,
}: {
  screen: FirstRunConnectScreen;
  busy: FirstRunJobNeed | "";
  failure: string;
  desktop: boolean | undefined;
  /** The app whose label form is open, or "". Connect signs in at once under
   *  the first free label; the form opens for a label that is taken, and for
   *  Use a different account. */
  labelling?: FirstRunJobNeed | "";
  /** The label the open form fills in: the first one no account on that app
   *  holds yet. Defaults to the first free label with no accounts known. */
  labelInitial?: string;
  /** A label the server refused as in use, said on the open form. */
  takenLabel?: string;
  onConnect: (need: FirstRunJobNeed) => void;
  onConfirmLabel?: (need: FirstRunJobNeed, alias: ConfirmedConnectLabel) => void;
  onCancelLabel?: () => void;
  onSkipToInput: () => void;
  onElsewhere: () => void;
  /** UX-L6A part 2 (R1-34): the app whose sign-in came back unfinished
   *  (window closed, Google refused, or the wait ran out), or "". */
  unfinished?: FirstRunJobNeed | "";
  onRetry?: (need: FirstRunJobNeed) => void;
  onOtherAccount?: (need: FirstRunJobNeed) => void;
  /** "Not now" was pressed: the job waits on this screen. */
  parked?: boolean;
  /** Absent: no "Not now" (a phone, or nothing but Flux to connect). */
  onNotNow?: () => void;
}) {
  const apps = screen.rows.filter((row) => row.need !== "flux").map((row) => row.bold);
  const firstApp = apps.length > 0;
  return (
    <FirstRunBubble>
      <FirstRunLine>{screen.lead}</FirstRunLine>
      <div className="mt-2 text-[15px] font-semibold text-ink">{screen.heading}</div>
      {screen.appsUnreadable && <FirstRunLine quiet>{screen.unreadable}</FirstRunLine>}

      <ul className="mt-3 grid gap-2">
        {screen.rows.map((row) => (
          <li key={row.need} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-inset px-3 py-2">
            <span className="min-w-0">
              <span className="block text-[14px] text-ink">{row.need === "flux" ? <FluxWordmark height={18} /> : row.bold}</span>
              <span className="block text-[12.5px] leading-relaxed text-ink-secondary">{row.small}</span>
            </span>
            {/* The key is pasted in here; an app sign-in happens in a browser
                window this machine has to be able to open. Never a button
                that cannot work: a phone is told where the switch is. */}
            {labelling === row.need && row.need !== "flux" && desktop === true ? (
              // The label form, filled in: confirming it is the one press
              // that opens the sign-in.
              <ConnectLabelForm
                id={row.need}
                service={row.bold}
                initial={labelInitial ?? firstFreeConnectLabel(undefined)}
                takenLabel={takenLabel}
                busy={Boolean(busy)}
                onConfirm={(alias) => onConfirmLabel(row.need, alias)}
                onCancel={onCancelLabel}
              />
            ) : unfinished === row.need && desktop === true ? (
              // R1-34: said on the row, with both ways forward. Never a
              // failure announced while the sign-in might still be going:
              // connectApp only hands back unfinished after its wait ends.
              <span className="flex flex-wrap items-center gap-2" data-connect-unfinished={row.need}>
                <span role="status" className="text-[12.5px] text-ink-secondary">{t("ux.l6a.connect.unfinished", { provider: connectProvider(row.need) })}</span>
                <button type="button" disabled={Boolean(busy)} onClick={() => onRetry(row.need)} className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS} shrink-0`}>
                  {t("ux.l6a.connect.again")}
                </button>
                <button type="button" disabled={Boolean(busy)} onClick={() => onOtherAccount(row.need)} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
                  {t("ux.l6a.connect.other")}
                </button>
              </span>
            ) : row.need === "flux" || desktop === true ? (
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => onConnect(row.need)}
                className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS} shrink-0`}
              >
                {busy === row.need ? appsCopy.connecting : (screen.connectLabel?.(row.need) ?? appsCopy.connect)}
              </button>
            ) : (
              <span className="text-[12.5px] text-ink-secondary">{appsCopy.desktopOnly}</span>
            )}
          </li>
        ))}
      </ul>

      <FirstRunFailure message={failure} />
      <div role="status">
        {parked && firstApp && <FirstRunLine quiet>{t("ux.l6a.connect.waiting", { app: new Intl.ListFormat(undefined, { style: "long", type: "disjunction" }).format(apps) })}</FirstRunLine>}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {onNotNow && !parked && firstApp && (
          <button type="button" disabled={Boolean(busy)} onClick={onNotNow} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
            {t("ux.l6a.connect.notNow")}
          </button>
        )}
        {screen.skipToInput && (
          <button type="button" disabled={Boolean(busy)} onClick={onSkipToInput} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
            {screen.skipToInput}
          </button>
        )}
        <button type="button" disabled={Boolean(busy)} onClick={onElsewhere} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {screen.elsewhere}
        </button>
      </div>
    </FirstRunBubble>
  );
}

/** THE BOX, AND THE PLACEHOLDER STAYS A PLACEHOLDER. An earlier version
 *  pre-filled the notes box with example text and it was caught in review:
 *  text in the box is the person's, always. */
export function FirstRunInputView({
  screen,
  allowEmpty,
  checking,
  value,
  busy,
  onChange,
  onGo,
  onElsewhere,
}: {
  screen: FirstRunInputScreen;
  allowEmpty?: boolean;
  checking?: boolean;
  value: string;
  busy: boolean;
  onChange: (next: string) => void;
  onGo: () => void;
  onElsewhere: () => void;
}) {
  return (
    <FirstRunBubble>
      <div className="text-[15px] font-semibold text-ink">{screen.heading}</div>
      <FirstRunLine>{screen.lead}</FirstRunLine>
      {screen.connectedLine && <FirstRunLine quiet>{screen.connectedLine}</FirstRunLine>}
      <label className="mt-3 block">
        <span className="sr-only">{screen.heading}</span>
        <textarea
          aria-label={screen.heading}
          rows={screen.rows}
          value={value}
          disabled={busy}
          placeholder={screen.placeholder}
          onChange={(event) => onChange(event.target.value)}
          className={`w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[14px] leading-relaxed text-ink ${FIRST_RUN_FOCUS}`}
        />
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy || checking || (!allowEmpty && !value.trim())} onClick={onGo} className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
          {checking ? t("jobConnect.check") : screen.go}
        </button>
        <button type="button" disabled={busy} onClick={onElsewhere} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {screen.elsewhere}
        </button>
      </div>
    </FirstRunBubble>
  );
}

/** The three counted lines, revealed in order. Every number in them came off
 *  what the person typed. */
export function FirstRunWorkingView({ lines, shown }: { lines: readonly string[]; shown: number }) {
  return (
    <FirstRunBubble>
      <div role="status">
        {lines.slice(0, Math.max(1, shown)).map((line, index) => (
          <p
            key={line}
            className={index === lines.length - 1 ? "mt-2 text-[15px] font-semibold text-ink" : "mt-2 text-[15px] text-ink-secondary"}
          >
            {line}
          </p>
        ))}
      </div>
    </FirstRunBubble>
  );
}

function ResultColumn({ column }: { column: FirstRunDayResult["fixed"] }) {
  return (
    <div className="min-w-0 flex-1 basis-48">
      <Eyebrow>{column.heading}</Eyebrow>
      {column.items.length === 0 ? (
        <p className="mt-1 text-[13px] text-ink-secondary">{column.empty}</p>
      ) : (
        <ul className="mt-1 grid gap-1">
          {column.items.map((item, index) => (
            <li key={index} className="text-[13.5px] text-ink">
              {item}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The review as it is now, for the words of its card: its own schedule, never the one that came with the crew. */
function reviewNow({ name, schedule, durationMinutes }: Routine) {
  const daily = schedule.type === "daily" ? schedule : { time: "", weekdays: [] };
  // The words of the offer name Monday, so they are only for a review that runs then.
  const monday = daily.weekdays.length === 1 && daily.weekdays[0] === 1;
  return { name, durationMinutes, time: daily.time, weekdays: daily.weekdays, other: monday ? undefined : { when: scheduleWords(schedule, Date.now()), label: t("ux.l5b.resume") } };
}

/** The brief that was already there when the offer was accepted: its own state, and Resume while it is paused. */
interface SavedBrief { line: string; onResume?: () => void }

function MorningOffer({ offer, busy, onMorning, payer, saved }: { offer: FirstRunMorningOffer; busy: boolean; onMorning: () => void; payer?: string; saved?: SavedBrief }) {
  const [declined, setDeclined] = useState(false);
  if (declined && !offer.taken) return null;
  return (
    <div className="mt-4 rounded-xl border border-hairline/50 bg-inset px-3 py-2.5">
      {!saved && !offer.taken && <>
        <div className="text-[14px] font-semibold text-ink">{t("routines.briefQuestion")}</div>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{offer.body}</p>
      </>}
      <RoutinePayer words={payer} />
      {saved ? <>
        <FirstRunNote>{saved.line}</FirstRunNote>
        {saved.onResume && <button type="button" disabled={busy || !payer} onClick={saved.onResume} className={`mt-2 ${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
          {t("ux.l5b.resume")}
        </button>}
      </> : offer.taken ? (
        <FirstRunNote>{offer.taken}</FirstRunNote>
      ) : (
        // One primary, on the right; "Not now" folds the offer away.
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <button type="button" disabled={busy} onClick={() => setDeclined(true)} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
            {offer.dismiss}
          </button>
          <button type="button" disabled={busy || !payer} onClick={onMorning} className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
            {busy ? offer.working : t("routines.briefYes")}
          </button>
        </div>
      )}
    </div>
  );
}

export function FirstRunDayResultView({
  result,
  busy,
  failure,
  onMorning,
  payer,
  saved,
  onAgain,
}: {
  result: FirstRunDayResult;
  busy: boolean;
  failure: string;
  onMorning: () => void;
  /** Whose account the morning routine runs on. */
  payer?: string;
  saved?: SavedBrief;
  onAgain: () => void;
}) {
  return (
    <FirstRunBubble>
      <div className="text-[17px] font-semibold text-ink">{result.header}</div>
      <FirstRunLine quiet>{result.provenance}</FirstRunLine>
      {/* Connected and NOT read, said out loud. Somebody who has just handed
          over Gmail and Calendar for this job will otherwise assume the
          screen under it came out of them. */}
      {result.unread && <FirstRunLine quiet>{result.unread}</FirstRunLine>}

      <Eyebrow>{result.riskEyebrow}</Eyebrow>
      {result.risk ? (
        <>
          <FirstRunLine>{result.risk.line}</FirstRunLine>
          <FirstRunLine quiet>{result.risk.reason}</FirstRunLine>
          <FirstRunLine quiet>{result.risk.advice}</FirstRunLine>
        </>
      ) : (
        <>
          <FirstRunLine>{result.calm!.body}</FirstRunLine>
          <FirstRunLine quiet>{result.calm!.second}</FirstRunLine>
        </>
      )}

      <div className="mt-2 flex flex-wrap gap-4">
        <ResultColumn column={result.fixed} />
        <ResultColumn column={result.waiting} />
        {result.unsorted.items.length > 0 && <ResultColumn column={result.unsorted} />}
      </div>

      {result.morning && <MorningOffer offer={result.morning} busy={busy} onMorning={onMorning} payer={payer} saved={saved} />}
      <FirstRunFailure message={failure} />

      <button type="button" onClick={onAgain} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {result.again}
      </button>
    </FirstRunBubble>
  );
}

export function FirstRunNotesResultView({ result, onAgain }: { result: FirstRunNotesResult; onAgain: () => void }) {
  return (
    <FirstRunBubble>
      <div className="text-[17px] font-semibold text-ink">{result.header}</div>
      <FirstRunLine quiet>{result.provenance}</FirstRunLine>
      <Eyebrow>{result.eyebrow}</Eyebrow>
      {result.empty ? (
        <FirstRunLine>{result.empty}</FirstRunLine>
      ) : (
        <ol className="mt-1 grid gap-1.5">
          {result.steps.map((step, index) => (
            <li key={`${index}-${step.text}`} className="flex flex-wrap items-baseline justify-between gap-2 rounded-lg bg-inset px-3 py-2">
              <span className="min-w-0 text-[13.5px] text-ink">{step.text}</span>
              <span className="shrink-0 text-[12.5px] text-ink-secondary">{step.tag}</span>
            </li>
          ))}
        </ol>
      )}
      <FirstRunLine quiet>{result.caveat}</FirstRunLine>
      <button type="button" onClick={onAgain} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {result.again}
      </button>
    </FirstRunBubble>
  );
}

/** The answer arrives in the thread. Keep send failures and the way back on the card. */
export function FirstRunResearchResultView(
  { failure = "", onAgain }: { failure?: string; onAgain: () => void },
) {
  return (
    <FirstRunBubble>
      <FirstRunFailure message={failure} />
      <button type="button" onClick={onAgain} className={`mt-2 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {flowCopy.again}
      </button>
    </FirstRunBubble>
  );
}

/**
 * THE SCREEN THAT COULD NOT BE ASSEMBLED, WHICH IS STILL A SCREEN.
 *
 * Every screen builder in the two modules can return null on purpose: a
 * connect screen with nothing left missing and an input screen for a job with
 * no box are both "there is nothing here to draw", and null is the honest
 * answer to give the card. What the CARD may not do with that null is render
 * a lead with nothing under it, or render nothing at all. Both shapes have
 * shipped in this release already.
 *
 * `firstRunStage` now makes both cases unreachable by dropping a pin the
 * moment it stops being drawable. This is what would be drawn if one ever
 * were, and like every other screen in the flow it carries the way back.
 */
export function FirstRunLostView({ onAgain }: { onAgain: () => void }) {
  return (
    <FirstRunBubble>
      <FirstRunLine>{flowCopy.lost}</FirstRunLine>
      <button type="button" onClick={onAgain} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {flowCopy.again}
      </button>
    </FirstRunBubble>
  );
}

/**
 * THE CREW IS STILL INSTALLING, OR IT REFUSED.
 *
 * The result screen names two bots and a review, and it must not draw any of
 * that before the install has answered: a screen describing a crew the person
 * did not get is the worst thing to be wrong about, because it is the first
 * claim in the whole first run they can go and check.
 *
 * So this says the one thing that is true either way, and it carries the way
 * back. A refusal that left the three working lines on screen with nothing
 * under them would be the blank body this release is about, wearing a
 * sentence.
 */
export function FirstRunCrewWaitingView({ failure, onRetry, onAgain }: { failure: string; onRetry?: () => void; onAgain: () => void }) {
  return (
    <FirstRunBubble>
      <FirstRunLine>{flowCopy.working.businessShape}</FirstRunLine>
      <FirstRunFailure message={failure} />
      {onRetry && <FirstRunPayerFix onRetry={onRetry} />}
      <button type="button" onClick={onAgain} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {flowCopy.again}
      </button>
    </FirstRunBubble>
  );
}

export function FirstRunBusinessResultView({
  result,
  busy,
  taken,
  failure,
  payer,
  onSwitchOn,
  onAgain,
}: {
  result: FirstRunBusinessResult;
  payer?: string;
  busy: boolean;
  taken: boolean;
  failure: string;
  onSwitchOn: () => void;
  onAgain: () => void;
}) {
  return (
    <FirstRunBubble>
      <div className="text-[17px] font-semibold text-ink">{result.header}</div>
      <FirstRunLine quiet>{result.lead}</FirstRunLine>
      <Eyebrow>{result.botsEyebrow}</Eyebrow>
      <ul className="mt-1 grid gap-1.5">
        {result.bots.map((bot) => (
          <li key={bot.name} className="rounded-lg bg-inset px-3 py-2">
            <span className="block text-[14px] text-ink">{bot.name}</span>
            {bot.role && <span className="block text-[12.5px] text-ink-secondary">{bot.role}</span>}
          </li>
        ))}
      </ul>
      {result.reviewEyebrow && <Eyebrow>{result.reviewEyebrow}</Eyebrow>}
      {result.reviewLine && <FirstRunLine>{result.reviewLine}</FirstRunLine>}
      {result.offer && (
        <div className="mt-2">
          <RoutinePayer words={payer} />
          {taken ? (
            <FirstRunNote>{result.offer.taken}</FirstRunNote>
          ) : (
            <button type="button" disabled={busy || !payer} onClick={onSwitchOn} className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}>
              {result.offer.label}
            </button>
          )}
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">{result.offer.why}</p>
        </div>
      )}
      <FirstRunFailure message={failure} />
      <button type="button" onClick={onAgain} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
        {result.again}
      </button>
    </FirstRunBubble>
  );
}

// ── step five, joined up ───────────────────────────────────────────────

const WORKING_STEP_MS = 400;
const WORKING_TOTAL_MS = 2_300;
/**
 * THE ONE ROAD INTO THE RESULT, SO THE STEP FINISHES ON ALL OF THEM.
 *
 * RELEASE BLOCK #2, THIRD PART. Step five used to be answered inside
 * `finish()`, which only ever runs off the working screen's 2.3 second timer.
 * On the "keep what you typed" path `typedMayShowWorking` is false, so the
 * person goes straight from the box to the result, `finish()` never runs, and
 * `flow` never settles: the last step of the first run stays outstanding for
 * ever, on the one machine that cannot do the work in the first place.
 *
 * A step that completes because a timer somewhere ran out is not a step
 * anybody controls. It completes when the person has the result they pressed
 * for, and the timer is left doing the only thing it is any good for, which
 * is pacing three lines of copy.
 *
 * BOTH TAKE THEIR TWO EFFECTS AS ARGUMENTS, and that is what makes the rule
 * checkable: this suite renders static markup and cannot press a button, so a
 * rule that lives only inside a component's closure is a rule no test in this
 * repo can read. These two are the whole of it, and they are tested directly.
 */
export async function firstRunReachResult(
  id: FirstRunJobId | null,
  go: (stage: FirstRunFlowStage) => void,
  answer: (id: FirstRunJobId) => Promise<void>,
): Promise<void> {
  go("result");
  // No job recorded is the reopened card, which has nothing to answer with
  // and nothing to answer for.
  if (id) await answer(id);
}

/** Pressing Go on the box. */
export async function firstRunGo(
  world: FirstRunJobWorld | "local",
  id: FirstRunJobId | null,
  go: (stage: FirstRunFlowStage) => void,
  answer: (id: FirstRunJobId) => Promise<void>,
): Promise<void> {
  // NOTHING SPINS WHEN THERE IS NOTHING BEHIND IT. On a machine with nothing
  // to think with and no key the box keeps what they wrote and says so; a
  // working state there is a wait that never ends. The timer then carries it
  // to the result and `finish` comes back through the road above.
  if (world !== "local" && typedMayShowWorking(world)) {
    go("working");
    return;
  }
  await firstRunReachResult(id, go, answer);
}

/**
 * THE CHOSEN JOB, FROM WHAT IT NEEDS THROUGH TO ITS RESULT.
 *
 * One card and four stages, because the whole of step five is one scene: they
 * picked a job, it asked for what it needed, they typed, it worked, here is
 * the answer. Every stage's words come out of the two modules; nothing is
 * decided here except where the person is.
 */
function FirstRunDoItCardInner({ bot, settled }: { bot: Bot; settled: boolean }) {
  // NOTHING ON A RESULT SCREEN IS AN OPEN QUESTION. Every other card in this
  // flow hides its controls once the server says the step landed; this one's
  // only control is "take something else off my plate", which is the way back
  // to the Chief and is still the right offer afterwards.
  const { view } = useSetupView();
  const { refreshAfterKey, state, dispatch } = useStore();
  const words = usePayerWords();
  const world = useFirstRunWorld(view);
  const desktop = useDesktopSurface();
  const id = chosenJob(view);
  const composer = useContext(ChatComposer);
  const draftId = draftKey(`bot:${bot.id}:${bot.threadId}`);
  const [typed, setTyped] = useComposerDraft(draftId);
  const held = useSyncExternalStore(subscribeDraftHeld, () => isDraftHeld(draftId), () => false);
  const job = id ? FIRST_RUN_JOB_SHAPES[id] : null;

  const [moved, setStage] = useState<FirstRunFlowStage | null>(null);
  const [sent, setSent] = useState(false);
  const [browser, setBrowser] = useState<BrowserSignInTarget | null>(null);
  const hasFlux = world?.fluxReady || fluxConfigured(state.config);
  const [login, setLogin] = useState<{
    pressed?: Promise<PressedStart>;
    press: number;
    stamp?: string;
    pick?: ReturnType<typeof fuigoTapRequest>;
    confirmed?: "flux" | "native";
    cloudDriver?: string;
    /** The engine's own sign-in is open on this card. */
    signing?: boolean;
  } | null>(null);
  const needsAI = !!login;
  const covered = settingsCover(state);
  const checking = checkingEngine(view, bot.modelSelection);
  const selectedAgent = [...(view?.signedOutAgents ?? []), ...(view?.unreadAgents ?? []), ...(view?.agents ?? [])].find(row => row.id === bot.modelSelection?.instanceId);
  const offered = view?.signedOutAgents[0] ?? view?.unreadAgents?.[0];
  const [unproved, setUnproved] = useState(false);
  const [simple, setSimple] = useState(false);
  const generation = useRef(0);
  const language = languageCode();
  const labels = sortLanguage(language).labels;
  const [items, setItems] = useState<readonly FirstRunItem[]>([]);
  const [shown, setShown] = useState(1);
  const [busyNeed, setBusyNeed] = useState<FirstRunJobNeed | "">("");
  const [labelling, setLabelling] = useState<FirstRunJobNeed | "">("");
  /** UX-L6A part 2 (R1-34): a sign-in that came back unfinished, and its label. */
  const [unfinished, setUnfinished] = useState<{ need: SetupJobApp; label: ConfirmedConnectLabel } | null>(null);
  /** "Not now" on the connect screen: the job waits here. */
  const [parked, setParked] = useState(false);
  /** Bumped by every later connect action, so a slow account read from
   *  "Use a different account" never reopens a form the owner moved past. */
  const otherAccountRead = useRef(0);
  /** The read id of a recheck still in flight, or 0. Its busy mark is
   *  cleared when the screen is left, or the controls would stay disabled. */
  const recheckInFlight = useRef(0);
  /** The accounts each app on the connect screen already has, so its label
   *  form fills in a label still free. */
  const [knownAccounts, setKnownAccounts] = useState<Partial<Record<FirstRunJobNeed, readonly ConnectAppAccount[]>>>({});
  /** A label the server refused as in use, on the app it was tried for. */
  const [taken, setTaken] = useState<{ need: FirstRunJobNeed; label: string } | null>(null);
  const [pasting, setPasting] = useState(false);
  /** The connection this key field was opened on. */
  const fluxSeen = useRef(() => readFluxStatus(api));
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [crew, setCrew] = useState<FirstRunCrewReading | null>(null);
  /** The hire was refused for its account: nobody was hired, and the job stays open until it is tried again. */
  const [refused, setRefused] = useState(false);
  const [briefTaken, setBriefTaken] = useState<boolean | string>(false);
  /** Set when accepting the offer found the brief that was saved before. It is not run again. */
  const [earlierBrief, setEarlierBrief] = useState("");
  const [reviewTaken, setReviewTaken] = useState(false);
  /** The review the crew brought, whose own bot runs it. */
  const [reviewId, setReviewId] = useState("");
  const gone = useRef(false);
  /** One job on this card. Settings over the card ends a press, not the job; "Something else" ends the job. */
  const turn = useRef(0);
  const leave = () => {
    generation.current++;
    setLogin(null);
    setBrowser(null);
    setBusyNeed("");
  };
  useLayoutEffect(() => {
    gone.current = false;
    return () => { gone.current = true; generation.current++; turn.current++; };
  }, [id, settled, draftId]);

  useLayoutEffect(() => {
    if (covered) leave();
  }, [covered]);

  // Signed in somewhere else while the choice was open: there is nothing left to choose, and Go sends as it always does.
  const readyElsewhere = !!login?.pick && !login.signing && !login.confirmed && !busy && !busyNeed && !pasting && !isCloudHome()
    && !!view?.agents.some(row => row.id === bot.modelSelection.instanceId);
  useLayoutEffect(() => {
    if (readyElsewhere) leave();
  }, [readyElsewhere]);

  // Even an edit undone before the login returns ends this invitation to send.
  useLayoutEffect(() => {
    if (!needsAI) return;
    const shown = draftFingerprint(readComposerDraft(draftId));
    return subscribeDraft(draftId, () => {
      if (isDraftHeld(draftId) || draftFingerprint(readComposerDraft(draftId)) !== shown) leave();
    });
  }, [needsAI, draftId]);

  // WHERE THIS JOB STARTS, DERIVED RATHER THAN SET BY AN EFFECT.
  //
  // The module already answers "where does pressing this job go", so the
  // first screen is a computation, not a state change. An effect would mean
  // one render with no stage at all, which on this card is one frame of the
  // exact blank body this whole release is about.
  //
  // `moved` wins once the person has moved, because after that they are
  // driving and a re-render because a poll landed must not throw them back to
  // the connect screen they have just come through. BUT A PIN MUST NOT
  // OUTLIVE THE STATE IT WAS PINNED AGAINST, which is why this is a rule in
  // the module rather than a `??` here: a `connect` pinned against "two
  // things are missing" used to win for ever, so a second account completed
  // in a browser tab left the card with a lead and nothing else. The escape
  // hatch is the one path that skips the gate: the notes job reaches for no
  // account, and asking for a key before letting somebody type a sentence is
  // the form this release exists to delete.
  const stage: FirstRunFlowStage | null = firstRunStage(job, world, moved, tookEscapeHatch() || (!!view?.shortStart && id !== "business"));

  // The apps on the connect screen, read once each time that list changes,
  // for the labels their accounts already hold.
  const waitForFlux = !isCloudHome() && (!hasFlux || unproved);
  const connectApps = stage === "connect" && !waitForFlux && job && world
    ? (firstRunConnectScreen(job, world)?.rows ?? []).map((row) => row.need).filter((need) => need !== "flux").join(",")
    : "";
  useEffect(() => {
    if (!connectApps) return;
    for (const need of connectApps.split(",") as FirstRunJobNeed[]) {
      void readConnectAppStatus(need, api).then((next) => {
        if (!gone.current && next) setKnownAccounts((current) => ({ ...current, [need]: next.accounts ?? [] }));
      });
    }
  }, [connectApps]);

  const press = generation.current;
  /** `flux`: the Flux Router connection this card just made. Without it the engine's own sign-in is asked whose it is. */
  const afterLogin = async (flux?: string) => {
    const way = login?.cloudDriver ?? (selectedAgent ?? offered)?.driverKind;
    const pressed: Promise<PressedStart> = flux === undefined
      ? api(`/api/bots/${bot.id}/start-route?threadId=${bot.threadId}`).then(route => ({ way, account: route.account }))
      : Promise.resolve({ way: "flux", account: flux });
    pressed.catch(() => { /* a failed answer is met where the login finishes */ });
    if (login && login.press === generation.current) setLogin({ ...login, confirmed: flux === undefined ? "native" : "flux", pressed });
    return undefined;
  };

  // Login reports success only. The mounted card consumes it once against the current composer.
  useEffect(() => {
    if (!login?.confirmed) return;
    const current = () => login.press === generation.current;
    const resume = async () => {
      if (!current()) return;
      if (login.confirmed === "flux" && login.pick) {
        try { await api(...login.pick); }
        catch (cause) {
          if (current()) { leave(); setFailure(failureText(cause, flowCopy.failure)); }
          return;
        }
      }
      const pressed = await login.pressed?.catch(() => ({}) as PressedStart);
      if (!current()) return;
      leave();
      // Not the way or account that was pressed: the server sent nothing, and the words are in the box with its Send.
      if (login.stamp && login.stamp === heldForgetStamp()) composer?.send.current?.(login.stamp, pressed && { way: "", ...pressed }, () => setFailure(flowCopy.failure));
    };
    void resume();
  }, [login, composer]);

  // Legacy Notes can still sort locally before Send. Never settle an outbox entry as a local result.
  // One ticket per press: other words, another AI or leaving the box ends it for good, and only the account it was
  // pressed for may still send it. Otherwise the words stay here for a new press.
  const [offline, wait] = useState<{ stamp?: string; pressed: Promise<PressedStart> } | null>(null);
  useLayoutEffect(() => () => wait(null), [bot.modelSelection?.instanceId, bot.modelSelection?.model, bot.modelSelection?.connectionId, stage === "input"]);
  useLayoutEffect(() => {
    if (!offline || !composer) return;
    let over = false;
    composer.waitForNetwork(true);
    const shown = draftFingerprint(readComposerDraft(draftId));
    const cancel = subscribeDraft(draftId, () => {
      if (isDraftHeld(draftId) || draftFingerprint(readComposerDraft(draftId)) !== shown) wait(null);
    });
    const resume = async () => {
      const pressed = await offline.pressed.catch(() => ({}) as PressedStart);
      if (over) return;
      flushSync(() => wait(null));
      if (!pressed.way || !pressed.account) { setFailure(flowCopy.failure); return; }
      if (offline.stamp && offline.stamp === heldForgetStamp()) composer.send.current?.(offline.stamp, pressed, () => setFailure(flowCopy.failure));
    };
    window.addEventListener("online", resume);
    return () => {
      over = true;
      window.removeEventListener("online", resume);
      cancel();
      composer.waitForNetwork(false);
    };
  }, [offline, composer, draftId]);

  const start = async () => {
    if (!id || !world || busy || held || covered || offline || checking) return;
    setFailure("");
    if (!typed) flushSync(() => setTyped(jobTitle(id)));
    const selected = bot.modelSelection;
    const driver = selectedAgent?.driverKind ?? state.instances.find(row => row.instanceId === selected.instanceId)?.driverKind;
    if (isCloudHome() && !selected.connectionId && (!driver || canSignInHere(driver))) {
      const stamp = heldForgetStamp();
      setLogin({ press, stamp });
      try {
        const { bots } = await api("/api/cloud/engine-signins");
        if (generation.current !== press) return;
        const own = bots?.find((row: { id: string }) => row.id === bot.id);
        const cloudDriver = driver ?? (own?.instanceId === selected.instanceId || !own?.instanceId ? own?.engine : undefined);
        if (!cloudDriver) { setFailure(flowCopy.failure); return; }
        setLogin({ press, stamp, cloudDriver, confirmed: cloudDriver === "fuigoAgent" || cloudChatSignedIn(bots, bot.id, cloudDriver) ? "native" : undefined });
      } catch {
        if (generation.current === press) setFailure(flowCopy.failure);
      }
      return;
    }
    const signedOut = view?.signedOutAgents.some(e => e.id === selected.instanceId);
    // A model on this computer needs no internet.
    const place = selected.connectionId ? null : localPlace(selected.model, state.instances.find(row => row.instanceId === selected.instanceId)?.models.options.find(row => row.id === selected.model));
    const answersHere = !!place && place.place !== "elsewhere";
    // A missing sign-in reading never authorizes switching the chat to a saved Flux account.
    const paysFlux = driver === "fuigoAgent";
    if (!selected.connectionId && (world.nothingCanAnswer || signedOut && !answersHere)) {
      setLogin({
        press: generation.current, stamp: heldForgetStamp(),
        pick: selected.instanceId && !paysFlux ? fuigoTapRequest(bot, true) : undefined,
        ...(paysFlux && hasFlux && !unproved && !isCloudHome() ? { confirmed: "flux" as const, pressed: readFluxStatus(api).then(status => ({ way: "flux", account: status.revision })) } : {}),
      });
    } else if (navigator.onLine === false && !answersHere && parseLines(typed, language).length > 1) {
      const pressed: Promise<PressedStart> = api(`/api/bots/${bot.id}/start-route?threadId=${bot.threadId}`);
      pressed.catch(() => { /* met when the internet is back */ });
      wait({ stamp: heldForgetStamp(), pressed });
    } else {
      composer?.send.current?.();
    }
  };

  /** The press that lets Flux Router pay. It ends the sign-in it was offered beside. */
  const useFlux = () => {
    if (!login) return;
    const pressed = readFluxStatus(api).then(status => ({ way: "flux", account: status.revision }));
    pressed.catch(() => { /* a failed answer is met where the login finishes */ });
    setFailure("");
    setLogin({ ...login, press: ++generation.current, confirmed: "flux", pressed });
  };

  /** The two effects the rules above are handed. A stage set after the card
   *  has gone is a React warning and a lie about where the person is. */
  const goTo = (next: FirstRunFlowStage) => {
    if (!gone.current) setStage(next);
  };
  const answerFlow = (chosen: FirstRunJobId) => answerSetupStep("flow", chosen);
  useImperativeHandle(!settled && !sent && !simple && id && id !== "business" ? composer?.sent : null, () => () => {
    setSent(true);
    void firstRunReachResult(id, goTo, answerFlow).catch(cause => setFailure(failureText(cause, flowCopy.failure)));
  });
  const finish = async () => {
    if (!job) return;
    try {
      await finishFirstRunJob(job, {
        install: async () => {
          const installed = await installFirstRunCrew(api);
          let review: Routine | undefined;
          if (installed.routine) {
            review = firstRunReview(routinesReply<Routine, unknown>(await api("/api/routines")).routines, installed.routine.name);
            if (review) dispatch({ type: "routinePatched", routine: review });
          }
          if (gone.current) return;
          setReviewId(review?.id ?? "");
          // A review that is not on this computer any more has nothing to switch on.
          setCrew(review ? installed : { ...installed, routine: null });
        },
        settle: () => firstRunReachResult(id, goTo, answerFlow),
        gone: () => gone.current,
      });
    } catch (cause) {
      if (gone.current) return;
      setRefused(payerRefused(cause));
      setFailure(failureText(cause, flowCopy.failure));
    }
  };
  const retryHire = refused ? () => { setRefused(false); setFailure(""); void finish(); } : undefined;

  // The three counted lines, then the answer. Cleared on the way out, so a
  // card unmounted mid-count leaves no timer behind it.
  useEffect(() => {
    if (stage !== "working") return;
    const timers = [
      setTimeout(() => setShown(2), WORKING_STEP_MS),
      setTimeout(() => setShown(3), WORKING_STEP_MS * 2),
      setTimeout(() => void finish(), WORKING_TOTAL_MS),
    ];
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  /** Leaving the connect screen (or saying Not now) ends its sign-in states:
   *  no open label form, no unfinished line, no pending account read. */
  const leaveConnectStates = () => {
    if (recheckInFlight.current !== 0 && recheckInFlight.current === otherAccountRead.current) setBusyNeed("");
    recheckInFlight.current = 0;
    otherAccountRead.current += 1;
    setLabelling("");
    setTaken(null);
    setUnfinished(null);
    setParked(false);
  };

  const elsewhere = async () => {
    leaveConnectStates();
    leave();
    turn.current++;
    setSent(false);
    setSimple(false);
    setItems([]);
    setStage(null);
    setFailure("");
    forgetEscapeHatch();
    try {
      if (settled || sent || simple) await reopenSetupStep("flow");
      await reopenSetupStep("chat");
    } catch (cause) {
      setFailure(failureText(cause, flowCopy.failure));
    }
  };

  const connect = async (need: FirstRunJobNeed, target?: SetupJobApp) => {
    if (!job || !world || busyNeed) return;
    if (need === "flux") {
      const bridge = fluxSigninBridge();
      if (!bridge || isCloudHome()) { setFailure(flowCopy.failure); return; }
      setBusyNeed("flux");
      const outcome = await signInForJob(bridge, api, refreshAfterKey);
      const proved = outcome.ok && outcome.proof === "proved" && await currentFluxKey(api, outcome.revision).catch(() => false);
      if (generation.current !== press || gone.current) return;
      setBusyNeed("");
      setUnproved(!proved);
      if (!proved) {
        setFailure(failureText(outcome.ok ? null : outcome.cause, flowCopy.failure));
        return;
      }
      if (needsAI) return afterLogin(outcome.revision ?? "");
      forgetSetupView();
      if (stage !== "connect" && !target) return;
      const app = target ?? job.needs.find(app => !world.connected.includes(app));
      if (app) await connectGoogle(app, outcome.revision);
      return;
    }
    if (waitForFlux) {
      await connect("flux", need);
      return;
    }
    await connectGoogle(need);
  };
  const connectGoogle = async (need: SetupJobApp, revision?: string) => {
    const label = confirmedConnectLabel(firstFreeConnectLabel(knownAccounts[need]));
    if (label) await confirmLabel(need, label, false, revision);
  };

  const confirmLabel = async (need: FirstRunJobNeed, alias: ConfirmedConnectLabel, retry = false, revision?: string) => {
    // `retry`: called from recheckUnfinished's read, whose own busy mark this
    // render's `busyNeed` may still show.
    if (!job || !world || (busyNeed && !retry) || need === "flux" || desktop !== true) return;
    const mine = turn.current;
    const left = () => gone.current || turn.current !== mine;
    setBusyNeed(need);
    setFailure("");
    setTaken(null);
    setUnfinished(null);
    setParked(false);
    otherAccountRead.current += 1;
    // The row goes back to its button, which says to finish in the browser.
    setLabelling("");
    try {
      const flux = revision ?? (await readFluxStatus(api)).revision;
      if (gone.current || generation.current !== press) return;
      if (!flux) throw new Error();
      const result = await connectApp(need as SetupJobApp, {
        flux,
        request: api,
        openExternal: openOutside,
        desktop,
        alias,
        cancelled: left,
      });
      if (left()) return;
      // R1-34: the window was closed, Google refused, or the wait ran out.
      // The row says so and offers both ways forward; the setup read wakes
      // so a sign-in that finishes late is still seen.
      if (!result.connected) {
        setUnfinished({ need, label: alias });
        forgetSetupView();
        return;
      }
      appConnected(need);
    } catch (cause) {
      if (left()) return;
      if (connectLabelTaken(cause)) {
        // Said on the form, holding the label, rather than as the general
        // failure line.
        setTaken({ need, label: alias });
        setLabelling(need);
      } else {
        setFailure(failureText(cause, appsCopy.failure));
      }
    } finally {
      if (!left() && generation.current === press) setBusyNeed("");
    }
  };

  /** One app is connected: connecting the LAST missing thing advances by
   *  itself. Making somebody press a second button to start the work they
   *  already asked for is a form. */
  const appConnected = (need: SetupJobApp) => {
    if (!job || !world) return;
    const now: FirstRunJobWorld = { ...world, connected: [...world.connected, need], appsUnreadable: false };
    setStage(afterConnect(job, now));
    forgetSetupView();
  };

  /**
   * R1-34: Try again and Use a different account, after an unfinished
   * sign-in. Both look again at the account under the label the owner
   * confirmed first, because the sign-in may have finished after the wait:
   * active means the job goes on. Otherwise Try again reuses that confirmed
   * label when its account failed or expired (the harness clears those), and
   * anything still in flight, or Use a different account, opens the label
   * form so the next sign-in starts only from a label the owner confirms.
   * A read that fails says so and keeps the unfinished line. A newer connect
   * action makes this read stale and it does nothing.
   */
  const recheckUnfinished = (mode: "again" | "other") => {
    const held = unfinished;
    if (!held || !job || !world || busyNeed || desktop !== true) return;
    const { need, label } = held;
    const read = ++otherAccountRead.current;
    recheckInFlight.current = read;
    setBusyNeed(need);
    setFailure("");
    void readConnectAppStatus(need, api).then((next) => {
      if (recheckInFlight.current === read) recheckInFlight.current = 0;
      if (gone.current || read !== otherAccountRead.current) return;
      setBusyNeed("");
      if (!next) {
        setFailure(appsCopy.failure);
        return;
      }
      setKnownAccounts((current) => ({ ...current, [need]: next.accounts ?? [] }));
      const mine = connectAppStatusForLabel(next, label);
      if (mine.connected) {
        setUnfinished(null);
        appConnected(need);
        return;
      }
      if (mode === "again" && !mine.pending) {
        void confirmLabel(need, label, true);
        return;
      }
      setUnfinished(null);
      setTaken(null);
      setLabelling(need);
    });
  };

  const saveKey = async () => {
    if (!job || !world || busy || !key.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      const status = await fluxSeen.current();
      if (generation.current !== press || gone.current) return;
      let revision: string | undefined;
      const proof = await saveAndProveFluxKey(key, {
        status, bridge: fluxBridge(), request: api, desktop: desktop === true, refresh: refreshAfterKey,
        onStored: saved => { revision = saved.revision; fluxSeen.current = fluxAtOpen(api); setKey(""); },
      });
      const proved = proof === "proved" && await currentFluxKey(api, revision);
      if (generation.current !== press || gone.current) return;
      setUnproved(!proved);
      if (proof === "rejected") {
        setFailure(FLUX_KEY_REJECTED);
        return;
      }
      if (!proved) { setFailure(flowCopy.failure); return; }
      setPasting(false);
      if (needsAI) return afterLogin(revision ?? "");
      setStage(afterConnect(job, { ...world, fluxReady: true }));
      forgetSetupView();
    } catch (cause) {
      const failure = failureText(cause, flowCopy.failure);
      // Said on the card, so the next press is about the connection as it is now.
      // The words of this paste were for the connection before it, so it is asked for again.
      if (failure !== FLUX_KEY_NOT_A_KEY) { setKey(""); fluxSeen.current = fluxAtOpen(api); }
      setFailure(failure);
    } finally {
      setBusy(false);
    }
  };

  const morning = async () => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const made = await pressAsShown(state, dispatch, bot.id, undefined, payer => createSetupRoutine({ ...briefRoutineRequest(), payer }));
      if (!made) { setFailure(flowCopy.failure); return; }
      const { routineId, runId } = made;
      if (routineId && !runId) {
        const { routines } = routinesReply<Routine, unknown>(await api("/api/routines"));
        const routine = routines.find(row => row.id === routineId);
        if (routine) dispatch({ type: "routinePatched", routine });
        setEarlierBrief(routineId);
      }
      setBriefTaken(runId ? true : t("settings.bot.routines.open"));
    } catch (cause) {
      setFailure(failureText(cause, flowCopy.morning.failure));
    } finally {
      setBusy(false);
    }
  };
  const resumeBrief = async (brief: Routine) => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const answer = await pressAsShown(state, dispatch, bot.id, brief, payer =>
        api("/api/routines/" + encodeURIComponent(brief.id), { method: "PATCH", body: JSON.stringify({ enabled: true, shown: { payer, schedule: brief.schedule } }) }));
      if (!answer) { setFailure(flowCopy.failure); return; }
      dispatch({ type: "routinePatched", routine: answer.routine });
    } catch (cause) {
      setFailure(failureText(cause, flowCopy.morning.failure));
    } finally {
      setBusy(false);
    }
  };
  const earlier = earlierBrief ? state.routines.find(row => row.id === earlierBrief) : undefined;
  // What is switched on again runs on its own bot, which need not be the one on this card.
  const review = id === "business" && reviewId ? state.routines.find(row => row.id === reviewId) : undefined;
  const payer = words && (id !== "business" || review) ? routinePayer(state, bot.id, review ?? earlier) : undefined;
  // A saved brief that is gone again is no saved brief: the offer comes back.
  const briefSaved = !earlierBrief || earlier ? briefTaken : false;
  const summary = earlier ? [t("routines.morningBrief"), earlier.schedule.type === "daily" ? earlier.schedule.time : scheduleWords(earlier.schedule, Date.now()),
    t(earlier.enabled ? "settings.bot.routines.enabled" : "settings.bot.routines.paused")].join(" · ") : "";
  const saved: SavedBrief | undefined = earlier && (earlier.enabled
    ? { line: earlier.nextRunAt == null ? summary : `${summary}. ${flowCopy.morning.savedPrefix} ${occurrenceWords(earlier.nextRunAt, Date.now())}.` }
    : { line: `${summary}. ${t("ux.l5b.paused.toast", { name: earlier.name })}`, onResume: () => void resumeBrief(earlier) });

  /**
   * THE MONDAY REVIEW, SWITCHED ON FOR REAL.
   *
   * `reviewTaken` is what draws "On. It runs on Monday.", so it is set ONLY
   * after the routine has answered `enabled: true`. It used to be set by the
   * click alone, with no request behind it at all, which told the person a
   * paused routine was running.
   */
  const switchOnReview = async () => {
    if (busy || !review) return;
    setBusy(true);
    setFailure("");
    try {
      const on = await pressAsShown(state, dispatch, bot.id, review, async payer => {
        await enableFirstRunReview(api, review.id, { payer, schedule: review.schedule });
        return true;
      });
      if (gone.current) return;
      if (on) setReviewTaken(true);
      else setFailure(flowCopy.failure);
    } catch (cause) {
      if (!gone.current) setFailure(failureText(cause, flowCopy.failure));
    } finally {
      if (!gone.current) setBusy(false);
    }
  };

  // NOTHING IS NOT A CARD, AND THIS RETURNED NOTHING.
  //
  // RELEASE BLOCK #2, SECOND HALF. A job that has not been chosen is not this
  // card's to guess at, and that much was right. Returning `null` was not:
  // `FirstRunCard` renders a null body as nothing at all, so the card drew
  // THE EMPTY STRING. It was never the normal case, and then "Something else"
  // made it the normal case for everybody who finished their first job.
  // `reopenSetupStep("chat")` drops the recorded job id, which is what puts
  // the Chief's question back, so `chosenJob` goes null and this card, which
  // is still sitting in the transcript, went blank.
  //
  // Two different facts, said as two different sentences. A view that has not
  // arrived is not a person who has not chosen.
  if (!world) {
    return (
      <FirstRunBubble>
        <FirstRunLine quiet>{flowCopy.waiting}</FirstRunLine>
      </FirstRunBubble>
    );
  }
  if (!job || !id) {
    return (
      <FirstRunBubble>
        <FirstRunLine>{flowCopy.noJob}</FirstRunLine>
      </FirstRunBubble>
    );
  }

  if (pasting) {
    return (
      <FirstRunFluxConnect
        value={key}
        busy={busy}
        failure={failure}
        onChange={(next) => {
          setKey(next);
          if (failure === FLUX_KEY_NOT_A_KEY || failure === FLUX_KEY_REJECTED) setFailure("");
        }}
        onSubmit={() => void saveKey()}
        onAgain={opensPurchasePages() ? () => void openOutside(FLUX_SIGNUP_URL) : undefined}
        onCancel={() => { setPasting(false); if (needsAI) leave(); }}
      />
    );
  }

  if (sent || (settled && !simple && id !== "business")) return <FirstRunBubble>
    {sent && id === "brief" && <MorningOffer offer={morningOffer(briefSaved)} busy={busy} onMorning={() => void morning()} payer={payer} saved={saved} />}
    <FirstRunFailure message={failure} />
    <button type="button" className={FIRST_RUN_QUIET} onClick={() => void elsewhere()}>{flowCopy.again}</button>
  </FirstRunBubble>;
  const byHand = waitForFlux && <button className={FIRST_RUN_QUIET} type="button" disabled={!!busyNeed} onClick={() => { fluxSeen.current = fluxAtOpen(api); setPasting(true); }}>Connect by hand</button>;
  const sortHere = !held && !busy && parseLines(typed, language).length > 1 && <button type="button" className={FIRST_RUN_QUIET} onClick={() => {
    if (isDraftHeld(draftId)) return;
    wait(null);
    leave();
    setItems(parseLines(typed, language));
    setSimple(true);
    void firstRunGo("local", id, goTo, answerFlow).catch(cause => setFailure(failureText(cause, flowCopy.failure)));
  }}>{labels[0]}</button>;
  if (needsAI) {
    const engine = selectedAgent ?? offered;
    const signedOut = view?.signedOutAgents.some(row => row.id === engine?.id);
    const driver = login.cloudDriver ?? engine?.driverKind;
    const canUseFlux = !!login.pick && driver !== "fuigoAgent" && hasFlux && !unproved && !isCloudHome();
    const confirmLogin = async () => {
      try {
        const { bots } = await api("/api/cloud/engine-signins");
        if (browser && cloudChatSignedIn(bots, bot.id, browser.engine)) await afterLogin();
      } catch (cause) {
        if (generation.current === press) setFailure(failureText(cause, flowCopy.failure));
      }
    };
    return <FirstRunBubble>
      <p className="whitespace-pre-wrap">{typed}</p>
      {canUseFlux && engine && signedOut && <FirstRunLine>{t("ux.l2a.tag.signedOut", { engine: engine.name })}</FirstRunLine>}
      {browser && <BrowserSignInDialog target={browser} onClose={leave} onDone={confirmLogin} />}
      {engine && isCloudHome() && driver && offerShownHere(driver) &&
        <button type="button" className={FIRST_RUN_PRIMARY} disabled={busy} onClick={() => {
          void runOfferSignIn(bot.id, driver, { setBusy, setError: setFailure,
            openBrowser: () => setBrowser({ bot: { id: bot.id, name: bot.name }, engine: driver, label: engine.name }),
          });
        }}>{t("engineSignIn.button", { name: driver === "claudeAgent" ? "Claude" : engine.name })}</button>}
      {driver && isCloudHome() && offerShownHere(driver) && !browserSignInHere(driver) &&
        <FirstRunLine quiet>Your words are still in the message box. Press Send after you sign in.</FirstRunLine>}
      {engine && !isCloudHome() && <EngineSignInButton instanceId={engine.id} name={engine.name} command={engine.signInCommand} onOpen={() => { setBusyNeed(""); setLogin({ ...login, press: ++generation.current, signing: true }); }} onSignedIn={() => afterLogin()} onDone={leave} />}
      {canUseFlux && <>
        <button type="button" className={`mt-2 ${secondaryButton}`} disabled={!!login.confirmed} onClick={useFlux}>{t("jobConnect.fluxInstead")}</button>
        <FirstRunLine quiet>{t("engineChoice.credit")}</FirstRunLine>
      </>}
      {!isCloudHome() && !hasFlux && <button type="button" className={FIRST_RUN_PRIMARY} disabled={!!busyNeed} onClick={() => void connect("flux")}>Sign in with Flux Router</button>}
      {busyNeed === "flux" && <button type="button" className={FIRST_RUN_QUIET} onClick={() => { leave(); void cancelFluxSignin(fluxSigninBridge()); }}>Cancel sign-in</button>}
      {byHand}
      {sortHere}
      <FirstRunFailure message={failure} />
      <button type="button" className={FIRST_RUN_QUIET} onClick={leave}>Back</button>
      <button type="button" className={FIRST_RUN_QUIET} onClick={() => void elsewhere()}>{flowCopy.again}</button>
    </FirstRunBubble>;
  }
  if (simple) {
    const groups = [items.filter(i => i.timed || i.due), items.filter(i => !i.timed && !i.due && i.owed), items.filter(i => !i.timed && !i.due && !i.owed)];
    return <FirstRunBubble>
      <FirstRunLine>{labels[0]}</FirstRunLine>
      {groups.map((group, i) => group.length ? <ResultColumn key={i} column={{ heading: labels[i+1], items: group.map(item => item.text), empty: "" }} /> : null)}
      <button type="button" className={FIRST_RUN_QUIET} onClick={() => void elsewhere()}>{flowCopy.again}</button>
    </FirstRunBubble>;
  }

  if (stage === "connect") {
    if (checking) return <FirstRunBubble><p role="status">{t("jobConnect.check")}</p></FirstRunBubble>;
    const screen = waitForFlux
      ? firstRunConnectScreen({ ...job, needs: [] }, { ...world, nothingCanAnswer: true, fluxReady: false })
      : firstRunConnectScreen(job, world);
    // UNREACHABLE, AND DRAWN ANYWAY. `firstRunStage` drops a pin the moment
    // it stops being drawable, so a connect stage with nothing missing no
    // longer arrives here. It used to, and what it rendered was the generic
    // lead on its own: no advance, no input, no control. A card that renders
    // a lead and nothing else is the same failure class as the blank cards
    // this release has already shipped twice, so the null case gets a screen
    // with words and a way off it rather than a body that is not there.
    if (!screen) return <FirstRunLostView onAgain={() => void elsewhere()} />;
    return (
      <><FirstRunConnectView
        screen={screen}
        busy={busyNeed}
        failure={failure}
        desktop={desktop}
        labelling={labelling}
        labelInitial={labelling && taken?.need === labelling ? taken.label : firstFreeConnectLabel(labelling ? knownAccounts[labelling] : undefined)}
        takenLabel={labelling && taken?.need === labelling ? taken.label : undefined}
        onConnect={(need) => void connect(need)}
        onConfirmLabel={(need, alias) => void confirmLabel(need, alias)}
        onCancelLabel={() => { otherAccountRead.current += 1; setLabelling(""); setTaken(null); }}
        onSkipToInput={() => { leaveConnectStates(); setStage("input"); }}
        onElsewhere={() => void elsewhere()}
        unfinished={unfinished?.need ?? ""}
        onRetry={() => recheckUnfinished("again")}
        onOtherAccount={() => recheckUnfinished("other")}
        parked={parked}
        onNotNow={desktop === true ? () => { leaveConnectStates(); setParked(true); } : undefined}
      />{byHand}</>
    );
  }

  if (stage === "input") {
    const screen = tookEscapeHatch() ? escapeHatchScreen(world) : firstRunInputScreen(job, world);
    // The same rule, and this one used to return null outright: a job with no
    // box, pinned to the input stage, drew literally nothing.
    if (!screen) return <FirstRunLostView onAgain={() => void elsewhere()} />;
    return <>
      <FirstRunInputView screen={screen} allowEmpty={id === "brief"} checking={checking} value={typed} busy={busy || held || !!offline}
        onChange={setTyped} onGo={start} onElsewhere={() => void elsewhere()} />
      {id === "brief" && job.needs.some(app => !world.connected.includes(app)) &&
        <button type="button" className={FIRST_RUN_QUIET} disabled={busy || !!busyNeed}
          onClick={() => waitForFlux ? void connect("flux") : setStage("connect")}>
          {waitForFlux ? t("jobConnect.calGo") : "Connect Google"}
        </button>}
      <FirstRunFailure message={failure} />
      {sortHere}
    </>;
  }

  if (stage === "working") {
    if (failure) return <FirstRunCrewWaitingView failure={failure} onRetry={retryHire} onAgain={() => void elsewhere()} />;
    return <FirstRunWorkingView lines={workingLines(id, items, typed)} shown={shown} />;
  }

  if (stage !== "result") return null;

  const kept = typedReply(world);
  if (kept && id !== "business") {
    return (
      <FirstRunBubble>
        <FirstRunLine>{kept}</FirstRunLine>
        <button type="button" onClick={() => void elsewhere()} className={`mt-3 ${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {flowCopy.again}
        </button>
      </FirstRunBubble>
    );
  }

  if (id === "brief" || id === "day") {
    return (
      <FirstRunDayResultView
        result={dayResult(job, items, world, briefSaved)}
        busy={busy}
        failure={failure}
        onMorning={() => void morning()}
        payer={payer}
        saved={saved}
        onAgain={() => void elsewhere()}
      />
    );
  }
  if (id === "notes") return <FirstRunNotesResultView result={notesResult(items)} onAgain={() => void elsewhere()} />;
  if (id === "research") return <FirstRunResearchResultView failure={failure} onAgain={() => void elsewhere()} />;
  // The crew, described from the package rather than from memory. Until the
  // install answers there is nothing true to say about what they got, and if
  // it refused there has to be a way off this screen.
  if (!crew) return <FirstRunCrewWaitingView failure={failure} onRetry={retryHire} onAgain={() => void elsewhere()} />;
  return (
    <FirstRunBusinessResultView
      result={businessResult({ ...crew, routine: crew.routine && review ? { ...crew.routine, ...reviewNow(review) } : null })}
      busy={busy}
      taken={reviewTaken}
      failure={failure}
      payer={payer}
      onSwitchOn={() => void switchOnReview()}
      onAgain={() => void elsewhere()}
    />
  );
}

/**
 * THE OTHER TICKED JOBS, SAID UNDER THE FIRST JOB'S RESULT (FIRSTRUN-1019 1.12, ruling 4). They start by themselves; this
 * line is only the promise, and the hook is also what keeps the queue moving while the person stays in the thread.
 */
function NextOnYourList() {
  const { ids, firstJobFinished } = usePendingJobs();
  if (!firstJobFinished || ids.length === 0) return null;
  return (
    <FirstRunBubble>
      <FirstRunLine quiet>{`${jobsCopy.nextPrefix} ${ids.map(jobTitle).join(", ")}.`}</FirstRunLine>
    </FirstRunBubble>
  );
}

export function FirstRunDoItCard({ bot, settled }: { bot: Bot; settled: boolean }) {
  return (
    <div className="w-full min-w-0">
      <FirstRunDoItCardInner bot={bot} settled={settled} />
      <NextOnYourList />
    </div>
  );
}
