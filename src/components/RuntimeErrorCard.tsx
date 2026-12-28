import { REPLY_MEMORY_CHECK_FAILED } from "../../shared/memory-reply-copy";
import { recallNoticeText } from '@/lib/recall-copy';
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { useId, type ReactNode } from "react";
import { AlertTriangle, Hourglass, MonitorX, RefreshCw, Settings2 } from "lucide-react";
import { isWordedLocalFailure, classifyLocalResourceConflict, classifyLocalSetupFailure, engineErrorCategory, type LocalResourceConflict, type LocalSetupFailure } from "../../shared/provider-error";
import { t } from "@/lib/i18n";
import { localizedEngineClose } from "@/lib/plain-error";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../../shared/engine-close-copy.ts";
import { inNativeShell, storeSafeText } from "@/lib/native-shell";
import { isProviderSafetyBlock } from "../../shared/provider-safety";
import { FUIGO_MODEL_STOP, plainEngineError, withoutProviderSentence } from "../../shared/plain-engine-error";
import { describeTurnError } from "../../shared/turn-error-code";
import { isMurageStartFailureLine, murageOwnFailureText } from "../../shared/murage-start-failure";
import { DiagnosticDetails,type IncidentMessageSelection } from "./DiagnosticDetails";
import type { AppSettingsSection } from "@/lib/settings-sections";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** Plain-text diagnostics only. No provider HTML or automatic retry. */
export function RuntimeErrorCard({ message: rawMessage, details: rawDetails, errorKind, localFailure, localFailureEngine, localFailureEngineKind, diagnostic: tracking, turnId, incident, setup, botName, onRetry, retryLabel, onOpenProviderSettings, onOpenAppSettings }: {
  message: string; details?: string; errorKind?: string; localFailure?: string; localFailureEngine?: string; localFailureEngineKind?: string; setup?: ReactNode; botName?: string;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
  onRetry?: () => void; retryLabel?: string; onOpenProviderSettings: () => void;
  /** Opens App Settings on a page (and card), for a card whose fix lives there. */
  onOpenAppSettings?: (section: AppSettingsSection, anchor?: string) => void;
}) {
  const titleId = useId();
  const modelStopped = rawMessage.startsWith(FUIGO_MODEL_STOP);
  if (modelStopped || rawMessage === REPLY_MEMORY_CHECK_FAILED) return (
    <div role="alert" className="flex max-w-full flex-wrap items-center gap-x-3 text-[13px] text-ink-secondary">
      <span>{modelStopped ? storeSafeText(rawMessage) : t("memoryRecall.replyCheckFailed")}</span>
      {onRetry && <button type="button" onClick={onRetry} className={"min-h-11 rounded px-2 font-medium text-ink hover:bg-raised " + focus}>{retryLabel ?? (modelStopped ? t("gatewayBusy.tryAgain") : t("providerError.retry"))}</button>}
    </div>
  );
  // The store apps show no provider-written payment wording (no purchase or top-up pointers), and (H116) no line of ours or
  // the server's that names a way to buy: limit-continuation, ACP and xAI credit lines are stored as written and gated here.
  const message = storeSafeText(inNativeShell() ? withoutProviderSentence(rawMessage) : rawMessage);
  const details = storeSafeText(rawDetails, undefined);
  const conflict = setup ? undefined : classifyLocalResourceConflict(message, details);
  if (conflict) return <ResourceBusyCard conflict={conflict} message={message} diagnostic={tracking} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} />;
  const local = setup ? undefined : classifyLocalSetupFailure(message, details, localFailure);
  if (local) return <LocalSetupFailureCard failure={local} engine={localFailureEngine} engineKind={localFailureEngineKind} message={message} details={details} diagnostic={tracking} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} onOpenAppSettings={onOpenAppSettings} />;
  const safetyBlocked = !setup && (isProviderSafetyBlock(message) || isProviderSafetyBlock(details ?? ""));
  // meetgreet 1.0.19: such a line still gets a plain reason and the next step (below), never "no explanation".
  const generic = /^(?:internal error|unknown error|ACP request failed|request failed)[.!]?$/i.test(message.trim());
  // Fixed copy for the kind the driver reported (Fuigo's error_kind), led
  // before the engine's own message; an unknown kind keeps the plain card.
  // Read from the structured field only — the details begin with the engine's
  // own message, which must never be able to choose this copy.
  const category = engineErrorCategory(errorKind);
  const explanation = category ? t(`runtimeError.engineKind.${category}`) : undefined;
  // A raw provider response (`API error (status 400): {…}`) is not a
  // sentence: say what happened, naming the bot, and keep the provider's
  // words under Technical details (G11).
  // An internal code (CLAUDE_SESSION_RESET_TIMEOUT) is not a sentence either:
  // one plain line with the next step, the code under Technical details.
  // The sentence names Retry only when this card shows that button (below).
  const canRetry = !!onRetry && !setup && !safetyBlocked;
  const coded = setup ? undefined : describeTurnError(message, botName, { canRetry });
  // SE02: Murage's own failure (a queued message, a resume, an unconfirmed stop, an incident) is a plain Murage sentence, never the engine's.
  const close = setup ? undefined : localizedEngineClose(coded?.text ?? message);
  const own = setup ? undefined : message === ENGINE_STOP_UNCONFIRMED_SENTENCE ? close : murageOwnFailureText(message, { canRetry });
  const plain = own ?? close ?? recallNoticeText(message) ?? toolBudgetLabel(message) ?? (!setup && botName ? plainEngineError(message, botName) : undefined) ?? coded?.text;
  const diagnostic = plain && details && !details.includes(message) ? `${message}\n${details}` : details || message;
  // 1.0.20 T1/B2: a reply Murage itself could not start (server/index.ts MURAGE_NOT_STARTED_LINE) is not the engine's or the model's
  // doing: the line says what to do, and the card offers Retry only, never Models or "pick another model".
  const murageOwn = !setup && (isMurageStartFailureLine(message) || own !== undefined);
  return <div className="flex justify-start">
    <section role="alert" aria-labelledby={titleId} className="w-full max-w-[42rem] rounded-xl border border-danger/30 bg-card p-4 text-ink shadow-sm sm:p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-danger/10 text-danger" aria-hidden="true"><AlertTriangle size={19} /></span>
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="break-words text-[16px] font-semibold leading-snug">{setup ? "This engine needs setup" : safetyBlocked ? t("ux.lcopyb.runtimeError.blockedTitle") : "This request hit a problem"}</h3>
          <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{explanation ?? (generic
            ? `${botName ? `${botName}'s AI service` : "The AI service"} returned an error. Try again, or switch engine.`
            : plain ?? message)}</p>
          {explanation && !generic && <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{plain ?? message}</p>}
        </div>
      </div>
      {setup || murageOwn || <p className="mt-3 rounded-lg bg-inset px-3 py-2.5 text-[13px] leading-relaxed text-ink-secondary">{safetyBlocked
        ? t("ux.lcopyb.runtimeError.blockedBody")
        : coded?.recovery === "retry" || coded?.recovery === "contact" ? "If it keeps happening, open Technical details and send them to support."
        : coded ? "Once that is done, your next message will go through. Technical details has what support needs if it does not."
        : t("ux.lcopyb.runtimeError.recovery", { page: t("settings.page.models") })}</p>}
      {!safetyBlocked && <div className="mt-4 flex flex-wrap gap-2">
        {!murageOwn && <button type="button" onClick={onOpenProviderSettings} className={"inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-2 text-[13px] font-medium text-ink " + focus}><Settings2 size={15} aria-hidden="true" /> {t("settings.page.models")}</button>}
        {onRetry && !setup && <button type="button" onClick={onRetry} className={"inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[13px] font-medium text-ink-secondary hover:bg-raised " + focus}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? "Retry"}</button>}
      </div>}
      <details className="mt-3 text-[11px] text-ink-secondary">
        <summary className={"w-fit cursor-pointer rounded py-1 " + focus}>Technical details</summary>
        <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px]">{diagnostic}</pre>
        {generic && diagnostic === message && <p className="mt-2">No additional error details were supplied by the engine.</p>}
        <DiagnosticDetails diagnostic={tracking} turnId={turnId} incident={incident} />
      </details>
    </section>
  </div>;
}

