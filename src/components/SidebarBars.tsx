// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The bar at the foot of the sidebar's list (1.0.29): what a move or a file drop did. It leaves after 8 seconds, not while
// it is pointed at or holds focus, or with the next move. Work in progress stays until it ends, a failure until it is closed.
import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { t } from "@/lib/i18n";

export interface Bar {
  id: number; text: string; busy?: boolean; error?: boolean; undo?: (id: number) => void;
  files?: boolean;
}
const BAR_MS = 8000;
/** Limit the time a pointer can hold a file Undo open. */
const HOLD_MS = 5 * 60_000;

export function useSidebarBars() {
  const [bars, setBars] = useState<Bar[]>([]);
  const count = useRef(0);
  const show = useCallback((bar: Omit<Bar, "id">, id = ++count.current) => {
    setBars(before => [...before.filter(other => other.id !== id && (other.busy || other.error)), { ...bar, id }]);
    return id;
  }, []);
  const close = useCallback((id: number) => setBars(before => before.filter(bar => bar.id !== id)), []);
  const expire = useCallback((id: number) => {
    setBars(before => before.flatMap(bar => bar.id !== id ? [bar] : bar.error ? [{ ...bar, undo: undefined }] : []));
  }, []);
  useEffect(() => {
    const leave = () => setBars(before => before.filter(bar => !bar.files));
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, []);
  return { bars, show, close, expire };
}

export function SidebarBars({ bars, rail, onClose, onExpire }: { bars: Bar[]; rail: boolean; onClose: (id: number) => void; onExpire: (id: number) => void }) {
  if (!bars.length) return null;
  return <div className="sb-bars" data-rail={rail ? "" : undefined}><div>{bars.map((bar) => <OneBar key={bar.id} bar={bar} onClose={() => onClose(bar.id)} onExpire={() => onExpire(bar.id)} />)}</div></div>;
}

function OneBar({ bar, onClose, onExpire }: { bar: Bar; onClose: () => void; onExpire: () => void }) {
  const [held, setHeld] = useState(false);
  const expire = useRef(onExpire);
  expire.current = onExpire;
  const waits = Boolean(bar.files && bar.undo);
  const time = bar.busy || (bar.error && !waits) || (held && !waits) ? null : held ? HOLD_MS : BAR_MS;
  useEffect(() => {
    if (time === null) return;
    const timer = setTimeout(() => expire.current(), time);
    return () => clearTimeout(timer);
  }, [time, bar.text]);
  return <div className="sb-bar" role={bar.error ? "alert" : undefined} data-error={bar.error ? "" : undefined}
    onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
    <span className="sb-bar__text">{bar.text}</span>
    {bar.undo && <button type="button" data-sidebar-undo="" className="sb-bar__undo" onClick={() => bar.undo!(bar.id)}>Undo</button>}
    {bar.error && <button type="button" className="sb-act" aria-label={t("allChats.close")} title={t("allChats.close")} onClick={onClose}><X size={15} /></button>}
  </div>;
}
