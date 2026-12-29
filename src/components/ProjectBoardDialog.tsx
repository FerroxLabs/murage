// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "./LayerSurface";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { t } from "@/lib/i18n";
import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { returnFocus } from "@/lib/return-focus";
import { BOX_FRAME, BOX_DIALOG, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import "./project-board.css";
import { X } from "lucide-react";
import { IconButton } from "./ui/Button";
import "./ui/look-more.css";
export const BOARD_BUTTON = "lk-btn";
export const BOARD_INPUT = "lk-field w-full";
/** The side sheet is pinned to the right edge, so it skips box-dialog's centring and takes its own keyboard rule from project-board.css. */
const BOARD_SIDE = "project-board-side min-h-0 overflow-clip open:flex open:flex-col";
/** Native modal dialogs trap focus, make the underlying board inert and keep
 * Escape local to the topmost sheet, including nested phone pickers. */
export function ProjectBoardDialog({ layerLifecycle, native: isNative = true, size = 560, title, children, actions, onClose: requestedClose, side = false, bottom = false, returnFocusRef }: { title: string; children: ReactNode; actions?: ReactNode; size?: 440 | 560 | 720; onClose: () => void; side?: boolean; bottom?: boolean; returnFocusRef?: RefObject<HTMLElement | null> } & { layerLifecycle?: LoadedLayerProps; native?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), heading = useId();
  const native = useNativeDialogLayer(ref, { name: "project-board", returnFocusTo: layerLifecycle?.opener ?? returnFocusRef?.current, lease: layerLifecycle?.lease, returnTo: target => returnFocus(target as Element | null) });
  const onClose = () => isNative ? native.dismiss(requestedClose) : requestedClose();
  const layerRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(layerRef, !isNative, { name: "new-project-dialog", kind: "dialog", returnFocusTo: layerLifecycle?.opener ?? returnFocusRef?.current, lease: layerLifecycle?.lease, onEscape: onClose });
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    if (isNative) native.show();
  }, [returnFocusRef, isNative]);
  const content = <>
    <BoxHead className="lk-dialog-head"><h2 id={heading} className="lk-dialog-title min-w-0 break-words">{title}</h2><IconButton icon={X} name={t("projects.dialog.closeTitled", { title })} onClick={onClose} /></BoxHead>
    <BoxBody className="lk-dialog-body">{children}</BoxBody>
    {actions && <BoxFoot className="lk-dialog-foot">{actions}</BoxFoot>}
  </>;
  if (!isNative) return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-4" onMouseDown={event => event.target === event.currentTarget && onClose()}><div ref={layerRef} role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1} data-size={size} style={{ width: size }} className={`${BOX_FRAME} lk-dialog max-h-[calc(var(--vvh,100dvh)-2rem)] max-w-full`}>{content}</div></div></LayerSurface>;
  return <dialog ref={ref} aria-modal="true" aria-labelledby={heading} onCancel={e => { if (e.target === e.currentTarget) { e.preventDefault(); close.current(); } }} data-size={size} className={`project-board-dialog ${side ? "" : "lk-dialog"} ${side ? BOARD_SIDE : BOX_DIALOG} ${bottom ? "project-board-bottom" : ""}`}>
{content}
  </dialog>;
}
