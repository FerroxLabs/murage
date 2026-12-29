// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A change of bot closes its settings. The shell handles other panels in opening order.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSidePanelRoom } from "./side-panel-room";

export function useBotSidePanel(botId: string) {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** "...", at every width: a window made narrow while the panel was open has neither the opener nor the button any more. */
  const more = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = openFor === botId;
  /** Nothing of the chat is left to see beside the panel; it says so itself, as it knows its form. */
  const [covers, setCovers] = useState(false);
  const { over, covered } = useSidePanelRoom(340, open);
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
    setOpenFor(botId);
  }, [open, close, botId]);
  return { open, over, covered, toggle, close, button, more, covers: open && covers, setCovers };
}
