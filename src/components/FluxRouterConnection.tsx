import { t } from "@/lib/i18n";
import { FluxOffer, FluxStatus, fluxWords } from "./settings/FluxCard";
import FluxWordmark from "./FluxWordmark";
import { useFrameDraft } from "@/lib/settings-drafts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { opensPurchasePages } from "@/lib/native-shell";
import { FLUX_KEYS_PAGE } from "../../shared/flux-links";

export const FLUX_SIGNUP_URL = "https://fluxrouter.ai/auth/sign-up";
/** Where somebody who ALREADY has a key wants to go: their own balance and
 *  spend. The signed-in home, not the sign-up form. */
export const FLUX_ACCOUNT_URL = FLUX_KEYS_PAGE;

/** Electron wraps a rejection from the main process in its own channel text
 * ("Error invoking remote method '…': Error: …"). The same refusal arrives
 * bare over the browser path, so both are unwrapped to the same sentence. */
const IPC_REJECTION = /^Error invoking remote method ['"][^'"\r\n]+['"]:\s*(?:Error:\s*)?/i;
/** Anything that reads as plumbing rather than as something said to a person:
 * a code, a path, a URL, a stack frame, markup, more than one line. */
const MACHINERY = /[\n\r\t<>{}[\]|`\\]|https?:|[A-Za-z]:\\|\/[\w.-]+\/|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bat \S+:\d+/;
/** A thrown runtime fault reads like a sentence and is not one. These are the
 * words JavaScript itself uses, and nothing a person should be handed. */
const RUNTIME_FAULT = /\b(?:undefined|null|NaN|[A-Za-z]*Error)\b|is not (?:a function|iterable|defined)|Cannot read propert|Maximum call stack|Unexpected token/i;

/** The server's own sentence, when it has one, and otherwise nothing.
 *
 * A refusal here is almost always a refusal for a reason only the server
 * knows. "Finish running work before changing Flux credentials." is the whole
 * explanation, and it names the thing the person has to go and do. It is
 * passed through as written, including a longer version that says which bot
 * is busy, and only a message that reads like plumbing is held back. */
export function serverSentence(cause: unknown): string {
  const text = (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "")
    .replace(IPC_REJECTION, "").replace(/^Error:\s*/i, "").trim();
  if (text.length < 12 || text.length > 400) return "";
  if (!/^[A-Z]/.test(text) || !/[.!?]$/.test(text) || !text.includes(" ")) return "";
  return MACHINERY.test(text) || RUNTIME_FAULT.test(text) ? "" : text;
}

/** LINUX-NOKEYRING-ENV-KEY: on a computer with no unlocked keyring, Murage
 * saves no key. Shown up front (saveBlocked) and for a refused click. */
export const FLUX_KEYRING_NOTICE = "Murage will not save a Flux Router key yet. This computer has no unlocked keyring, so a saved key would only be hidden, not protected. "
  + "Install and unlock a keyring such as gnome-keyring or KWallet, then restart Murage. "
  + "If you want keys kept as plain text on this computer anyway, start Murage with MURAGE_ALLOW_PLAINTEXT_SECRETS=1.";
/** Added when the place Murage was started from holds a Flux Router key (the environment choice). */
export const FLUX_KEYRING_ENVIRONMENT_LINE = "Murage found a Flux Router key in the place it was started from. Murage uses it only after you choose it here and it can be saved securely.";
/** The opening of main's keyring refusal (electron/secret-storage-policy.mjs LINUX_KEYRING_REQUIRED), bare or wrapped by Electron. It
 * names an environment variable, so serverSentence holds it back as plumbing; it is matched here and answered with local copy. */
const KEYRING_REFUSAL = "Murage will not save this key yet. This computer has no unlocked keyring";
export function keyringRefusal(cause: unknown): boolean {
  const text = (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "")
    .replace(IPC_REJECTION, "").replace(/^Error:\s*/i, "").trim();
  return text.startsWith(KEYRING_REFUSAL);
}

/** What the person is told when one of these actions is refused.
 *
 * This used to be a bare catch, so a refusal the server had explained in
 * plain words arrived as "refresh connections and try again" and there was
 * nothing to refresh: a bot was mid-task. The card's own wording is the
 * fallback, for the failures that carry no sentence worth reading. */
export function fluxActionError(kind: "save" | "test" | "disconnect" | "select", cause: unknown): string {
  if (keyringRefusal(cause)) return FLUX_KEYRING_NOTICE;
  const sentence = serverSentence(cause);
  if (sentence) return sentence;
  if (kind === "test") return "Could not check the model catalog. Try again when Flux Router is available.";
  if (kind === "select") return "The connection could not be selected. Refresh connections and try again.";
  return "The connection could not be changed. Refresh connections and try again.";
}
/** The same for a browser sign-in: the desktop's own sentence, or that it did not finish. */
export function fluxSigninError(cause: unknown): string {
  return keyringRefusal(cause) ? FLUX_KEYRING_NOTICE : serverSentence(cause) || "Sign-in did not finish. Try again, or paste your key instead.";
}
export const fluxDeletesWaitingLine = (count: number): string =>
  `Flux Router has not confirmed ${count === 1 ? "1 delete" : `${count.toLocaleString("en-US")} deletes`} you made in Murage, so it may still keep that content. Murage asks again if you connect the Flux key you used before.`;
export interface FluxRouterConnectionProps {
  configured: boolean | null;
  page?: "overview" | "models";
  revision?: string;
  conflict?: boolean;
  choices?: Array<{ id: string; label: string; enabled: boolean }>;
  onSelect?: (id: string) => Promise<void>;
  onSave: (key: string) => Promise<void>;
  /** One-click browser sign-in (desktop only). Resolves when the key is saved; a refusal throws a plain sentence. */
  onSignin?: () => Promise<void>;
  onCancelSignin?: () => Promise<void> | void;
  onTest: () => Promise<{ modelCount: number; error?: string }>;
  onDisconnect: () => Promise<void>;
  /** The desktop found no unlocked keyring at launch: no key can be saved here. */
  saveBlocked?: "keyring";
  /** Deletes Flux has not accepted that need the key saved before. */
  deletesWaiting?: number;
  benefits?: ReactNode;
  children?: ReactNode;
  overviewConnect?: () => void;
}

const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const button = `min-h-11 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50 ${focus}`;

export function FluxRouterConnection({ configured, page, revision, conflict = false, choices = [], onSelect, onSave, onSignin, onCancelSignin, onTest, onDisconnect, saveBlocked, deletesWaiting = 0, benefits, children, overviewConnect }: FluxRouterConnectionProps) {
  const overview = page === "overview";
  const headingId = page ? "flux-router-name" : "flux-router-heading";
  const selectionRequired = conflict || configured === false && choices.length > 0;
  const showSavedChoices = selectionRequired || choices.length > 1;
  const input = useRef<HTMLInputElement>(null);
  useFrameDraft(() => Boolean(input.current?.value));
  const running = useRef(false);
  const [editing, setEditing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "disconnect" | "select" | "signin" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { const element = input.current; return () => { if (element) element.value = ""; }; }, [editing, configured]);
  const act = async (kind: "save" | "test" | "disconnect") => {
    if (running.current || configured === null) return;
    const key = kind === "save" ? input.current?.value.trim() ?? "" : "";
    if (kind === "save" && !key) { setInvalid(true); setError("Paste your Flux Router key to connect."); input.current?.focus(); return; }
    running.current = true; setBusy(kind); setError(""); setNotice(""); setInvalid(false);
    try {
      if (kind === "save") {
        await onSave(key);
        if (input.current) input.current.value = "";
        setEditing(false); setNotice("Key saved. Test the connection to check its model catalog.");
      } else if (kind === "test") {
        const result = await onTest();
        if (result.error) setError(serverSentence(result.error) || "The model catalog could not be checked. Check your key or try again later.");
        else setNotice(fluxWords().checked);
      } else {
        await onDisconnect(); setDisconnecting(false); setEditing(false); setNotice("Flux Router disconnected.");
      }
    } catch (cause) {
      setError(fluxActionError(kind, cause));
    } finally { running.current = false; setBusy(null); }
  };
  const signin = async () => {
    if (running.current || configured === null || !onSignin) return;
    running.current = true; setBusy("signin"); setError(""); setNotice(""); setInvalid(false);
    try {
      await onSignin();
      setEditing(false); setNotice(t("searchSettings.keySaved"));
    } catch (cause) {
      setError(fluxSigninError(cause));
    } finally { running.current = false; setBusy(null); }
  };
  const cancelEdit = () => { if (input.current) input.current.value = ""; setEditing(false); setError(""); setInvalid(false); };
  const selectExisting = async (id: string) => {
    if (running.current || !onSelect) return;
    running.current = true; setBusy("select"); setError(""); setNotice("");
    try { await onSelect(id); setNotice("Flux Router connection selected. Test its model catalog when you are ready."); }
    catch (cause) { setError(fluxActionError("select", cause)); }
    finally { running.current = false; setBusy(null); }
  };
  const offer = page && configured === false && !selectionRequired;
  const livePage = page === "models" && configured && !selectionRequired && revision;
  const testNote = "Test connection checks the model catalog only. It does not send a model request or verify that a model can answer.";
  const testButton = <button type="button" className="lk-btn" data-kind="secondary" disabled={Boolean(busy) || disconnecting || editing}
    onClick={() => void act("test")}>{busy === "test" ? "Testing catalog…" : livePage ? fluxWords().testNow : "Test connection"}</button>;
  const accountLink = opensPurchasePages() && <a href={configured ? FLUX_ACCOUNT_URL : FLUX_SIGNUP_URL} target="_blank" rel="noopener noreferrer" data-kind="secondary" className={`lk-btn inline-flex items-center gap-1.5 ${focus}`}>
    {livePage ? fluxWords().account : configured ? "Check your Flux Router usage" : "Sign up for Flux Router"}<ExternalLink size={13} aria-hidden="true" /></a>;
  const sayInState = livePage && !editing && !disconnecting;
  const heading = offer
    ? <FluxOffer overview={overview} busy={Boolean(busy)} waiting={busy === "signin"} signin={onSignin ? signin : overviewConnect} cancel={onCancelSignin} alternative={overview ? children : undefined}
        paste={() => { if (input.current) input.current.focus(); else setEditing(true); }} failure={invalid ? "" : error} />
    : page && configured && !selectionRequired && revision ? <FluxStatus key={revision} revision={revision} accountLink={livePage ? accountLink : undefined} actions={livePage ? <>
        <p className="mt-2 text-xs text-ink-secondary">{testNote}</p>
        <div className="mt-3">{testButton}</div>
        {sayInState && notice && <p role="status" className="mt-2 text-xs text-success">{notice}</p>}
        {sayInState && error && <p role="alert" className="mt-2 break-words text-xs text-danger">{error}</p>}
      </> : undefined} /> : null;
  if (overview && !editing) return heading;
  return <>
    {!overview && heading}
    {livePage && benefits}
    <section id="flux-router-connection" aria-labelledby={headingId} className={`${page === "models" ? "lk-card" : "rounded-xl border border-accent/40 bg-panel"} min-w-0 p-4 [overflow-wrap:anywhere]`}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <h3 id={headingId}><FluxWordmark /></h3>
      <span id={selectionRequired || (configured && !editing) ? "flux-router-key" : undefined} className="text-[12px] text-ink-secondary">{configured === null ? "Loading connection…" : selectionRequired ? "Choose a saved connection" : configured ? t("searchSettings.keySaved") : "Not connected"}</span>
    </div>
    <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">One key for Flux Router models. Connected apps, such as mail and calendar, also run through Flux Router, whichever model your bots use.</p>
    {saveBlocked === "keyring" && <div id="flux-router-keyring" role="note" className="mt-3 space-y-2 rounded-lg bg-card p-3 text-[13px] leading-relaxed text-ink"><p>{FLUX_KEYRING_NOTICE}</p>{choices.some(choice => choice.id === "legacy-flux-environment") && <p>{FLUX_KEYRING_ENVIRONMENT_LINE}</p>}</div>}
    {showSavedChoices && <div className="mt-4 space-y-3 text-[13px] text-ink"><p>{conflict ? "Different Flux Router keys are saved. Choose the connection to use for Flux models. Saved keys are never displayed." : "Choose a saved connection to use for Flux models. You do not need to enter its key again."}</p><div className="flex flex-wrap gap-2">{choices.map(choice => <button key={choice.id} type="button" className={`${button} break-words text-left`} disabled={Boolean(busy) || !onSelect} onClick={() => void selectExisting(choice.id)}>Use {choice.label}{choice.enabled ? "" : " (currently disabled)"}</button>)}</div></div>}
    {!selectionRequired && (!configured || editing) && <form className="mt-4 space-y-3" onSubmit={event => { event.preventDefault(); void act("save"); }}>
      <label className="block text-[13px] text-ink">{configured ? "New Flux Router key" : "Flux Router key"}<input ref={input} autoFocus={overview} id="flux-router-key" name="flux-router-key" type="password" autoComplete="off" spellCheck={false} maxLength={4096} disabled={Boolean(busy) || configured === null} aria-invalid={invalid || undefined} aria-describedby={invalid ? "flux-router-error" : undefined} onInput={() => { if (invalid) setInvalid(false); }} placeholder="Paste your Flux Router key…" className={`mt-1.5 min-h-11 w-full min-w-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink ${focus}`} /></label>
      {!offer && onSignin && <div className="space-y-2"><div className="flex flex-wrap gap-2"><button type="button" disabled={Boolean(busy) || configured === null} className={`${button} font-medium`} onClick={() => void signin()}>{busy === "signin" ? "Waiting for your browser…" : "Sign in with Flux Router"}</button>{busy === "signin" && <button type="button" className={button} onClick={() => void onCancelSignin?.()}>Cancel sign-in</button>}</div><p className="text-[12px] text-ink-secondary">Opens your browser. Or paste a key below.</p></div>}
      <div className="flex flex-wrap gap-2"><button type="submit" disabled={Boolean(busy) || configured === null} className={`${button} font-medium`}>{busy === "save" ? "Saving…" : configured ? "Replace key" : "Connect"}</button>{editing && <button type="button" disabled={Boolean(busy)} className={button} onClick={cancelEdit}>Cancel</button>}</div>
    </form>}
    {configured && !selectionRequired && !editing && <div className="mt-4 flex flex-wrap gap-2">
      <button type="button" className={button} disabled={Boolean(busy) || disconnecting} onClick={() => { setEditing(true); setNotice(""); setError(""); }}>Replace key</button>
      {!livePage && testButton}
      <button type="button" className={button} disabled={Boolean(busy) || disconnecting} onClick={() => { setDisconnecting(true); setNotice(""); setError(""); }}>Disconnect</button>
    </div>}
    {disconnecting && <div className="mt-3 rounded-lg bg-card p-3 text-[13px] text-ink"><p>Disconnect Flux Router? Connected apps, such as mail and calendar, stop until you connect it again. Bots using Flux models will need another model connection.</p><div className="mt-3 flex flex-wrap gap-2"><button type="button" className={button} disabled={Boolean(busy)} onClick={() => void act("disconnect")}>{busy === "disconnect" ? "Disconnecting…" : "Disconnect Flux Router"}</button><button type="button" className={button} disabled={Boolean(busy)} onClick={() => setDisconnecting(false)}>Keep connected</button></div></div>}
    {!livePage && <><p className="mt-3 text-[12px] leading-relaxed text-ink-secondary">{testNote}</p>{accountLink && <div className="mt-2">{accountLink}</div>}</>}
    {!sayInState && notice && <p role="status" className="mt-2 text-[12px] leading-relaxed text-success">{notice}</p>}
    {deletesWaiting > 0 && <p role="status" data-testid="flux-deletes-waiting" className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{fluxDeletesWaitingLine(deletesWaiting)}</p>}
    {/* The server's sentence can be long and can carry a bot's name, so it
        wraps rather than stretching the card or being clipped by it. */}
    {!sayInState && error && (!offer || editing || invalid) && <p id="flux-router-error" role="alert" className="mt-2 break-words text-[12px] leading-relaxed text-danger">{error}</p>}
    {!overview && children}
  </section>
  {!livePage && benefits}
  </>;
}
