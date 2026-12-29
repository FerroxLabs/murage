// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef } from "react";
import { useFocusTrap } from "@/lib/focus-trap";
import { useStore } from "@/state/store";
import { LayerSurface } from "@/components/LayerSurface";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { CreationWindow } from "@/components/NewFromTemplateDialog";
import type { TeamImportResult } from "@/components/TeamLibraryPanel";

// Today and Done keep their bottom-sheet placement above the phone keyboard.
export const HIRE_BACKDROP = "overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 in-[[data-skin=light]]:bg-black/30 max-md:items-end";
export const HIRE_BOX = "max-h-[min(720px,calc(var(--vvh,100dvh)-32px))] w-[min(640px,calc(100vw-32px))] max-md:max-h-[min(85dvh,calc(var(--vvh,100dvh)-0.5rem))] max-md:w-full max-md:rounded-b-none max-md:border-x-0 max-md:border-b-0";

export interface HireBotDialogProps {
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
  onTemplateCreated?: (result: TeamImportResult) => void;
  layerLifecycle?: LoadedLayerProps;
}

export function HireBotDialog({ layerLifecycle, onClose, onTemplateCreated, returnFocusTo }: HireBotDialogProps) {
  const { dispatch } = useStore();
  const dialog = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialog, true, { name: "hire-bot", kind: "dialog", initialFocus: "#hire-bot-job", onEscape: onClose, returnFocusTo: layerLifecycle?.opener ?? returnFocusTo ?? undefined, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div className={HIRE_BACKDROP} data-phone-bottom-sheet onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <CreationWindow dialogRef={dialog} className={HIRE_BOX} kind="bot" onClose={onClose}
      onBlank={() => { dispatch({ type: "newBot" }); onClose(); }}
      onOpenFile={() => { dispatch({ type: "showTeamLibrary", tab: "import" }); onClose(); }}
      onCreated={(result) => { onTemplateCreated?.(result); onClose(); }}
    />
  </div></LayerSurface>;
}
