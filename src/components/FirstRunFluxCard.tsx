// STEP THREE: the key, and the screen the company makes its money on.
//
// It gets the most care of anything in this flow, and it gets two openings.
// On a machine where detection ran it is an offer. On a machine with nothing
// to think with, step two was SKIPPED, so this screen owes the person the
// report as well: what was looked for, what was not found, and then the one
// connection that fixes it.
//
// SIX ROWS, IN THE ORDER THEY WERE ARGUED IN: routing first, because that is
// what the key IS; then the apps it opens; then the models, pictures, and
// talking instead of typing. The sixth is Voice mode and it is marked "Coming
// soon", which is the only way a row on this card is allowed to mention
// speaking out loud. Selling speech on this key is a false claim that has
// shipped once and was then enforced by a test.
//
// NO PRICE, NO FIGURE, NO PLAN COMPARISON ANYWHERE ON THIS SCREEN. A ruling,
// and there is an assertion on the rendered markup as well as on the copy,
// because a number that arrived through a component would sail past a gate
// that only walks FIRST_RUN_COPY.
//
// The paste field saves through `saveAndProveFluxKey`, which is the Settings
// card's own road into the operating system's keychain and then the Settings
// card's own live check on top of it. The key is never put in a message,
// never sent to a model, and never re-displayed.
//
// THE CONFIRMATION IS EARNED OR IT IS NOT SAID. This card used to check the
// SHAPE of the key, write it, and answer the step, at which point the Chief
// said "That is saved, and locked away on this computer" in his own voice
// over a key nobody had tried. Now the answer carries which of three things
// happened, and a key Flux Router refused answers nothing at all.
//
// THE BROWSER SIGN-IN IS THE MAIN WAY WHERE THERE IS ONE (1.0.27). In the
// desktop app one button signs in or makes the account, and nobody handles a
// key; pasting one is the small second way. The flow is the one Settings
// uses (src/lib/flux-signin.ts). Without it (a browser, or switched off in
// config.json) this card is the paste card it was.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ExternalLink, LoaderCircle, TriangleAlert } from "lucide-react";

import { FIRST_RUN_COPY, type FirstRunFluxFeature } from "@/lib/first-run-copy";
import { useOnline } from "@/lib/first-run";
import { useAction } from "@/lib/use-action";
import { ActionButton } from "./ActionButton";
import {
  FLUX_KEY_NOT_A_KEY,
  FLUX_KEY_REJECTED,
  FLUX_SIGNIN_KEY_REFUSED,
  fluxBridge,
  readFluxStatus,
  saveAndProveFluxKey,
} from "@/lib/flux-key-paste";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { cancelFluxSignin, fluxSigninBridge, openFluxSignin, recheckFluxSignin, refusedFluxSignin, signInAndProveFlux, unsavedFluxKey, type FluxSigninOutcome } from "@/lib/flux-signin";
import { SETUP_FLUX_PROVED_ANSWER, SETUP_FLUX_UNPROVED_ANSWER } from "../../shared/first-run-chief";
import { useDesktopSurface } from "@/lib/use-surface";
import { opensPurchasePages } from "@/lib/native-shell";
import { api, useStore, type Bot } from "@/state/store";
import { FLUX_ACCOUNT_URL, FLUX_SIGNUP_URL, fluxSigninError } from "./FluxRouterConnection";
import {
  FIRST_RUN_CHIP,
  FIRST_RUN_FOCUS,
  FIRST_RUN_INPUT,
  FIRST_RUN_PRIMARY,
  FIRST_RUN_QUIET,
  FirstRunBubble,
  FirstRunFailure,
  FirstRunLine,
  FirstRunNote,
  answerSetupStep,
  failureText,
  openOutside,
  skipSetupStep,
  useSetupView,
  useChatSetupView,
} from "./FirstRunChrome";
import { enterSaves } from "@/lib/composer-enter";

const copy = FIRST_RUN_COPY.flux.key;

