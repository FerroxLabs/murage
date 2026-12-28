// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one Undo toast (L5A, UNDO-HOST-DESIGN.md sections 4 and 8).
// Centred above the composer, clear of the sidebar and phone tabs. It
// never takes focus when it appears; pointer over or focus inside holds the
// 8-second window; Esc or X hides it while the offer keeps its deadline.
// UndoToastHost mounts once, before <main> in DOM order (L4A, App.tsx), so the
// keyboard reaches Undo in a few Tabs.
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { useClearOfComposer, useNoticeTurn } from "@/lib/notice-lane";
import "./undo-toast.css";
import { connectUndoHost, undoHost, useUndoToast, type UndoHold, type UndoHost, type UndoToastView } from "@/lib/undo";

export interface UndoToastProps {
  view: UndoToastView;
  onUndo: (id: number) => void;
  onAction: (id: number) => void;
  onDismiss: () => void;
  onHold?: (reason: UndoHold, on: boolean) => void;
}

/** Measure before useClearOfComposer checks which column the notice occupies. */
export function useToastPlace(frame: RefObject<HTMLElement | null>, shown: boolean) {
  useLayoutEffect(() => {
    const toast = frame.current;
    if (!shown || !toast) return;
    const sidebar = document.querySelector("aside[data-native-view-overlay]");
    const tabs = document.querySelector("[data-phone-tabs]");
    const place = () => {
      const rail = sidebar?.getBoundingClientRect();
      const left = rail && !sidebar?.hasAttribute("inert") ? Math.max(0, rail.right) : 0;
      const room = window.innerWidth - left;
      toast.style.left = `${left + room / 2}px`;
      toast.style.maxWidth = `${Math.min(520, Math.max(0, room - 16))}px`;
      toast.style.setProperty("--tabs", `${tabs?.getBoundingClientRect().height ?? 0}px`);
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    // The phone drawer slides out without changing size.
    const drawer = sidebar && new MutationObserver(place);
    if (sidebar) {
      observer?.observe(sidebar);
      drawer?.observe(sidebar, { attributeFilter: ["inert"] });
    }
    if (tabs) observer?.observe(tabs);
    window.addEventListener("resize", place);
    return () => { observer?.disconnect(); drawer?.disconnect(); window.removeEventListener("resize", place); };
  }, [frame, shown]);
  const clear = useClearOfComposer(frame, shown);
  // The shared lane already leaves 8px above the composer.
  return { left: "50%", bottom: clear.bottom ?? "max(24px, var(--tabs, 0px) + 8px)", marginBottom: clear.bottom == null ? 0 : 4 };
}

const BUTTON = "min-h-11 min-w-11";

/** The card itself: headline, Undo, the optional action, Dismiss, and any lines underneath. */
export function UndoToast({ view, onUndo, onAction, onDismiss, onHold }: UndoToastProps) {
  const frame = useRef<HTMLDivElement>(null);
  const position = useToastPlace(frame, true);
  const split = view.message.indexOf(" · ");
  const Icon = view.detail ? CircleAlert : CircleCheck;
  return (
    <div
      ref={frame}
      data-undo-toast=""
      style={position}
      className="fixed z-[60] lk-toast"
      onPointerEnter={() => onHold?.("pointer", true)}
      onPointerLeave={() => onHold?.("pointer", false)}
      onFocus={() => onHold?.("focus", true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onHold?.("focus", false);
      }}
    >
      <div className="lk-toast-line">
        <Icon size={16} aria-hidden="true" />
        <span dir="auto">{split < 0 ? view.message : <>{view.message.slice(0, split)}<span>{view.message.slice(split)}</span></>}</span>
        {(view.canUndo || view.undoing) && (
          <button
            type="button"
            onClick={() => onUndo(view.id)}
            disabled={view.undoing}
            aria-disabled={view.undoing || undefined}
            className={BUTTON}
          >
            {view.undoing ? t("ux.l5a.undoing") : t("ux.l5a.undo")}
          </button>
        )}
        {view.action && (
          <button type="button" onClick={() => onAction(view.id)} className={`${BUTTON} quiet`}>
            {view.action.label}
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("ux.l5a.dismiss")}
          title={t("ux.l5a.dismiss")}
          className="size-11 quiet"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {view.detail && <p className="mb-1 text-[12px] leading-snug text-ink-secondary">{view.detail}</p>}
      {view.extra.map((line) => (
        <p key={line.id} className="mb-1 text-[12px] leading-snug text-ink-secondary">
          {line.text}
        </p>
      ))}
    </div>
  );
}

/** Mount once, before <main>. Wires the page lifecycle and Cmd/Ctrl+Z and Esc to the host. */
export function UndoToastHost({ host = undoHost }: { host?: UndoHost }) {
  const view = useUndoToast(host);
  // The one floating notice at a time (lib/notice-lane.ts): Undo answers what the person just did, so it goes first.
  const turn = useNoticeTurn("undo", view !== null);
  // Re-render on a language change: the copy comes from t().
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const region = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const hadFocus = useRef(false);

  const card = () => region.current?.querySelector("[data-undo-toast]") ?? null;

  useEffect(() => connectUndoHost(window, host, card), [host]);

  // Focus that was inside the toast goes back where it came from when the toast
  // closes (or when the button that held it goes away).
  useLayoutEffect(() => {
    if (!hadFocus.current) return;
    const active = document.activeElement;
    const node = card();
    if (node && active && node.contains(active)) return;
    if (active && active !== document.body) {
      hadFocus.current = false;
      return;
    }
    if (node) {
      node.querySelector<HTMLElement>("button")?.focus();
      return;
    }
    hadFocus.current = false;
    const target = returnTo.current;
    returnTo.current = null;
    if (target?.isConnected) target.focus();
  });

  return (
    <div
      ref={region}
      role="status"
      aria-live="polite"
      onFocus={(event) => {
        if (!hadFocus.current) {
          const from = event.relatedTarget as HTMLElement | null;
          returnTo.current = from && !event.currentTarget.contains(from) ? from : null;
        }
        hadFocus.current = true;
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
          hadFocus.current = false;
          returnTo.current = null;
        }
      }}
    >
      {view && turn && (
        <UndoToast
          view={view}
          onUndo={(id) => host.undo(id)}
          onAction={(id) => host.runAction(id)}
          onDismiss={() => host.dismiss()}
          onHold={(reason, on) => host.setHold(reason, on)}
        />
      )}
    </div>
  );
}
