// Auto-update surface, driven by the preload's updater bridge. Renders nothing in the browser/dev (no bridge), on the phone
// app, and while idle/checking. Two frames, one content (UpdateCardBody):
// - the centred card, opened from the round button beside the account menu (UpdateIndicator);
// - the pop-up: comes up by itself when a download starts, stays through to the restart, and never takes focus or sits over
//   the composer. A download always shows here, so the card never holds the app while one runs. It sits above the sidebar
//   footer, under menus; while a modal window is open (What's New after an update: canary 1.0.16 on a Mac had the pop-up
//   behind it) it moves inside that window as a top-layer popover, so it shows above it and its buttons work.
// All of it is the same state machine as the button: everything reads useUpdaterState, and only "is the card open" and how the
// pop-up stands are shared (lib/update-card.ts). The install path (hand-off, deferred backup) is untouched.
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "./LayerSurface";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Band, useBandOutlet } from "./ui/Band";
import { Button } from "./ui/Button";
import { CircleArrowUp, Download, Loader2, X } from "lucide-react";
import { useUpdaterState, type UpdaterState } from "@/lib/updater";
import { createPortal } from "react-dom";
import { closeUpdateCard, closeUpdatePopup, installerOffer, popupFocusReturn, updatePopupPlace, useUpdateCardOpen, useUpdatePopup, useUpdatePopupAnchor, type UpdatePopupPlace } from "@/lib/update-card";
import { openInstallerPage } from "@/lib/open-external";
import { watchModalWindow } from "@/lib/modal-window";
import { focusableWithin } from "@/lib/focus-trap";
import { useUndoToast } from "@/lib/undo";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { releaseHighlights } from "@/lib/release-highlights";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import { useOlderDrafts } from "@/lib/drafts";
import { useNoticeTurn } from "@/lib/notice-lane";
import "./ui/look.css";
import "./update-banner.css";

// electron-updater surfaces failures as a whole HTTP dump — status line,
// every response header, stack trace. That is unreadable in a 300px popup,
// so name the two cases that actually happen and clip anything else to its
// first line.
function friendlyError(message?: string): string {
  if (!message) return "Something went wrong.";
  if (/cannot find .*\.yml|404/i.test(message))
    return "No update has been published for this platform yet.";
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|net::/i.test(message))
    return "Couldn't reach the update server.";
  return message.split("\n")[0].slice(0, 140);
}

export function UpdateBanner() {
  // Mounted beside the terms gate, outside Shell, so it follows a language change itself.
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const s = useUpdaterState();
  const cardOpen = useUpdateCardOpen();
  const popupUp = useUpdatePopup(s);
  const status = s?.status;
  // The pop-up floats in the bottom-left corner: it waits while a notice above it is up (lib/notice-lane.ts), never stacks.
  const popupTurn = useNoticeTurn("update", Boolean(popupUp && s && s.status !== "idle" && s.status !== "checking" && !(cardOpen && status !== "downloading")));
  // Closing is just closing: the round button stays while there is anything to do.
  const dismiss = () => {
    closeUpdateCard();
    closeUpdatePopup(status);
  };
  // The card hands a download over to the pop-up, so pressing Download never leaves the app held behind a scrim.
  const cardShows = cardOpen && status !== "downloading";
  useEffect(() => {
    if (cardOpen && status === "downloading") closeUpdateCard();
  }, [cardOpen, status]);
  if (!s || s.status === "idle" || s.status === "checking") return null;
  if (cardShows) return <UpdateCardLayer s={s} dismiss={dismiss} />;
  return popupUp && popupTurn ? <UpdatePopup s={s} onDismiss={dismiss} /> : null;
}
/** Mount with the visible card so the action opener belongs to this activation. */
function UpdateCardLayer({ s, dismiss }: { s: UpdaterState; dismiss: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null);
  const busy = s.status === "installing";
  const layer = useFocusTrap(cardRef, true, { name: "update-card", kind: "dialog", initialFocus: null, fallbackFocus: '[data-testid="update-indicator"]', onEscape: () => { if (!busy) dismiss(); } });
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-0 flex items-center justify-center p-4" data-testid="update-card-layer">
      <div className="absolute inset-0 bg-black/40" onMouseDown={() => { if (!busy) dismiss(); }} />
      <div ref={cardRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={updateTitle(s)} data-testid="update-card" className={cn(BOX_FRAME, "update-banner animate-panel-in relative !w-[440px] max-[520px]:!w-full max-h-[calc(var(--vvh,100dvh)-2rem)] max-w-full pb-4 focus:outline-none")}>
        <UpdateCardBody s={s} onDismiss={dismiss} />
      </div>
    </div>
  </LayerSurface>;
}

/** The open modal window the pop-up lives in (the one opened last), kept current as windows open and close. The same watch as
 * the "?" help tab (lib/modal-window.ts). */
function useModalHost(): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => watchModalWindow(setHost), []);
  return host;
}

