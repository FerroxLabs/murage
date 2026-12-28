// Chat header layout (U0-T1; the 1.0.28 bar).
//
// The header answers to the CHAT COLUMN's width, never the window's: the
// sidebar and a side panel shrink the column while the window stays wide.
// It is one row, 56 high. The steps, richest first:
//
//   0  everything worded                                    1000 px or more
//   1  Files, Browser and Computer are icons, the title is short   800 or more
//   2  the settings button is its icon                        below 800
//   3  the model button is its mark
//   4  Files, Browser and Computer move into the "..." menu
//   5  the title is its count
//   6  the phone form: back, name, chats, call, "..."
//
// The width gives the first step to try; from there the header MEASURES
// itself and takes the next step while something does not fit, so a long
// name, long German words or 200% text fold earlier instead of overlapping.
// "Fits" means nothing escapes the row AND the bot's name keeps a usable
// track (`nameTrackMinimum`). Moving a control never unmounts its state
// holder: the memory dialog and both pickers stay in the same place.
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Growth restarts the ladder only this far past the width at which a layout last failed to fit (D7c), so a
 *  width wobbling on a boundary cannot move an icon in and out. About half an icon box. */
export const HEADER_HYSTERESIS_PX = 16;
export function headerRestartsOnGrowth(width: number, retryAbove: number | null): boolean {
  return retryAbove === null || width >= retryAbove;
}

/** Everything that changes what the header has to fit, as one key. */
export function chatHeaderContentKey(parts: readonly string[]): string {
  return parts.join("\u0001");
}

/** `full`: the model button shows its name. `titled`: it is its mark. `compact`: the chat title is its count
 *  too. The chips read it through `data-chat-header-chips` (`chip-trim:`, `chip-fold:` in src/styles.css). */
export type HeaderChips = "full" | "titled" | "compact";

export interface HeaderLayout {
  chips: HeaderChips;
  /** Files, Browser and Computer show their words. */
  toolWords: boolean;
  /** "{name}'s settings" shows its words. */
  settingsWords: boolean;
  /** Files, Browser and Computer are in the "..." menu. */
  toolsInMenu: boolean;
  phone: boolean;
}

const layout = (chips: HeaderChips, toolWords: boolean, settingsWords: boolean, toolsInMenu: boolean, phone = false): HeaderLayout => ({ chips, toolWords, settingsWords, toolsInMenu, phone });
/** Every layout, richest first, each one leaner than the last. */
export const HEADER_LAYOUTS: readonly HeaderLayout[] = [
  layout("full", true, true, false),
  layout("full", false, true, false),
  layout("full", false, false, false),
  layout("titled", false, false, false),
  layout("titled", false, false, true),
  layout("compact", false, false, true),
  layout("compact", false, false, true, true),
];

/** The column widths of the drawing: below the first the tools are icons, below the second the settings button is too. */
export const TOOLS_WORDED_PX = 1000;
export const SETTINGS_WORDED_PX = 800;
/** The first layout to try at a column width. 0 (not measured yet) tries the richest. */
export function firstLayoutAt(width: number): number {
  return width <= 0 || width >= TOOLS_WORDED_PX ? 0 : width >= SETTINGS_WORDED_PX ? 1 : 2;
}

/** The smallest name track a layout may leave: a short name's own width, a long one's first ten characters or so. */
export const NAME_TRACK_MIN_PX = 96;
export function nameTrackMinimum(naturalWidth: number): number {
  return Math.min(naturalWidth, NAME_TRACK_MIN_PX);
}

export interface HeaderMeasurement {
  /** the header's own width: the chat column's */
  width: number;
  /** How far anything escapes the header's content box, in px: its own
   * scrollable overflow, or a control in the secondary track that has run
   * past either edge. Leftward escape is the case `scrollWidth` alone cannot
   * see — a right-aligned row that does not fit spills to the LEFT. */
  overflow: number;
  /** Rendered width of the name button. */
  nameWidth: number;
  /** Width the full name would take (scrollWidth of the truncating button). */
  nameNatural: number;
}

export function headerFits(m: HeaderMeasurement): boolean {
  if (m.overflow > 1) return false;
  return m.nameWidth + 0.5 >= nameTrackMinimum(m.nameNatural);
}

