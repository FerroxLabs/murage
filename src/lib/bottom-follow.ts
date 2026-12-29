import { useLayoutEffect, type RefObject } from "react";

/** Subpixel slack for "at the rest position" — not a magnet zone. A larger
 * value used to re-pin follow ~48px early and then jump the pane to the end. */
export const BOTTOM_FOLLOW_THRESHOLD = 4;

/**
 * Resume automatic bottom-follow only when the reader is already at the
 * rest position and still moving toward it. Re-pinning must not imply a
 * snap; the scroll effect follows new content, it does not yank the viewport.
 */
export function shouldResumeBottomFollow({
  following,
  previousScrollTop,
  scrollTop,
  distanceFromBottom,
}: {
  following: boolean;
  previousScrollTop: number;
  scrollTop: number;
  distanceFromBottom: number;
}): boolean {
  return !following && scrollTop > previousScrollTop && distanceFromBottom < BOTTOM_FOLLOW_THRESHOLD;
}

export function followBottomGrowth(scroller: { scrollHeight: number; scrollTo(options: ScrollToOptions): void }, following: boolean, held: string | null = null): boolean {
  if (!following) return false;
  scroller.scrollTo({ top: held === null ? scroller.scrollHeight : followTarget(scroller as HTMLElement, held) });
  return true;
}

/** The transcript's row gap (VirtualTranscript's `pb-3`): a held row lands with that much air above it. */
const ROW_GAP_PX = 12;

/** Where following the end lands: the end, except never past the top of the
 * `held` row. A first-run card can be taller than the pane (the example brief
 * above the Flux card), and following its last line scrolled the brief out of
 * view before anybody saw it. Held, it arrives top first and the rest waits
 * below. A row that is not mounted, or that fits, follows to the end. */
export function followTarget(scroller: HTMLElement, held: string | null): number {
  const row = held === null ? undefined : Array.from(scroller.querySelectorAll("[data-row]")).find((el) => el.getAttribute("data-row") === held);
  if (!row) return scroller.scrollHeight;
  const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - ROW_GAP_PX;
  return top < scroller.scrollHeight - scroller.clientHeight ? Math.max(0, top) : scroller.scrollHeight;
}

/** Upstream 351506e0: delayed thinking rows and other resized descendants must
 * stay visible only while the reader is already following the transcript. */
export function useBottomFollowResize(scrollRef: RefObject<HTMLElement | null>, transcriptRef: RefObject<HTMLElement | null>, followingRef: RefObject<boolean>, observeKey: string | null, heldRef?: RefObject<string | null>): void {
  useLayoutEffect(() => {
    const scroller = scrollRef.current, transcript = transcriptRef.current;
    if (!scroller || !transcript || observeKey === null) return;
    // The pane itself can change too (a file opens beside the chat, the window gets shorter). A reader at the end stays there, also one who
    // let go of following (a grab of the scrollbar) without leaving it; new rows alone never move that reader.
    const isAtEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
    const paneSize = () => `${scroller.clientWidth}x${scroller.clientHeight}`;
    let size = paneSize(), atEnd = isAtEnd();
    const observer = new ResizeObserver(() => {
      const paneChanged = size !== (size = paneSize());
      followBottomGrowth(scroller, followingRef.current || (paneChanged && atEnd), heldRef?.current ?? null);
      atEnd = isAtEnd();
    });
    const onScroll = () => { if (size === paneSize()) atEnd = isAtEnd(); };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    // border-box: the transcript's bottom inset is padding, so a composer
    // that grows is a resize to follow too, not only new rows.
    observer.observe(transcript, { box: "border-box" });
    observer.observe(scroller);
    return () => { observer.disconnect(); scroller.removeEventListener("scroll", onScroll); };
  }, [followingRef, heldRef, observeKey, scrollRef, transcriptRef]);
}