/**
 * Which of the two true sentences this person should read.
 *
 * `view.agents` is everything this machine can actually think with right now,
 * and it is empty exactly when nothing can. Murage ships the engine, not the
 * brain, so on a clean machine the key is the thing standing between them and
 * an assistant, and on a machine that already had Claude Code or Codex it is
 * a genuine extra. Telling the second person they need it would be false.
 *
 * Unknown view answers the cautious one: the milder claim is the one that is
 * never wrong.
 */
export function fluxRecommendation(view: { agents?: readonly unknown[]; signedOutAgents?: readonly unknown[]; nothingToThinkWith?: boolean } | null | undefined): string {
  // The heading's own answer wins when the server gave one. An engine can be
  // listed and still unable to think (seen on Windows), and then counting
  // `agents` put "you are already up and running" under "your bots need a
  // brain first" on the same card.
  if (view?.nothingToThinkWith === true) return copy.recommendationBare;
  if (!view?.agents) return copy.recommendation;
  if (view.agents.length === 0) return view.nothingToThinkWith === false ? copy.recommendation : copy.recommendationBare;
  // "Already up and running" is a claim about what detection FOUND. The
  // engine Murage ships (`installed: false`) answers only once this very key
  // is in, so on a box where nothing was found it made the card say the
  // person had been running all along (0.1.60 Linux customer pass).
  // §1.5: a signed-in engine gets the bonus framing; a machine whose only
  // help is a local model gets "Recommended", because this key is what opens
  // everything else for it.
  const found = view.agents.filter((agent) => (agent as { installed?: unknown } | null)?.installed !== false);
  if (found.some((agent) => !(agent as { localModel?: unknown }).localModel)) return copy.recommendationBonus;
  if (found.length > 0) return copy.recommendation;
  return (view.signedOutAgents?.length ?? 0) > 0 ? copy.recommendation : copy.recommendationBare;
}

/**
 * ONE ROW OF THE CARD.
 *
 * A row that is not live carries the pill and a dashed tick, and it is the
 * only kind of row allowed to describe speaking out loud. That pairing is not
 * decoration: the copy test lets a row mention speech ONLY when it declares
 * `coming-soon` or `transcription`, so the marker that buys the exemption is
 * the same marker the person reads. A row cannot quietly become a promise.
 */
function FirstRunFluxRow({ row }: { row: FirstRunFluxFeature }) {
  const soon = row.state === "coming-soon";
  return (
    <li className="flex items-start gap-2.5 px-3 py-2">
      <span aria-hidden="true" className={`mt-0.5 shrink-0 ${soon ? "text-ink-secondary opacity-60" : "text-success"}`}>
        {soon ? "◌" : "✓"}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-[14px] font-medium text-ink">{row.title}</span>
        {soon && (
          <span className="ml-2 rounded-full border border-hairline/50 px-2 py-0.5 text-[11.5px] text-ink-secondary">
            {copy.comingSoon}
          </span>
        )}
        <span className="mt-0.5 block text-[13px] leading-relaxed text-ink-secondary">{row.body}</span>
      </span>
    </li>
  );
}

/** The one box that takes a key, wherever the first run draws it. */
function FirstRunFluxKeyInput({ value, busy, onChange, onSubmit, className = "" }: {
  value: string;
  busy: boolean;
  onChange: (next: string) => void;
  onSubmit: () => void;
  className?: string;
}) {
  return (
    <input
      aria-label={copy.fieldLabel}
      type="password"
      name="flux-router-key"
      autoComplete="off"
      spellCheck={false}
      maxLength={4096}
      placeholder={copy.placeholder}
      value={value}
      disabled={busy}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (enterSaves(event)) {
          event.preventDefault();
          onSubmit();
        }
      }}
      className={`${className} ${FIRST_RUN_INPUT} ${FIRST_RUN_FOCUS}`}
    />
  );
}

const BIG = "mt-3.5 flex min-h-12 w-full items-center justify-center gap-2 rounded-full px-4 text-[15px] font-semibold";

/** The one main button of the sign-in. */
function FirstRunFluxMain({ children, disabled, onClick }: { children: ReactNode; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={`${BIG} bg-accent text-accent-ink hover:opacity-90 disabled:opacity-50 ${FIRST_RUN_FOCUS}`}>
      {children}
    </button>
  );
}

