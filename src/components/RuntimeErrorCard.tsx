import { useCopyFeedback } from "@/lib/copy-text";
import { ErrorCard } from "./ui/ErrorCard";
import { REPLY_MEMORY_CHECK_FAILED } from "../../shared/memory-reply-copy";
import { recallNoticeText } from '@/lib/recall-copy';
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { OPEN_MODEL_PICKER_EVENT } from "@/lib/local-models-view";
import { useState, type ReactNode } from "react";
import { AlertTriangle, CircleStop, Cpu, Shield, RefreshCw, Settings2 } from "lucide-react";
import { isWordedLocalFailure, classifyLocalResourceConflict, classifyLocalSetupFailure, engineErrorCategory, type LocalResourceConflict, type LocalSetupFailure } from "../../shared/provider-error";
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { localizedEngineClose } from "@/lib/plain-error";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../../shared/engine-close-copy.ts";
import { inNativeShell, storeSafeText } from "@/lib/native-shell";
import { isProviderSafetyBlock } from "../../shared/provider-safety";
import { FUIGO_MODEL_STOP, plainEngineError, withoutProviderSentence } from "../../shared/plain-engine-error";
import { describeTurnError } from "../../shared/turn-error-code";
import { isMurageStartFailureLine, murageOwnFailureText } from "../../shared/murage-start-failure";
import { DiagnosticDetails,type IncidentMessageSelection } from "./DiagnosticDetails";
import type { AppSettingsSection } from "@/lib/settings-sections";


