// The key gates account actions. Browsing saved app descriptions is local.
import { t } from "@/lib/apps-words-pack";
import { ExternalLink } from "lucide-react";
import { Notice } from "./ui/Notice";

/** The facts the lock reads, as GET /api/config reports them. Presence only:
 * no key ever reaches the renderer. */
export interface ConnectedAppsLockConfig {
  composio: { configured: boolean; mode?: "managed" | "unavailable"; migration?: { state?: string }; broker?: "flux" | "legacy" | null; ownKeyRetired?: boolean };
  flux?: { configured: boolean };
}

export type ConnectedAppsLockState = "unknown" | "locked" | "unlocked";

/** Whether the connected-apps panel is locked, from what the server already
 * told the store. Pure, so each branch is testable without a renderer.
 *
 *   unknown  — GET /api/config has not answered yet; the panel fetches
 *              nothing and paints a loading line until it has.
 *   unlocked — a Flux Router key exists; the panel can check connection status.
 *   locked   — no Flux Router key. Only the saved app list is read. */
export function connectedAppsLockState(config: ConnectedAppsLockConfig | null | undefined): ConnectedAppsLockState {
  if (!config) return "unknown";
  return hasFluxKey(config) ? "unlocked" : "locked";
}

export function hasFluxKey(config: ConnectedAppsLockConfig | null | undefined) {
  return config?.flux?.configured === true;
}

/** What the catalog is called, in the one wording the product uses for it.
 *
 * It lived in SetupChecklist.tsx, which is a first-run panel and can go away;
 * the claim outlives it, so it is stated here, beside the catalogue it
 * describes. Named apps, not a vendor: people recognise Gmail and Slack, and
 * the company behind the catalog is not something they bought. */
export const APPS_CLAIM = "apps, including Gmail, Slack, Notion and GitHub";

/** Where the key is typed, so the lock's button can land the cursor in the
 * field rather than at the top of a settings page. */
export const FLUX_KEY_FIELD_SELECTOR = 'input[name="flux-router-key"]:not([disabled])';

/** Put the cursor in a settings field once it exists and is enabled.
 *
 * The settings dialog mounts a render after the store action that opens it,
 * and the Flux key field stays disabled until GET /api/flux-connection has
 * answered, so this waits — bounded — for the field to become usable rather
 * than focusing a control that would refuse the focus. Returns a cancel. */
export function focusSettingsField(
  selector: string,
  options: { doc?: Document; timeoutMs?: number } = {},
): () => void {
  const doc = options.doc ?? (typeof document === "undefined" ? null : document);
  if (!doc) return () => {};
  const timeoutMs = options.timeoutMs ?? 8_000;
  let done = false;
  let observer: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (done) return;
    done = true;
    observer?.disconnect();
    if (timer !== null) clearTimeout(timer);
  };
  const attempt = () => {
    if (done) return;
    const field = doc.querySelector<HTMLElement>(selector);
    if (!field) return;
    stop();
    field.scrollIntoView?.({ block: "center" });
    field.focus();
  };
  attempt();
  if (done) return stop;
  if (typeof MutationObserver === "function" && doc.body) {
    observer = new MutationObserver(attempt);
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
  }
  timer = setTimeout(stop, timeoutMs);
  return stop;
}

/** Someone who once saved a key of their own: it is kept, unused. Until they
 * connect through Flux Router the page says so in one quiet line. Pure, so
 * the rule is testable without a renderer. */
export function showOwnKeyRetiredLine(config: ConnectedAppsLockConfig | null | undefined, options: { anyConnected?: boolean } = {}): boolean {
  // Gone only once an app is actually connected through Flux Router, not as
  // soon as the broker answers: a person with no Flux connections still needs it.
  return config?.composio?.ownKeyRetired === true && options.anyConnected !== true;
}

/** The one quiet line. Not a modal, not a banner: a sentence that goes away
 * the moment their apps run through Flux Router. */
export function OwnKeyRetiredLine() {
  return (
    <p data-own-key-retired="" className="mx-6 mb-1 mt-2 text-[12px] text-ink-secondary sm:mx-8">
      {t("connectedApps.ownKeyRetired")}
    </p>
  );
}

/** One headline, one line, one button. `retired`: this
 * install's apps were on Murage's original service, which has ended, so the
 * headline says that instead of offering apps as if for the first time. */
export function ConnectedAppsLock({ onAddFluxKey, retired = false, compact = false }: { onAddFluxKey: () => void; retired?: boolean; compact?: boolean }) {
  const title = t(retired ? "connectedApps.lock.retiredTitle" : "plugins.catalog.need");
  const text = t(retired ? "connectedApps.lock.retiredBody" : "plugins.catalog.why");
  const action = <button type="button" data-connected-apps-lock-primary="" onClick={onAddFluxKey}
    className="inline-flex min-h-9 items-center gap-2 rounded-xl bg-accent px-3.5 py-2 text-[13px] font-semibold text-accent-ink hover:brightness-110 focus-visible:ring-2 focus-visible:ring-focus">
    <ExternalLink size={15} aria-hidden="true" />{t("connectedApps.flux.legacyConnect")}
  </button>;
  if (compact) return <div data-connected-apps-lock="" className="mb-4"><Notice tone="warn" title={title} text={text} action={action} /></div>;
  return (
    <div data-connected-apps-lock="" role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-[14px] border border-ink-secondary bg-card p-3.5">
      <div className="min-w-0 flex-[1_1_18rem]">
        <p className="text-sm font-semibold text-ink">{title}</p>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{text}</p>
      </div>
      {action}
    </div>
  );
}