/** Read the live header. */
export function measureHeader(header: HTMLElement): HeaderMeasurement {
  const style = getComputedStyle(header);
  const name = header.querySelector<HTMLElement>("[data-chat-header-name]");
  const box = header.getBoundingClientRect();
  const left = box.left + parseFloat(style.borderLeftWidth || "0") + parseFloat(style.paddingLeft || "0");
  const right = box.right - parseFloat(style.borderRightWidth || "0") - parseFloat(style.paddingRight || "0");
  let escape = header.scrollWidth - header.clientWidth;
  for (const child of header.querySelectorAll<HTMLElement>("[data-chat-header-secondary] > *")) {
    // Only what is laid out IN the row counts. The memory launcher's
    // <dialog> is a sibling of its trigger and, open, sits centred in the
    // top layer; a popover or menu is absolutely positioned. Neither takes
    // row width, and counting one would collapse the header to its leanest
    // layout the moment it opened.
    const position = getComputedStyle(child).position;
    if (child.tagName === "DIALOG" || position === "fixed" || position === "absolute") continue;
    const rect = child.getBoundingClientRect();
    if (rect.width === 0) continue;
    escape = Math.max(escape, left - rect.left, rect.right - right);
  }
  return {
    width: header.clientWidth,
    overflow: escape,
    nameWidth: name ? name.getBoundingClientRect().width : 0,
    nameNatural: name ? Math.max(name.scrollWidth, name.getBoundingClientRect().width) : 0,
  };
}

/** The richest layout that fits, re-chosen whenever the header's width or
 * anything that changes its content (`contentKey`) changes. Every step is a
 * synchronous layout-effect re-render, so no intermediate layout is painted. */
export function useChatHeaderLayout(
  headerRef: RefObject<HTMLElement | null>,
  contentKey: string,
): { layout: HeaderLayout; step: number; hidePayer: boolean } {
  const [hidePayer, setHidePayer] = useState(false);
  const [index, setIndex] = useState(0);
  const [width, setWidth] = useState(0);
  const [fontsTick, setFontsTick] = useState(0);
  const lastKey = useRef(contentKey);
  const lastWidth = useRef(0);
  // The width a step was last taken at, plus the hysteresis band: growth below it keeps the leaner layout (D7c).
  const retryAbove = useRef<number | null>(null);

  // Width changes: growing well past the last failed fit may let controls come
  // back, so start over from the richest layout; shrinking can only need leaner
  // ones, so continue.
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const read = () => {
      const width = header.clientWidth;
      if (Math.abs(width - lastWidth.current) < 0.5) return;
      if (width > lastWidth.current && headerRestartsOnGrowth(width, retryAbove.current)) {
        retryAbove.current = null;
        setHidePayer(false);
        setIndex(firstLayoutAt(width));
      } else {
        // The drawing's own two widths have the same band: a column wobbling on 1000 must not flash its words.
        const first = firstLayoutAt(width);
        if (first > firstLayoutAt(lastWidth.current)) retryAbove.current = (first === 1 ? TOOLS_WORDED_PX : SETTINGS_WORDED_PX) + HEADER_HYSTERESIS_PX;
        setIndex((now) => Math.max(now, first));
      }
      lastWidth.current = width;
      setWidth(width);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerRef]);

  // Web fonts change every width once they land.
  useLayoutEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) setFontsTick((tick) => tick + 1);
    });
    return () => {
      live = false;
    };
  }, []);

  if (lastKey.current !== contentKey) {
    lastKey.current = contentKey;
    retryAbove.current = null;
    setHidePayer(false);
    setIndex(firstLayoutAt(lastWidth.current));
  }

  // The name itself is watched too. Windows customer pass, 0.1.60 (D10): the
  // header settled with the name squeezed to "E" beside a long conversation
  // title, because something narrowed the name without changing the header's
  // box or any input the ladder is keyed on. Whatever narrows it, the ladder
  // hears it and takes the next step.
  const [nameTick, setNameTick] = useState(0);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === "undefined") return;
    const name = header.querySelector<HTMLElement>("[data-chat-header-name]");
    if (!name) return;
    const observer = new ResizeObserver(() => {
      if (!headerFits(measureHeader(header))) setNameTick((tick) => tick + 1);
    });
    observer.observe(name);
    return () => observer.disconnect();
    // The phone form draws another name element.
  }, [headerRef, contentKey, index]);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const measured = measureHeader(header);
    if (!headerFits(measured) && index < HEADER_LAYOUTS.length - 1) {
      retryAbove.current = measured.width + HEADER_HYSTERESIS_PX;
      // Try the same bar without the payer before folding any of its controls.
      if (!hidePayer && header.querySelector("[data-chip-payer]")) setHidePayer(true);
      else {
        setHidePayer(false);
        setIndex(index + 1);
      }
    }
  }, [headerRef, index, width, contentKey, fontsTick, nameTick, hidePayer]);

  // A font change restarts from the richest layout (the first `fonts.ready`
  // resolution is the initial one and changes nothing).
  const firstFonts = useRef(true);
  useLayoutEffect(() => {
    if (firstFonts.current) {
      firstFonts.current = false;
      return;
    }
    retryAbove.current = null;
    setHidePayer(false);
    setIndex(firstLayoutAt(lastWidth.current));
  }, [fontsTick]);

  return { layout: HEADER_LAYOUTS[index] ?? HEADER_LAYOUTS[0]!, step: index, hidePayer };
}
