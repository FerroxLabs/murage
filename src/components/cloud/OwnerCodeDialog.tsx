// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "One more step.": the 6-digit code an owner browser on a Cloud home types before a high-risk change (src/lib/owner-code.ts
// opens it from api()). Always mounted (App.tsx), shows nothing until a flow is running.
import { escapeCancels, imeComposing } from "@/lib/composer-enter";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { t } from "@/lib/i18n";
import { BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "../ui/BoxShell";
import { Field } from "../ui/Field";
import { Button } from "../ui/Button";
import "../ui/look-more.css";
import { uxCloud } from "@/lib/cloud-ux-copy";
import { getOwnerCodeSession, ownerCodeActions, subscribeOwnerCode, type OwnerCodeSession } from "@/lib/owner-code";

export const CODE_LENGTH = 6;
export const emptyDigits = (): string[] => Array.from({ length: CODE_LENGTH }, () => "");

/** Typing or pasting into box `index`: digits only; several digits (a paste, or the phone's code suggestion) fill from there. */
export function applyDigits(digits: readonly string[], index: number, text: string): { digits: string[]; focus: number } {
  const typed = text.replace(/\D/g, "");
  const next = [...digits];
  if (typed === "") { next[index] = ""; return { digits: next, focus: index }; }
  // A full code lands in the boxes whatever box it was pasted into.
  const start = typed.length >= CODE_LENGTH ? 0 : index;
  let at = start;
  for (const digit of typed) { if (at >= CODE_LENGTH) break; next[at++] = digit; }
  return { digits: next, focus: Math.min(at, CODE_LENGTH - 1) };
}

/** Backspace: clears this box, or when it is already empty steps back and clears the one before. */
export function afterBackspace(digits: readonly string[], index: number): { digits: string[]; focus: number } {
  const next = [...digits];
  if (next[index] !== "") { next[index] = ""; return { digits: next, focus: index }; }
  const back = Math.max(0, index - 1);
  next[back] = "";
  return { digits: next, focus: back };
}

export interface OwnerCodeDialogViewProps {
  session: OwnerCodeSession;
  digits: readonly string[];
  secondsLeft: number;
  onChange(index: number, text: string): void;
  onKey(index: number, event: ReactKeyboardEvent<HTMLInputElement>): void;
  onConfirm(): void;
  onResend(): void;
  onCancel(): void;
  inputRef?(index: number): (element: HTMLInputElement | null) => void;
  rootRef?: React.Ref<HTMLDivElement>;
  onRootKeyDown?(event: ReactKeyboardEvent<HTMLDivElement>): void;
}

export function OwnerCodeDialogView({ session, digits, secondsLeft, onChange, onKey, onConfirm, onResend, onCancel, inputRef, rootRef, onRootKeyDown }: OwnerCodeDialogViewProps) {
  const sending = session.phase === "sending", checking = session.phase === "checking";
  const complete = digits.every((digit) => /^\d$/.test(digit));
  const body = uxCloud("ux.cloud.ownerCode.body").replace("{email}", session.maskedEmail || "your email").replace("{act}", session.act);
  return (
    <div className="overlay-inset fixed inset-x-0 top-0 z-[60] flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 min-[520px]:p-4">
      <div ref={rootRef} role="dialog" aria-modal="true" aria-labelledby="owner-code-title" aria-describedby="owner-code-body" onKeyDown={onRootKeyDown}
        className={`${BOX_FRAME} lk-dialog max-h-full w-full max-w-[440px] max-[520px]:h-full max-[520px]:max-w-none max-[520px]:rounded-none`}>
        <BoxHead className="lk-dialog-head">
          <h2 id="owner-code-title" className="lk-dialog-title">{uxCloud("ux.cloud.ownerCode.title")}</h2>
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <p id="owner-code-body" className="text-ink-secondary">{sending && session.maskedEmail === "" ? uxCloud("ux.cloud.ownerCode.sending") : body}</p>
          <Field label={uxCloud("ux.cloud.ownerCode.groupLabel")} ref={inputRef?.(0)} value={digits.join("")}
            className="mt-4 w-full" onChange={event => onChange(0, event.target.value)} onKeyDown={event => onKey(0, event)}
            type="text" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" disabled={sending || checking}
            aria-invalid={!!session.error} aria-describedby="owner-code-error" />
          <p id="owner-code-error" role="alert" className="lk-meta mt-2 text-danger">{session.error}</p>
          <Button kind="quiet" onClick={onResend} disabled={secondsLeft > 0 || sending || checking}>{uxCloud("ux.cloud.ownerCode.resend")}</Button>
          {secondsLeft > 0 && <p className="lk-meta">{uxCloud("ux.cloud.ownerCode.resendWait").replace("{seconds}", String(secondsLeft))}</p>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <Button kind="quiet" onClick={onCancel}>{uxCloud("ux.cloud.ownerCode.cancel")}</Button>
          <Button kind="primary" onClick={onConfirm} disabled={!complete || sending || checking}>
            {checking ? uxCloud("ux.cloud.ownerCode.checking") : t("ux.face-g6c.continue")}
          </Button>
        </BoxFoot>
      </div>
    </div>
  );
}

/** Mounted once for the whole app. Renders nothing unless a code step is running. */
export function OwnerCodeDialog() {
  const session = useSyncExternalStore(subscribeOwnerCode, getOwnerCodeSession, getOwnerCodeSession);
  if (!session) return null;
  return <OwnerCodeDialogOpen session={session} />;
}

function OwnerCodeDialogOpen({ session }: { session: OwnerCodeSession }) {
  const [digits, setDigits] = useState<string[]>(emptyDigits);
  const [now, setNow] = useState(() => Date.now());
  const inputs = useRef<Array<HTMLInputElement | null>>([]);
  const root = useRef<HTMLDivElement | null>(null);
  const focusBox = (index: number) => { inputs.current[index]?.focus(); inputs.current[index]?.select(); };

  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 500); return () => window.clearInterval(timer); }, []);
  useEffect(() => { if (session.phase === "ready") focusBox(0); }, [session.phase, session.error]);
  useEffect(() => { if (session.error) setDigits(emptyDigits()); }, [session.error]);

  const confirm = () => {
    const code = digits.join("");
    if (session.phase === "ready" && /^\d{6}$/.test(code)) ownerCodeActions.submit(code);
  };
  const onChange = (_index: number, text: string) => setDigits(applyDigits(emptyDigits(), 0, text).digits);
  const onKey = (_index: number, event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !imeComposing(event.nativeEvent)) { event.preventDefault(); confirm(); }
  };
  // Escape cancels. Tab stays inside the dialog.
  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (escapeCancels(event)) { event.preventDefault(); event.stopPropagation(); ownerCodeActions.cancel(); return; }
    if (event.key !== "Tab") return;
    const items = Array.from(root.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])") ?? []);
    if (items.length === 0) { event.preventDefault(); return; }
    const first = items[0]!, last = items[items.length - 1]!, active = document.activeElement;
    if (event.shiftKey && (active === first || !root.current?.contains(active))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || !root.current?.contains(active))) { event.preventDefault(); first.focus(); }
  };
  const secondsLeft = Math.max(0, Math.ceil((session.resendAt - now) / 1000));
  return <OwnerCodeDialogView session={session} digits={digits} secondsLeft={secondsLeft} onChange={onChange} onKey={onKey} onConfirm={confirm} onResend={() => ownerCodeActions.resend()} onCancel={() => ownerCodeActions.cancel()}
    inputRef={(index) => (element) => { inputs.current[index] = element; }} rootRef={root} onRootKeyDown={onRootKeyDown} />;
}