function popupPosition(anchor: HTMLElement | null): UpdatePopupPlace {
  const rect = anchor?.getBoundingClientRect();
  // Off to the left means the drawer is shut.
  const footer = rect && rect.left >= 0 ? rect : null;
  const toastHeight = document.querySelector("[data-undo-toast]")?.getBoundingClientRect().height ?? 0;
  return updatePopupPlace({ footer, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, toastHeight });
}

/** Bottom-left, no scrim, no focus. With no modal window open it is a fixed box under menus and overlays (z-40), as before.
 * While a modal window is open (What's New included) it lives inside that window as a manual popover, so it is drawn in the top
 * layer above it and is not inert there. Moves up for the Undo toast. */
function UpdatePopup({ s, onDismiss }: { s: UpdaterState; onDismiss: () => void }) {
  const band = useBandOutlet();
  const toast = useUndoToast();
  const frame = useRef<HTMLElement>(null);
  const host = useModalHost();
  const footer = useUpdatePopupAnchor();
  // A new home is a new element: show it again, after any window that just opened, so it is the top of the top layer.
  useLayoutEffect(() => {
    if (!host) return;
    try { frame.current?.showPopover(); } catch { /* already shown, or no popover support: it stays a fixed box */ }
  }, [host]);
  // Where focus was before a keyboard came in, so closing can hand it back there.
  const origin = useRef<HTMLElement | null>(null);
  // It never reaches for focus, but a keyboard that came in and closed it must not be dropped on the page (or on an inert one).
  const close = () => {
    const popup = frame.current;
    const held = popup?.contains(document.activeElement) ?? false;
    onDismiss();
    if (!held) return;
    const choices = popupFocusReturn<HTMLElement>({
      host,
      origin: origin.current,
      inHost: (element) => host?.contains(element) ?? false,
      inPopup: (element) => popup?.contains(element) ?? false,
      hostControls: () => (host ? (focusableWithin(host) as HTMLElement[]) : []),
      button: () => document.querySelector<HTMLElement>('[data-testid="update-indicator"], [data-testid="update-button"]'),
    });
    // The first that really takes focus: one that turned disabled or hidden meanwhile does not, so the next is tried.
    for (const back of choices) {
      if (back === host && !host.hasAttribute("tabindex")) host.tabIndex = -1;
      back.focus();
      if (document.activeElement === back) break;
    }
  };
  const [place, setPlace] = useState(() => typeof document === "undefined" ? undefined : popupPosition(footer));
  useLayoutEffect(() => {
    const anchor = footer ?? document.querySelector<HTMLElement>("[data-update-popup-anchor]");
    const measure = () => setPlace(popupPosition(anchor));
    measure();
    const footerResize = anchor && typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    if (anchor) footerResize?.observe(anchor);
    window.addEventListener("resize", measure);
    return () => {
      footerResize?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [toast, footer]);
  if (band && !host && s.action !== "backup-failed" && (s.status === "available" || s.status === "downloaded") && !installerOffer(s)) {
    return <UpdateCardBody s={s} onDismiss={close} band />;
  }
  const popup = (
    <section
      ref={frame}
      popover={host ? "manual" : undefined}
      aria-label={t("updates.title")}
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) origin.current = from;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Inside a dialog, Escape here closes the pop-up only, not the dialog under it.
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      data-testid="update-popup"
      style={place}
      className={cn(BOX_FRAME, "update-banner animate-panel-in fixed inset-auto z-40 m-0 w-auto max-h-[calc(var(--vvh,100dvh)-1.5rem)] p-0 text-ink")}
    >
      <BoxBody className="pb-4">
        <UpdateCardBody s={s} popup onDismiss={close} />
      </BoxBody>
    </section>
  );
  return host ? createPortal(popup, host) : popup;
}

function updateTitle(s: UpdaterState): string {
  if (s.status === "downloaded" && s.action === "backup-failed") return t("updates.backupStopped", { version: s.version ?? "" });
  const installing = s.status === "installing";
  const deferred = s.status === "deferred";
  const handoff = s.installMode === "handoff";
  const verificationRefused = s.status === "error" && s.action === "download-from-murage";
  const installer = installerOffer(s);
  return installer ? t("updates.installerTitle", { version: installer.version }) : verificationRefused ? t("updates.title") : deferred ? "Update waiting for backup" : s.status === "available"
    ? `Murage ${s.version} is available`
    : s.status === "downloading"
      ? `Downloading ${s.version ?? "update"}…`
      : s.status === "downloaded"
        ? `${s.version} is ready`
        : installing
          ? handoff
            ? "Opening a terminal…"
            : "Restarting to update…"
          : s.status === "handed-off"
            ? "Finish in a terminal"
            : "Update could not finish";
}

// What the pop-up reads out: tens of percent, so a screen reader is not talking over the owner for the whole download.
const spokenPercent = (percent: number) => `${Math.floor(percent / 10) * 10}%`;

/** The content of both frames. In the pop-up it drops the highlights (the card has them) and can always be closed. */
function UpdateCardBody({ s, popup = false, band = false, onDismiss }: { s: UpdaterState; popup?: boolean; band?: boolean; onDismiss: () => void }) {
  // A click has to go renderer → main → broadcast before the real status
  // arrives. Latch the pressed button as busy on the same frame so it greys
  // out immediately; the incoming status clears the latch.
  const [pending, setPending] = useState<"download" | "install" | "check" | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const openPage = (url: string) => {
    setOpenFailed(false);
    Promise.resolve(window.muragebox?.openExternal?.(url)).catch(() => setOpenFailed(true));
  };
  const status = s.status;
  useEffect(() => setPending(null), [status]);
  const highlights = releaseHighlights(s.releaseNotesText);
  const updater = window.muragebox!.updater!;

  // while busy the card owns the moment: no second click, and no dismissing it (the pop-up can always go)
  const installing = s.status === "installing";
  const deferred = s.status === "deferred";
  const busy = s.status === "downloading" || installing;
  // Ubuntu system packages can't be swapped under a running app, so the
  // command is copied and a terminal opens; the user finishes there.
  // Nothing restarts, and the card has to stop promising that it will.
  const handoff = s.installMode === "handoff";
  const verificationRefused = s.status === "error" && s.action === "download-from-murage";

  const installer = installerOffer(s);
  const backupFailed = s.status === "downloaded" && s.action === "backup-failed";
  const installActions = <>
          {s.status === "available" && (
            <button
              onClick={() => {
                setPending("download");
                void updater.download().finally(() => setPending(null));
              }}
              disabled={pending !== null}
              className="lk-btn" data-kind={band ? "secondary" : "primary"}
            >
              {pending === "download" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> Starting…
                </>
              ) : t("updates.download")}
            </button>
          )}
          {backupFailed && (
            <button disabled={pending !== null} className="flex-1 rounded-lg px-2 py-1.5 text-[13px] font-medium hover:bg-control disabled:text-ink-secondary"
              onClick={() => {
                setPending("install");
                void updater.install(true).finally(() => setPending(null));
              }}>{t("updates.withoutBackup")}</button>
          )}
          {s.status === "downloaded" && (
            <button
              onClick={() => {
                setPending("install");
                void updater.install(false).finally(() => setPending(null));
              }}
              disabled={pending !== null}
              className="lk-btn" data-kind={band ? "secondary" : "primary"}
            >
              {pending === "install" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> {handoff ? "Opening…" : "Restarting…"}
                </>
              ) : handoff ? "Install" : t(backupFailed ? "updates.retry" : "updates.restart")}
            </button>
          )}
  </>;
  const older = useOlderDrafts();
  const draftWarning = older && t(older === "older" ? "composer.olderDrafts" : "composer.olderDraftsError");
  if (band) return <Band priority="update" icon={Download} data-testid="update-popup"
    title={s.version ? t("ux.face-g6c.band.update.title", { version: s.version }) : updateTitle(s)}
    text={draftWarning || t("ux.face-g6c.band.update.works")} action={installActions}
    later={<Button kind="quiet" disabled={pending !== null} onClick={onDismiss}>{t("updates.later")}</Button>} onClose={onDismiss} />;
  const title = updateTitle(s);
  const subtitle = s.action === "metered" ? t("updates.metered") : backupFailed ? t("updates.backupKept") :
    installer ? t("updates.installerSteps", { version: installer.version }) : verificationRefused ? t("updates.verificationRefused") : deferred ? "This update is waiting for the pre-upgrade backup flow. Review Settings → Backups and storage if it needs attention." : s.status === "available"
      ? "A newer version is ready to download."
      : s.status === "downloading"
        ? // no percent yet means the transfer hasn't reported in — don't imply 0
          s.percent == null
          ? "Starting download…"
          : `${Math.round(s.percent)}%`
        : s.status === "downloaded"
          ? handoff
            ? "Copy the install command and open a terminal."
            : "Restart to finish updating."
          : installing
            ? handoff
              ? "Copying the command…"
              : "Murage will reopen in a moment."
            : s.status === "handed-off"
              ? s.terminalOpened
                ? "Command copied. Paste it in the terminal that opened."
                : "Command copied. Paste it in a terminal to finish."
              : friendlyError(s.message);

  // The pop-up is a status region, except for an error, which stays the alert it is on the card.
  const liveRegion = popup && s.status !== "error";
  const counting = popup && s.status === "downloading" && s.percent != null;

  return (
    <>
      <BoxHead className="items-start justify-start gap-[12px] px-[16px] pt-4">
        <span className="flex size-[28px] shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
          <CircleArrowUp size={16} aria-hidden />
        </span>
        <div className="min-w-0 flex-1" role={liveRegion ? "status" : undefined} aria-live={liveRegion ? "polite" : undefined}>
          <div className="text-[13px] font-medium text-ink">{title}</div>
          <div className="lk-meta break-words" role={s.status === "error" ? "alert" : deferred && !liveRegion ? "status" : undefined} title={subtitle} aria-hidden={counting || undefined}>
            {subtitle}
          </div>
          {counting && <span className="sr-only">{spokenPercent(s.percent!)}</span>}
          {s.status === "downloading" && (
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-control">
              <div
                className={cn(
                  "h-full rounded-full bg-accent transition-[width]",
                  // before the first progress report, a sliver that breathes beats
                  // a zero-width bar that looks stalled
                  s.percent == null && "w-1/4 animate-pulse",
                )}
                style={s.percent == null ? undefined : { width: `${Math.min(100, Math.max(0, s.percent))}%` }}
              />
            </div>
          )}
        </div>
        {(popup || !busy) && (
          <button
            onClick={onDismiss}
            className="lk-btn" data-kind="quiet" data-icon-only=""
            title={t("ux.l5a.dismiss")}
            aria-label={t("ux.l5a.dismiss")}
          >
            <X size={16} aria-hidden />
          </button>
        )}
      </BoxHead>

      <BoxBody className="px-4">
        {draftWarning && <p role="status" className="text-[13px] text-ink-secondary">{draftWarning}</p>}
      {!popup && highlights.length > 0 && !verificationRefused && s.status !== "error" && (
        <div className="mt-3" data-testid="update-highlights">
          <div className="text-[12px] font-medium text-ink-secondary">{t("updates.whatsNew")}</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[12.5px] text-ink">
            {highlights.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      )}

      {s.status === "handed-off" && s.command && (
        <code className="mt-2.5 block overflow-x-auto rounded-lg bg-control px-2 py-1.5 font-mono text-[11.5px] whitespace-pre text-ink-secondary">
          {s.command}
        </code>
      )}

      {openFailed && <div role="alert" className="mt-2.5 text-[12px] text-danger">{t(installer ? "updates.openFailed" : "modelSignIn.error.browser")}</div>}
      </BoxBody>

      {installing && (
        <BoxFoot className="flex-wrap px-4 pt-4">
          <button
            disabled
            className="lk-btn" data-kind="primary"
          >
            <Loader2 size={13} className="animate-spin" /> {handoff ? "Opening…" : "Restarting…"}
          </button>
        </BoxFoot>
      )}

      {!busy && !deferred && (
        <BoxFoot className="flex-wrap px-4 pt-4">
          <button
            onClick={onDismiss}
            disabled={pending !== null}
            className="lk-btn" data-kind="quiet"
          >
            {/* after a hand-off there is nothing left to postpone */}
            {s.status === "handed-off" ? "Done" : t("updates.later")}
          </button>
          {installActions}
          {installer && <button onClick={() => void openInstallerPage(installer.url, setOpenFailed)} className="lk-btn" data-kind="primary">{t("updates.downloadInstaller", { version: installer.version })}</button>}
          {s.status === "error" && !installer && (
            <button
              onClick={() => {
                if (verificationRefused) {
                  openPage("https://murage.ai/download");
                  return;
                }
                setPending("check");
                void updater.retry().finally(() => setPending(null));
              }}
              disabled={pending !== null}
              className="lk-btn" data-kind="primary"
            >
              {verificationRefused ? t("updates.downloadFromMurage") : pending === "check" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> Trying again…
                </>
              ) : (
                t("updates.retry")
              )}
            </button>
          )}
        </BoxFoot>
      )}
    </>
  );
}