/** Copy only what the card already displays, after the same account and store filters. */
export function ErrorDetails({ text, children }: { text?: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { copy, mark } = useCopyFeedback();
  return <details className="min-w-0 max-w-full text-ink-secondary open:w-full" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="lk-btn w-fit cursor-pointer text-[12.5px]" data-kind="quiet">{t("providerError.details")}</summary>
    <div data-details="">
      {text && <pre tabIndex={0}>{text}</pre>}
      {open && text && <button type="button" className="lk-btn lk-small" onClick={() => void copy(text)}>{mark === "copied" ? t("common.copied") : t("common.copy")}</button>}
      {mark === "failed" && <span role="status">{t("copy.failed")}</span>}
      {children}
    </div>
  </details>;
}

/** Plain-text diagnostics only. No provider HTML or automatic retry. */
export function RuntimeErrorCard({ message: rawMessage, details: rawDetails, errorKind, localFailure, localFailureEngine, localFailureEngineKind, diagnostic: tracking, turnId, incident, setup, botName, onRetry, retryLabel, onChooseModel, onOpenProviderSettings, onOpenAppSettings }: {
  message: string; details?: string; errorKind?: string; localFailure?: string; localFailureEngine?: string; localFailureEngineKind?: string; setup?: ReactNode; botName?: string;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
  onRetry?: () => void; retryLabel?: string; onChooseModel?: () => void; onOpenProviderSettings?: () => void;
  /** Opens App Settings on a page (and card), for a card whose fix lives there. */
  onOpenAppSettings?: (section: AppSettingsSection, anchor?: string) => void;
}) {
  const modelStopped = rawMessage.startsWith(FUIGO_MODEL_STOP);
  if (modelStopped || rawMessage === REPLY_MEMORY_CHECK_FAILED) return (
    <div role="alert" className="flex max-w-full flex-wrap items-center gap-x-3 text-[13px] text-ink-secondary">
      <span>{modelStopped ? storeSafeText(rawMessage) : t("memoryRecall.replyCheckFailed")}</span>
      {onRetry && <button type="button" onClick={onRetry} className="lk-btn">{retryLabel ?? (modelStopped ? t("gatewayBusy.tryAgain") : t("providerError.retry"))}</button>}
    </div>
  );
  // The store apps show no provider-written payment wording (no purchase or top-up pointers), and (H116) no line of ours or
  // the server's that names a way to buy: limit-continuation, ACP and xAI credit lines are stored as written and gated here.
  const message = storeSafeText(inNativeShell() ? withoutProviderSentence(rawMessage) : rawMessage);
  const details = storeSafeText(rawDetails, undefined);
  const conflict = setup ? undefined : classifyLocalResourceConflict(message, details);
  if (conflict) return <ResourceBusyCard conflict={conflict} message={message} diagnostic={tracking} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} />;
  const local = setup ? undefined : classifyLocalSetupFailure(message, details, localFailure);
  if (local) return <LocalSetupFailureCard botName={botName} failure={local} engine={localFailureEngine} engineKind={localFailureEngineKind} message={message} details={details} diagnostic={tracking} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} onOpenAppSettings={onOpenAppSettings} />;
  const safetyBlocked = (!setup || !!retryLabel) && (isProviderSafetyBlock(message) || isProviderSafetyBlock(details ?? ""));
  // meetgreet 1.0.19: such a line still gets a plain reason and the next step (below), never "no explanation".
  const generic = /^(?:internal error|unknown error|ACP request failed|request failed)[.!]?$/i.test(message.trim());
  // Fixed copy for the kind the driver reported (Fuigo's error_kind), led
  // before the engine's own message; an unknown kind keeps the plain card.
  // Read from the structured field only — the details begin with the engine's
  // own message, which must never be able to choose this copy.
  const chooseModel = !setup && (errorKind === "model_unavailable" || errorKind === "model_list_unavailable");
  const category = engineErrorCategory(errorKind);
  const unavailable = errorKind === "model_unavailable" && /^(.+?): unavailable\b/.exec(message);
  const explanation = unavailable
    ? localeCode() === "en" ? unavailable[0] : sw("imageSettings.modelUnavailable", { model: unavailable[1]! })
    : category ? t(`runtimeError.engineKind.${category}`) : undefined;
  // A raw provider response (`API error (status 400): {…}`) is not a
  // sentence: say what happened, naming the bot, and keep the provider's
  // words under Technical details (G11).
  // An internal code (CLAUDE_SESSION_RESET_TIMEOUT) is not a sentence either:
  // one plain line with the next step, the code under Technical details.
  // The sentence names Retry only when this card shows that button (below).
  const canRetry = !!onRetry && (!setup || !!retryLabel) && !safetyBlocked;
  const coded = setup ? undefined : describeTurnError(message, botName, { canRetry });
  // SE02: Murage's own failure (a queued message, a resume, an unconfirmed stop, an incident) is a plain Murage sentence, never the engine's.
  const close = setup ? undefined : localizedEngineClose(coded?.text ?? message);
  const own = setup ? undefined : message === ENGINE_STOP_UNCONFIRMED_SENTENCE ? close : murageOwnFailureText(message, { canRetry });
  const plain = own ?? close ?? recallNoticeText(message) ?? toolBudgetLabel(message) ?? (!setup && botName ? plainEngineError(message, botName, { pictureError: t("runtimeError.picture", { botName }) }) : undefined) ?? coded?.text;
  const diagnostic = plain && details && !details.includes(message) ? `${message}\n${details}` : details || message;
  // 1.0.20 T1/B2: a reply Murage itself could not start (server/index.ts MURAGE_NOT_STARTED_LINE) is not the engine's or the model's
  // doing: the line says what to do, and the card offers Retry only, never Models or "pick another model".
  const murageOwn = !setup && (isMurageStartFailureLine(message) || own !== undefined);
  return <div role="alert" className="w-full max-w-[42rem]">
    <ErrorCard icon={safetyBlocked ? Shield : AlertTriangle} tone="warn"
      title={t(setup ? "ux.face-g6c.err.setup" : safetyBlocked ? "ux.lcopyb.runtimeError.blockedTitle" : "ux.face-g6c.err.request")}
      text={<>
        <p>{explanation ?? (generic
            ? `${botName ? `${botName}'s AI service` : "The AI service"} returned an error. Try again, or switch engine.`
            : plain ?? message)}</p>
          {explanation && !unavailable && !generic && <p>{plain ?? message}</p>}

      {setup || murageOwn || chooseModel || <p>{safetyBlocked
        ? t("ux.lcopyb.runtimeError.blockedBody")
        : coded?.recovery === "retry" || coded?.recovery === "contact" ? "If it keeps happening, open Technical details and send them to support."
        : coded ? "Once that is done, your next message will go through. Technical details has what support needs if it does not."
        : t("ux.lcopyb.runtimeError.recovery", { page: t("settings.page.models") })}</p>}
      </>}
      action={<>
        {chooseModel && !safetyBlocked && <button type="button" className="lk-btn" onClick={onChooseModel ?? (() => window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT)))}>
          {t("gatewayBusy.useAnotherAI")}
        </button>}
        {canRetry && <button type="button" className="lk-btn" onClick={onRetry}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? t("providerError.retry")}</button>}
        {!safetyBlocked && !murageOwn && onOpenProviderSettings && <button type="button" className="lk-btn" data-kind="quiet" onClick={onOpenProviderSettings}><Settings2 size={15} aria-hidden="true" /> {t("settings.page.models")}</button>}
      </>}
      second={<ErrorDetails text={diagnostic}>
        {generic && diagnostic === message && <p className="mt-2">No additional error details were supplied by the engine.</p>}
        <DiagnosticDetails diagnostic={tracking} turnId={turnId} incident={incident} />
      </ErrorDetails>} />
  </div>;
}