/** Another thread on this device holds the browser, computer or working folder
 * this thread needs. The only useful action is to wait or stop that thread and
 * retry, so the card offers no provider, account or model settings. */
function ResourceBusyCard({ conflict, message, diagnostic, turnId, incident, onRetry, retryLabel }: {
  conflict: LocalResourceConflict; message: string; onRetry?: () => void; retryLabel?: string;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
}) {
  const titleId = useId();
  return <div className="flex justify-start">
    <section role="alert" aria-labelledby={titleId} data-runtime-error="resource-busy" className="w-full max-w-[42rem] rounded-xl border border-warning/35 bg-card p-4 text-ink shadow-sm sm:p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-warning/10 text-warning" aria-hidden="true"><Hourglass size={18} /></span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-medium uppercase tracking-wide text-ink-secondary">{t("runtimeError.busy.label")}</p>
          <h3 id={titleId} className="mt-1 break-words text-[16px] font-semibold leading-snug">{t(`runtimeError.busy.${conflict.resource}.title`)}</h3>
        </div>
      </div>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("runtimeError.busy.summary")}</p>
      <div className="mt-3 rounded-lg bg-inset px-3 py-2.5">
        <p className="text-[12px] font-semibold text-ink">{t("runtimeError.busy.continue")}</p>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{t(onRetry ? "runtimeError.busy.resolution" : "runtimeError.busy.resolutionSend")}</p>
      </div>
      {onRetry && <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" onClick={onRetry} className={"inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised " + focus}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? t("runtimeError.busy.retry")}</button>
      </div>}
      <details className="mt-3 text-[11px] text-ink-secondary">
        <summary className={"w-fit cursor-pointer rounded py-1 " + focus}>{t("runtimeError.busy.details")}</summary>
        <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px]">{message}</pre>
        <DiagnosticDetails diagnostic={diagnostic} turnId={turnId} incident={incident} />
      </details>
    </section>
  </div>;
}

