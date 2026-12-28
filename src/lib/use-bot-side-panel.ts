// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whether "{name}'s settings" stands beside the chat. One panel at a time: it closes the computer, the Inspector and the
// files beside the chat, and gives way when one of them opens or the chat turns to another bot.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "@/state/store";

export function useBotSidePanel(botId: string) {
  const { state, dispatch } = useStore();
  const [openFor, setOpenFor] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** "...", at every width: a window made narrow while the panel was open has neither the opener nor the button any more. */
  const more = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = openFor === botId;
  /** Nothing of the chat is left to see beside the panel; it says so itself, as it knows its form. */
  const [covers, setCovers] = useState(false);
  const other = state.computerOpen || state.inspectorOpen || state.workspacePane.open;
  const wasOther = useRef(other);
  useEffect(() => {
    if (other && !wasOther.current) setOpenFor(null);
    wasOther.current = other;
  }, [other]);
  useEffect(() => { setOpenFor(null); }, [botId]);

  // Once the panel is gone: over the whole width it holds the focus until then.
  const giveBack = useRef(false);
  useLayoutEffect(() => {
    if (open || !giveBack.current) return;
    giveBack.current = false;
    const back = opener.current?.isConnected ? opener.current : button.current ?? more.current;
    back?.focus();
  }, [open]);
  const close = useCallback(() => {
    giveBack.current = true;
    setOpenFor(null);
  }, []);
  const toggle = useCallback(() => {
    if (open) return close();
    opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    if (state.computerOpen) dispatch({ type: "toggleComputer", open: false });
    if (state.inspectorOpen) dispatch({ type: "toggleInspector", open: false });
    if (state.workspacePane.open) dispatch({ type: "workspacePane", action: { type: "setOpen", open: false } });
    setOpenFor(botId);
  }, [open, close, botId, state.computerOpen, state.inspectorOpen, state.workspacePane.open, dispatch]);
  return { open, toggle, close, button, more, covers: open && covers, setCovers };
}
