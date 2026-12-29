import { useEffect, useState } from "react";

/** Everything below Tailwind's `md` (48rem / 768px), i.e. exactly the range the
 * `max-md:` variant covers. Kept as one constant so a component that has to
 * branch in JS — an inline `style` width beats every class, so `max-md:w-full`
 * cannot reach it — stays in step with the CSS that does the rest. */
export const NARROW_MEDIA_QUERY = "(max-width: 767.98px)";

/** True while the viewport is in `max-md:` territory. Reactive: a desktop
 * window dragged narrow has to drop its fixed-px panel width too, so a one-shot
 * `matchMedia(...).matches` at first render would be a resize bug. */
export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(
    () => globalThis.matchMedia?.(NARROW_MEDIA_QUERY).matches ?? false,
  );
  useEffect(() => {
    const mql = globalThis.matchMedia?.(NARROW_MEDIA_QUERY);
    if (!mql) return;
    const apply = () => setNarrow(mql.matches);
    apply();
    mql.addEventListener("change", apply);
    return () => mql.removeEventListener("change", apply);
  }, []);
  return narrow;
}

/** Too low for what a room stacks above its messages (title, tools, tabs, instructions) and a waiting card as well: a phone on
 * its side. There Stop stands in the header (StopTurn.tsx). */
export const SHORT_MEDIA_QUERY = "(max-height: 500px)";

/** A finger is the primary pointer: phones, and tablets without a trackpad. */
export const COARSE_POINTER_QUERY = "(pointer: coarse)";

/** Reactive, for the same reason as useNarrowViewport: an iPad gains and
 * loses a trackpad without reloading the page. */
export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() => globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches ?? false);
  useEffect(() => {
    const mql = globalThis.matchMedia?.(COARSE_POINTER_QUERY);
    if (!mql) return;
    const apply = () => setCoarse(mql.matches);
    apply();
    mql.addEventListener("change", apply);
    return () => mql.removeEventListener("change", apply);
  }, []);
  return coarse;
}

/** Any media query, reactive like the two above. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => globalThis.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mql = globalThis.matchMedia?.(query);
    if (!mql) return;
    const apply = () => setMatches(mql.matches);
    apply();
    mql.addEventListener("change", apply);
    return () => mql.removeEventListener("change", apply);
  }, [query]);
  return matches;
}