/** This device's browser, computer or working folder could not be set up for
 * the turn. Not a provider failure, so no Provider settings action and no
 * "choose another configured model" advice: the message names what to fix,
 * and Retry is the way on. */
function LocalSetupFailureCard({ failure, engine, engineKind, message, details, diagnostic, turnId, incident, onRetry, retryLabel, onOpenAppSettings }: {
  failure: LocalSetupFailure; engine?: string; engineKind?: string; message: string; details?: string; onRetry?: () => void; retryLabel?: string;
  onOpenAppSettings?: (section: AppSettingsSection, anchor?: string) => void;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
}) {
  const titleId = useId();
  // A bot's engine folder failure is worded from its code in the owner's language; the engine's own English line stays in the details.
  // So is the Windows helper failure: the recorded line is English, the card speaks the owner's language.
  const engineFailure = isWordedLocalFailure(failure);
  // A linked data folder moved: its fix is "Use this folder" on the Data folder card (Settings, Backups), so the card opens it.
  const openDataFolder = onOpenAppSettings && (failure === "data-root-changed" || failure === "data-root-changed-providers")
    ? () => onOpenAppSettings("backups", "backups-heading") : undefined;
  const params = { engine: engine || "Engine" };
  const resolution = failure === "engine-symlink-required" && engineKind === "droidAgent"
    ? "runtimeError.local.engine-symlink-required.resolutionDroid"
    : `runtimeError.local.${failure}.resolution` as const;
  return <div className="flex justify-start">
    <section role="alert" aria-labelledby={titleId} data-runtime-error="local-setup" data-local-failure={failure} className="w-full max-w-[42rem] rounded-xl border border-danger/30 bg-card p-4 text-ink shadow-sm sm:p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-danger/10 text-danger" aria-hidden="true"><MonitorX size={18} /></span>
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="break-words text-[16px] font-semibold leading-snug">{t(`runtimeError.local.${failure}.title`, params)}</h3>
          <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{engineFailure ? t(`runtimeError.local.${failure}.message`, params) : message}</p>
        </div>
      </div>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("runtimeError.local.summary")}</p>
      <div className="mt-3 rounded-lg bg-inset px-3 py-2.5">
        <p className="text-[12px] font-semibold text-ink">{t("runtimeError.local.continue")}</p>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{t(resolution, params)}</p>
      </div>
      {(onRetry || openDataFolder) && <div className="mt-4 flex flex-wrap gap-2">
        {openDataFolder && <button type="button" onClick={openDataFolder} className={"inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised " + focus}><Settings2 size={14} aria-hidden="true" /> {t("settings.dataFolder.title")}</button>}
        {onRetry && <button type="button" onClick={onRetry} className={"inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised " + focus}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? t("runtimeError.busy.retry")}</button>}
      </div>}
      <details className="mt-3 text-[11px] text-ink-secondary">
        <summary className={"w-fit cursor-pointer rounded py-1 " + focus}>{t("runtimeError.busy.details")}</summary>
        <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px]">{details || message}</pre>
        <DiagnosticDetails diagnostic={diagnostic} turnId={turnId} incident={incident} />
      </details>
    </section>
  </div>;
}