/** The small ways out under it, in one row that wraps. */
function FirstRunFluxWays({ ways, disabled }: { ways: readonly (readonly [string, () => void])[]; disabled: boolean }) {
  return (
    <div className="mt-1 flex flex-wrap items-center justify-center gap-x-6">
      {ways.map(([label, onClick]) => (
        <button key={label} type="button" disabled={disabled} onClick={onClick} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

/**
 * THE SECOND SCREEN: their browser is open, and this takes what it gave them.
 *
 * Presentational and exported, which is what lets a test render it. It holds
 * no state of its own, so the key it shows is the key the card is holding, and
 * there is exactly one copy of it in the process rather than two that could
 * disagree about what was typed.
 *
 * `Cancel` saves nothing and therefore has nothing to undo. `Open the page
 * again` stays on this screen: somebody who closed the tab by accident wants
 * the tab back, not the offer back.
 */
export function FirstRunFluxConnect({
  value,
  busy,
  failure,
  onChange,
  onSubmit,
  onAgain,
  onCancel,
}: {
  value: string;
  busy: boolean;
  failure: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  /** Absent inside the phone app, which opens no sign-up page. */
  onAgain?: () => void;
  onCancel: () => void;
}) {
  return (
    <FirstRunBubble>
      <div className="text-[15px] font-semibold text-ink">{onAgain ? copy.connectHeading : copy.connectHeadingInApp}</div>
      <FirstRunLine>{onAgain ? copy.connectLead : copy.connectLeadInApp}</FirstRunLine>
      {!onAgain ? (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <button type="button" disabled={busy} onClick={onCancel} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
            {copy.connectCancel}
          </button>
        </div>
      ) : (<>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 basis-56">
          {/* The heading above has already said what this box is, so a second
              label would be the same sentence read twice. Hidden, not absent:
              a field with no accessible name is a field nobody can find. */}
          <span className="sr-only">{copy.fieldLabel}</span>
          <FirstRunFluxKeyInput value={value} busy={busy} onChange={onChange} onSubmit={onSubmit} />
        </label>
        <button type="button" disabled={busy || !value.trim()} onClick={onSubmit} className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
          {busy ? copy.working : copy.connectSubmit}
        </button>
      </div>
      <FirstRunLine quiet>{copy.connectCaveat}</FirstRunLine>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {onAgain && <button type="button" disabled={busy} onClick={onAgain} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {copy.connectAgain}
        </button>}
        <button type="button" disabled={busy} onClick={onCancel} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
          {copy.connectCancel}
        </button>
      </div>
      </>)}
      <FirstRunFailure message={failure} />
    </FirstRunBubble>
  );
}

export function FirstRunFluxCard({ settled, bot }: { settled: boolean; bot?: Bot }) {
  // Live, because what is true about this key depends on what else this
  // machine can think with, and that can change while the card is on screen.
  const view = useChatSetupView(bot);
  const desktop = useDesktopSurface();
  const { state, dispatch, refreshAfterKey } = useStore();
  const [key, setKey] = useState("");
  // The allowance screen's one button opens the account page; it goes
  // through useAction so a page that will not open says so.
  const openAccount = useAction(() => openOutside(FLUX_ACCOUNT_URL));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(() => (settled ? "" : unsavedFluxKey() ? fluxSigninError(unsavedFluxKey()) : refusedFluxSignin() ? FLUX_SIGNIN_KEY_REFUSED : ""));
  // THE SIGN-UP SCREEN. 1.0.12 (UX-FIRSTRUN-SCALE-1012 §1.5) puts the key
  // field on the card itself, for somebody who already has a key, with
  // "I need a key" opening the sign-up page and switching to this screen,
  // which says the browser is open and takes the paste.
  const [pasting, setPasting] = useState(false);
  // A CARD SETTLES FROM THE SERVER, NOT ONLY FROM THIS COMPONENT.
  //
  // This was `useState(settled)`, which reads the prop ONCE. `settled` is set
  // by the server when the step lands, and that can happen after this card
  // first rendered: another surface answered it, the step completed on its
  // own, or the app reopened mid-flow. The card went on showing an open form
  // with live buttons for a question that was already answered, which is most
  // of why the thread read as a wall of unfinished business.
  //
  // Derived instead, so the two ways a card can be finished agree: this
  // component did it, or the server says so.
  const [acted, setActed] = useState(false);
  // Only a key that answered its proof read earns "Connected". A skip or a
  // saved-but-unproved key finishes the card without claiming a connection.
  const [proved, setProved] = useState(false);
  const [declinedBare, setDeclinedBare] = useState(false);
  const [offlineAsked, setOfflineAsked] = useState(false);
  const online = useOnline();
  const done = acted || settled;
  const settledNow = useRef(settled);
  settledNow.current = settled;

  // WHERE THE BROWSER SIGN-IN STANDS. "ready" is the offer itself. The open
  // sign-in lives in src/lib/flux-signin.ts, so a card that scrolled away and
  // came back picks it up here instead of offering a second one.
  const [screen, setScreen] = useState<"ready" | "waiting" | "unfinished" | "paste" | "connected">(() => (openFluxSignin() ? "waiting" : failure ? "unfinished" : "ready"));
  const [signinOff, setSigninOff] = useState(false);
  const signinBridge = fluxSigninBridge();
  const canSignIn = signinBridge !== null && !signinOff && fluxDesktopSigninEnabled(state.config);
  const shown = useRef(true);
  /** What they pressed while waiting. It runs once the sign-in has really ended. */
  const afterwards = useRef<(() => void) | null>(null);

  const typed = (next: string) => {
    setKey(next);
    if (failure === FLUX_KEY_NOT_A_KEY || failure === FLUX_KEY_REJECTED) setFailure("");
  };
  const submit = () => {
    if (!needsInternet()) void save();
  };
  const goTo = (next: "ready" | "paste") => {
    setFailure("");
    setScreen(next);
  };

  const save = async () => {
    if (busy || !key.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      const status = await readFluxStatus(api);
      // SAVED, AND THEN ACTUALLY TRIED.
      //
      // A shape check is not a key check. `^sk-flux-…$` passes a revoked key,
      // somebody else's key and a key with one character wrong, and the
      // Chief used to confirm all three in his own voice; the person found
      // out on their first question with nothing joining the two. The proof
      // is one catalogue read on the key that was just stored, and it is
      // free: no model runs (src/lib/flux-key-paste.ts, `proveFluxKey`).
      const proof = await saveAndProveFluxKey(key, { status, bridge: fluxBridge(), request: api, desktop: desktop === true, refresh: refreshAfterKey });
      // Out of React's hands the moment it is stored. Nothing above keeps a
      // copy and nothing below renders one.
      setKey("");
      if (proof === "rejected") {
        // The step is NOT answered, so the Chief says nothing and the card
        // keeps the floor with its paste field open. "Not now" is still
        // there, one screen back, so nobody is stuck on a key they cannot
        // make work.
        setFailure(FLUX_KEY_REJECTED);
        return;
      }
      setActed(true);
      setProved(proof === "proved");
      await answerSetupStep("flux", proof === "proved" ? SETUP_FLUX_PROVED_ANSWER : SETUP_FLUX_UNPROVED_ANSWER);
    } catch (cause) {
      setFailure(failureText(cause, copy.failure));
    } finally {
      setBusy(false);
    }
  };

  const follow = async (signin: Promise<FluxSigninOutcome>) => {
    setScreen("waiting");
    setFailure("");
    const outcome = await signin;
    if (!shown.current) return;
    const next = afterwards.current;
    afterwards.current = null;
    if (outcome.ok) {
      setActed(true);
      setProved(outcome.proof === "proved");
      setScreen(outcome.proof === "proved" ? "connected" : "ready");
      return;
    }
    if (settledNow.current && outcome.code === "cancelled") {
      setScreen("ready");
      return;
    }
    if (next) {
      setScreen("ready");
      next();
      return;
    }
    const off = outcome.code === "FLUX_SIGNIN_UNAVAILABLE";
    setSigninOff(off);
    setScreen(off ? "ready" : "unfinished");
    setFailure(fluxSigninError(outcome.cause));
  };

  useEffect(() => {
    shown.current = true;
    const signin = openFluxSignin();
    if (signin) void follow(signin);
    // It ended between the first paint and here: nothing is open to wait for.
    else setScreen((now) => (now === "waiting" ? "ready" : now));
    return () => { shown.current = false; };
  }, []);

  // The step was finished somewhere else, with a key pasted in Settings for
  // one, so nobody has to finish in the browser any more. A sign-in that
  // finished the step itself is over by now, and this changes nothing.
  useEffect(() => {
    if (settled && screen === "waiting") void cancelFluxSignin(signinBridge);
  }, [settled, screen]);

  const afterSignin = {
    request: api,
    refresh: refreshAfterKey,
    answer: (proof: "proved" | "unproved") => answerSetupStep("flux", proof === "proved" ? SETUP_FLUX_PROVED_ANSWER : SETUP_FLUX_UNPROVED_ANSWER),
  };
  const signIn = () => {
    if (busy || !signinBridge || needsInternet()) return;
    void follow(signInAndProveFlux({ bridge: signinBridge, ...afterSignin }));
  };

  /** A key that is saved and not accepted yet is asked about again. A second sign-in would only make a second key. */
  const tryAgain = async () => {
    if (!refusedFluxSignin()) return signIn();
    if (busy || needsInternet()) return;
    setBusy(true);
    const outcome = await recheckFluxSignin(afterSignin);
    if (!shown.current) return;
    setBusy(false);
    if (!outcome.ok && outcome.code === "no-key") return signIn();
    if (!outcome.ok) return setFailure(fluxSigninError(outcome.cause));
    setFailure("");
    setActed(true);
    setProved(outcome.proof === "proved");
    setScreen(outcome.proof === "proved" ? "connected" : "ready");
  };

  /** End the open sign-in, then do `next`, unless it had already finished. */
  const stopSignin = (next: (() => void) | null) => {
    afterwards.current = next;
    void cancelFluxSignin(signinBridge);
  };

  const notNow = async () => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await skipSetupStep("flux");
      setActed(true);
    } catch (cause) {
      setFailure(failureText(cause, copy.failure));
    } finally {
      setBusy(false);
    }
  };

  // TWO OPENINGS, ONE BODY.
  //
  // On a machine where detection ran, this is an offer. On a machine with
  // nothing to think with, step two was SKIPPED, so this screen owes the
  // person the report as well: what was looked for, what was not found, and
  // then the one connection that fixes it. `nothingToThinkWith` is computed
  // once on the server for exactly this reason, so four surfaces cannot each
  // re-derive it and one of them get it wrong.
  const noBrain = view?.nothingToThinkWith === true;
  const canCarryOn = (view?.agents.length ?? 0) > 0;
  // §1.5: the ghost names the local model only on a machine that has one.
  const onLocal = (view?.agents ?? []).some((agent) => agent.localModel?.place === "here");
  const fluxStep = view?.steps.find((step) => step.id === "flux");
  const allowanceUsed = fluxStep?.status === "blocked" && fluxStep.block?.reason === "payment-required";

  if (pasting && !done) {
    return (
      <FirstRunFluxConnect
        value={key}
        busy={busy}
        failure={failure}
        onChange={typed}
        onSubmit={() => void save()}
        onAgain={opensPurchasePages() ? () => void openOutside(FLUX_SIGNUP_URL) : undefined}
        onCancel={() => setPasting(false)}
      />
    );
  }

  // §1.9: no internet. The buttons stay; pressing one that needs it says so
  // instead of failing, and the card picks up when the connection is back.
  function needsInternet(): boolean {
    if (online) return false;
    setOfflineAsked(true);
    return true;
  }

  const notNowPressed = () => {
    if (busy) return;
    // §1.5 bare decline: nothing here can think, so passing over would leave
    // a window with nothing behind it. The Chief says so and the card stays,
    // with the same buttons; the step stays where it is.
    if (!canCarryOn) {
      setDeclinedBare(true);
      return;
    }
    void notNow();
  };

  const dismissLabel = onLocal ? copy.dismissLocal : copy.dismiss;
  const offlineLine = offlineAsked && !online && <p role="status" className="mt-2 text-center text-[13px] text-ink-secondary">{copy.offline}</p>;
  const pasteWay = [copy.pasteInstead, () => goTo("paste")] as const;
  // The engines page is where another AI tool is signed in to; once one can
  // answer, "Not now" carries on with it.
  const otherWay = [copy.otherTool, () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })] as const;
  const notNowWay = [dismissLabel, notNowPressed] as const;

  if (screen === "waiting") {
    return (
      <FirstRunBubble>
        <div className="text-[15px] font-semibold text-ink">{copy.waitingHeading}</div>
        <FirstRunLine>{copy.waitingLead}</FirstRunLine>
        <div role="status" className={`${BIG} bg-control text-ink`}>
          <LoaderCircle size={14} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
          {copy.waiting}
        </div>
        <FirstRunFluxWays disabled={false} ways={[
          [copy.signinCancel, () => stopSignin(null)],
          [copy.pasteInstead, () => stopSignin(() => goTo("paste"))],
          [dismissLabel, () => stopSignin(notNowPressed)],
        ]} />
      </FirstRunBubble>
    );
  }

  if (screen === "connected") {
    return (
      <FirstRunBubble>
        <div className="text-[15px] font-semibold text-ink">{copy.cardTitle}</div>
        <div role="status" className="mt-2.5 flex items-start gap-2.5 rounded-lg bg-success-soft px-3 py-2.5 text-[13.5px] text-ink">
          <Check size={14} aria-hidden="true" className="mt-1 shrink-0 text-success" />
          <span className="min-w-0">
            <span className="block font-semibold text-success">{copy.signedIn}</span>
            {copy.signedInKey}
          </span>
        </div>
        <FirstRunLine>{copy.signedInNext}</FirstRunLine>
      </FirstRunBubble>
    );
  }

  // §1.5 and §1.9, nothing to think with and "Not now": the Chief says why
  // it cannot just carry on, and the jobs it would do are shown waiting, not
  // pressable.
  const declined = declinedBare && !done && (
    <div className="mt-3">
      <FirstRunLine>{copy.notNowBare}</FirstRunLine>
      <ul className="mt-2 grid gap-1.5" aria-disabled="true">
        {FIRST_RUN_COPY.chat.jobs.rows.map((row) => (
          <li key={row.id} className="rounded-xl border border-hairline/40 bg-inset px-3 py-2 opacity-60">
            <span className="block text-[14px] font-medium text-ink">{row.title}</span>
            <span className="block text-[12.5px] text-ink-secondary">{row.sub}</span>
          </li>
        ))}
      </ul>
      <FirstRunLine quiet>{copy.jobsWaiting}</FirstRunLine>
    </div>
  );

  const offerSignin = canSignIn && !done && !allowanceUsed;

  if (offerSignin && screen === "unfinished") {
    return (
      <FirstRunBubble>
        <div className="text-[15px] font-semibold text-ink">{copy.unfinishedHeading}</div>
        <div role="alert" className="mt-2.5 flex items-start gap-2.5 rounded-lg bg-danger-soft px-3 py-2.5 text-[13.5px] text-danger">
          <TriangleAlert size={14} aria-hidden="true" className="mt-1 shrink-0" />
          <span className="min-w-0 break-words">{failure}</span>
        </div>
        <FirstRunFluxMain disabled={busy} onClick={() => void tryAgain()}>{copy.tryAgain}</FirstRunFluxMain>
        <FirstRunFluxWays disabled={busy} ways={[pasteWay, otherWay, notNowWay]} />
        {offlineLine}
        {declined}
      </FirstRunBubble>
    );
  }

  if (offerSignin && screen === "paste") {
    return (
      <FirstRunBubble>
        <div className="text-[15px] font-semibold text-ink">{copy.fieldLabel}</div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-56">
            <FirstRunFluxKeyInput value={key} busy={busy} onChange={typed} onSubmit={submit} />
          </div>
          <button type="button" disabled={busy || !key.trim()} onClick={submit} className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
            {busy ? copy.working : copy.submit}
          </button>
        </div>
        <FirstRunLine quiet>{copy.keyCaveat}</FirstRunLine>
        <FirstRunFluxWays disabled={busy} ways={[[copy.signinInstead, () => goTo("ready")], otherWay, notNowWay]} />
        {offlineLine}
        <FirstRunFailure message={failure} />
        {declined}
      </FirstRunBubble>
    );
  }

  return (
    <FirstRunBubble>
      {/* NO EYEBROW HERE: the step separator above the card already says
          "Flux Router". The example brief sits above this bubble (§1.5). */}
      <div className="text-[17px] font-semibold text-ink">
        {allowanceUsed ? copy.allowanceHeading : noBrain ? copy.headingBare : copy.heading}
      </div>
      <FirstRunLine>{allowanceUsed ? copy.allowanceLead : fluxRecommendation(view)}</FirstRunLine>

      {offerSignin && (
        <>
          <FirstRunFluxMain disabled={busy} onClick={signIn}>
            {copy.signin}
            <ExternalLink size={14} aria-hidden="true" className="shrink-0" />
          </FirstRunFluxMain>
          <p className="mt-2 text-center text-[13px] text-ink-secondary">{copy.signinHint}</p>
          <FirstRunFluxWays disabled={busy} ways={[pasteWay, otherWay, notNowWay]} />
          {offlineLine}
        </>
      )}

      {/* THE CARD. No price, no figure, no plan comparison anywhere on it: a
          ruling, and also two assertions in first-run-copy.test.ts. Every row
          is something that stops working without the key. */}
      {!allowanceUsed && (
        <div className="mt-3 overflow-hidden rounded-xl border border-hairline/50 bg-inset">
          <ul className="divide-y divide-hairline/30">
            {copy.features.map((row) => (
              <FirstRunFluxRow key={row.id} row={row} />
            ))}
          </ul>
        </div>
      )}

      {allowanceUsed && !done && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {opensPurchasePages() && (
            <ActionButton action={openAccount} className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}>
              {copy.allowanceOpen}
            </ActionButton>
          )}
        </div>
      )}

      {!done && !allowanceUsed && !canSignIn && (
        <div className="mt-3 grid gap-2">
          <label className="text-[13px] text-ink-secondary">
            {copy.fieldLabel}
            <FirstRunFluxKeyInput value={key} busy={busy} onChange={typed} onSubmit={submit} className="mt-1.5" />
          </label>
          <p className="text-[13px] text-ink-secondary">{copy.keyCaveat}</p>
          {/* One primary action, on the right; the secondary and the ghost
              before it, in the same order on every surface. */}
          <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
            <button type="button" disabled={busy} onClick={notNowPressed} className={`${FIRST_RUN_QUIET} ${FIRST_RUN_FOCUS}`}>
              {dismissLabel}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (needsInternet()) return;
                if (opensPurchasePages()) void openOutside(FLUX_SIGNUP_URL);
                setPasting(true);
              }}
              className={`${FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS}`}
            >
              {copy.signup}
            </button>
            <button
              type="button"
              disabled={busy || !key.trim()}
              onClick={submit}
              className={`${FIRST_RUN_PRIMARY} ${FIRST_RUN_FOCUS}`}
            >
              {busy ? copy.working : copy.submit}
            </button>
          </div>
          {offlineAsked && !online && <p role="status" className="text-[13px] text-ink-secondary">{copy.offline}</p>}
        </div>
      )}

      {acted && proved && !failure && <FirstRunNote>{copy.saved}</FirstRunNote>}
      <FirstRunFailure message={failure} />

      {declined}
    </FirstRunBubble>
  );
}


/** The other half of card three: they said not now, and that is a real
 *  answer rather than a postponement with a reminder attached. */
export function FirstRunNoKeyCard() {
  const { view } = useSetupView();
  const copyNoKey = FIRST_RUN_COPY.flux["no-key"];
  // Nothing on this machine can think, so "we carry on with what is here" is
  // not a thing that can be said. `view.agents` is empty exactly then.
  const bare = view ? view.agents.length === 0 : false;
  return (
    <FirstRunBubble>
      <FirstRunLine>{bare ? copyNoKey.bodyBare : copyNoKey.body}</FirstRunLine>
      <FirstRunLine>{bare ? copyNoKey.secondBare : copyNoKey.second}</FirstRunLine>
    </FirstRunBubble>
  );
}
