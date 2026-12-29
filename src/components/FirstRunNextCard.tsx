// CARD SIX: DONE (UX-FIRSTRUN-SCALE-1012 §1.8).
//
// The server emits this card once `flow` is done or passed over
// (server/setup-conversation.ts, `plan("flow", "next")`), so it is the last
// thing the Chief says in the first run. It was a menu of eight phrases; 1.0.12
// makes it three rows, each one sentence and one button, under the Chief's
// line "That is you set up."
//
//   Put me to work            [Start]        focuses the message box
//   Hire your first teammate  [Hire a bot]   says so to the Chief, who sets it up
//   Reach me from your phone  [...]          the phone card, opened on a press
//
// THE PHONE ROW NEVER STARTS PHONE ACCESS BY ITSELF. Making a pairing code
// switches on this computer's phone door, so the QR appears only after the
// owner presses for it; the row's words come from a read-only Tailscale
// probe, so a machine without Tailscale is offered the walkthrough instead
// of a Wi-Fi question.
//
// Backups stay on this card (FirstRunBackupsRow). The card turns daily
// backups on, but takes no backup itself: every in-app backup closes and
// reopens the window, so the first one runs on its normal schedule (MAIN
// 2026-12-07). `view.complete` waits for that checked backup or the choice to
// keep backups off.

import { LazyOverlay } from "@/components/LazyOverlay";
import { LazyFirstRunPhoneCard } from "./FirstRunPhoneCardLazy";
import { useEffect, useState } from "react";

import { FIRST_RUN_COPY } from "@/lib/first-run-copy";
import { composeIo } from "@/lib/compose-link";
import { firstRunPhoneVariant } from "@/lib/first-run-phone";
import { useDesktopSurface } from "@/lib/use-surface";
import { useStore, type Bot } from "@/state/store";
import {
  FIRST_RUN_CHIP,
  FIRST_RUN_FOCUS,
  FIRST_RUN_PRIMARY,
  FirstRunBubble,
  FirstRunLine,
} from "./FirstRunChrome";
import { LazyFirstRunBackupsRow } from "./FirstRunBackupsRowLazy";
import { BringYourAiRow } from "./BringYourAi";
import { useFirstRunBackupRun } from "./first-run-backup-run";
import { companionBridge } from "@/lib/companion-bridge";
import { retryableLazy } from "./LazyBoundary";

// UX-L6A part 2 (FIRSTRUN 1.8): Hire a bot opens the one-sentence Hire sheet, loaded on first use.
const HireBotDialog = retryableLazy(() => import("./hire/HireBotDialog").then((module) => ({ default: module.HireBotDialog })));

const copy = FIRST_RUN_COPY.routines.done;

function DoneRow({ title, line, button, onPress, primary = false, disabled = false }: {
  title: string;
  line: string;
  button: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline/40 bg-inset px-3 py-2.5">
      <span className="min-w-0">
        <span className="block text-[14px] font-medium text-ink">{title}</span>
        <span className="block text-[12.5px] leading-relaxed text-ink-secondary">{line}</span>
      </span>
      <button
        type="button"
        disabled={disabled}
        onClick={onPress}
        className={`${primary ? FIRST_RUN_PRIMARY : FIRST_RUN_CHIP} ${FIRST_RUN_FOCUS} shrink-0`}
      >
        {button}
      </button>
    </li>
  );
}

export function FirstRunNextCard({ bot }: { bot: Bot }) {
  const desktop = useDesktopSurface();
  // Backup setup starts here, on mount, from always-loaded code (no backup
  // is taken: first-run-backup-run.ts); only the row that reports it loads on
  // first use.
  const backup = useFirstRunBackupRun(useStore().state.appSettingsOpen);
  const [hireOpen, setHireOpen] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  // null until the read-only probe answers; then whether a code can be made.
  const [pairable, setPairable] = useState<boolean | null>(null);

  useEffect(() => {
    if (desktop !== true) return;
    let gone = false;
    const bridge = companionBridge();
    if (!bridge) {
      setPairable(false);
      return;
    }
    // bridge.state() only READS the sidecar. refreshTailscale() would start
    // the companion (and the managed route) when it is off, which is phone
    // access switched on by a card nobody pressed. An off sidecar has no
    // tailnet name, so it honestly reads as "walkthrough".
    void bridge.state().then(
      (state) => { if (!gone) setPairable(firstRunPhoneVariant(state) === "phone"); },
      () => { if (!gone) setPairable(false); },
    );
    return () => {
      gone = true;
    };
  }, [desktop]);

  // The sheet is the owner's yes: one sentence, a suggested name, Hire this bot.
  const hire = () => setHireOpen(true);

  const phone = pairable === false ? copy.phoneNeeds : null;

  return (
    <FirstRunBubble>
      <FirstRunLine>{copy.chief}</FirstRunLine>
      <ul className="mt-3 grid gap-2">
        <DoneRow
          title={copy.work.title}
          line={copy.work.line}
          button={copy.work.button}
          primary
          onPress={() => composeIo.focus(bot.id)}
        />
        <DoneRow title={copy.hire.title} line={copy.hire.line} button={copy.hire.button} onPress={hire} />
        {desktop === true && pairable !== null && !phoneOpen && (
          <DoneRow
            title={phone ? phone.title : copy.phone.title}
            line={phone ? phone.line : copy.phone.line}
            button={phone ? phone.button : copy.phone.button}
            onPress={() => setPhoneOpen(true)}
          />
        )}
        {/* Optional, and last: our engines already lead; this only opens the
            existing Grok import and Learn about me screens (BringYourAi.tsx). */}
        {desktop === true && <BringYourAiRow />}
      </ul>
      {phoneOpen && (
        <div className="mt-3">
          {/* Live, but its "Not now" only closes the row: the parked card's
              own "Not now" would write a step this card does not own. */}
          <LazyFirstRunPhoneCard settled={false} onClose={() => setPhoneOpen(false)} />
        </div>
      )}

      {/* The row reads the real schedule before it says anything. */}
      <LazyFirstRunBackupsRow backup={backup} />
      {hireOpen && (
        <LazyOverlay name="hire-bot-first-run" kind="dialog" covers="while-loading" onRetry={HireBotDialog.retry} onDismiss={() => setHireOpen(false)}>
          {loadedLayer => (<HireBotDialog.Component layerLifecycle={loadedLayer} onClose={loadedLayer.dismiss} />)}
        </LazyOverlay>
      )}
    </FirstRunBubble>
  );
}