/** Another thread on this device holds the browser, computer or working folder
 * this thread needs. The only useful action is to wait or stop that thread and
 * retry, so the card offers no provider, account or model settings. */
function ResourceBusyCard({ conflict, message, diagnostic, turnId, incident, onRetry, retryLabel }: {
  conflict: LocalResourceConflict; message: string; onRetry?: () => void; retryLabel?: string;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
}) {
  return <div role="alert" data-runtime-error="resource-busy" className="w-full max-w-[42rem]">
    <ErrorCard tone="warn" icon={CircleStop} title={t(`ux.face-g6c.err.busy.${conflict.resource}`)}
      text={<>{t("ux.face-g6c.err.busy.summary")} {t(onRetry ? "ux.face-g6c.err.busy.retry" : "ux.face-g6c.err.busy.send")}</>}
      action={<>
        {onRetry && <button type="button" className="lk-btn min-h-11" onClick={onRetry}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? t("runtimeError.busy.retry")}</button>}
      </>}
      second={<ErrorDetails text={message}>
        <DiagnosticDetails diagnostic={diagnostic} turnId={turnId} incident={incident} />
      </ErrorDetails>} />
  </div>;
}

/** This device's browser, computer or working folder could not be set up for
 * the turn. Not a provider failure, so no Provider settings action and no
 * "choose another configured model" advice: the message names what to fix,
 * and Retry is the way on. */
function LocalSetupFailureCard({ botName, failure, engine, engineKind, message, details, diagnostic, turnId, incident, onRetry, retryLabel, onOpenAppSettings }: {
  botName?: string; failure: LocalSetupFailure; engine?: string; engineKind?: string; message: string; details?: string; onRetry?: () => void; retryLabel?: string;
  onOpenAppSettings?: (section: AppSettingsSection, anchor?: string) => void;
  diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection;
}) {
  // A bot's engine folder failure is worded from its code in the owner's language; the engine's own English line stays in the details.
  // So is the Windows helper failure: the recorded line is English, the card speaks the owner's language.
  const engineFailure = isWordedLocalFailure(failure);
  // A linked data folder moved: its fix is "Use this folder" on the Data folder card (Settings, Backups), so the card opens it.
  const openDataFolder = onOpenAppSettings && (failure === "data-root-changed" || failure === "data-root-changed-providers")
    ? () => onOpenAppSettings("backups", "backups-heading") : undefined;
  const params = {
    engine: engine || "Engine",
    dataFolderPath: [t("settings.title"), t("settings.page.backups"), t("settings.dataFolder.title")].join(" > "),
  };
  const resolution = failure === "engine-symlink-required" && engineKind === "droidAgent"
    ? "runtimeError.local.engine-symlink-required.resolutionDroid"
    : `runtimeError.local.${failure}.resolution` as const;
  const title = t(`runtimeError.local.${failure}.title`, params);
  return <div role="alert" data-runtime-error="local-setup" data-local-failure={failure} className="w-full max-w-[42rem]">
    <ErrorCard icon={Cpu} tone="warn" title={botName ? t("ux.face-g6c.err.local.title", { bot: botName }) : title}
      text={<>
        <p>{t("ux.face-g6c.err.local.text")}</p>
        <p>{botName && <strong>{title} </strong>}{engineFailure ? t(`runtimeError.local.${failure}.message`, params) : message}</p>
        <p>{t(resolution, params)}</p>
      </>}
      action={<>
        {onRetry && <button type="button" className="lk-btn" onClick={onRetry}><RefreshCw size={14} aria-hidden="true" /> {retryLabel ?? t("runtimeError.busy.retry")}</button>}
        {openDataFolder && <button type="button" className="lk-btn" data-kind="quiet" onClick={openDataFolder}><Settings2 size={14} aria-hidden="true" /> {t("settings.dataFolder.title")}</button>}
      </>}
      second={<ErrorDetails text={details || message}>
        <DiagnosticDetails diagnostic={diagnostic} turnId={turnId} incident={incident} />
      </ErrorDetails>} />
  </div>;
}
