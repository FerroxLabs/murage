// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// useSaved: a setting that saves the moment it is changed. It shows the new value at once, and goes back to the saved one
// when the save fails. It goes back to the last value known to be kept: a save that worked counts, also before the screen
// has read it back. A later reading wins; one that comes in while a save runs shows once that save has ended.
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { useAction } from "@/lib/use-action";
import type { ActionWords, ButtonAction } from "./Button";

export interface Saved<T> {
  /** What the control shows. */
  value: T;
  /** Shows `next` and saves it. While a save runs, a second change does nothing. */
  change: (next: T) => void;
  /** Saves the last change again. */
  retry: () => void;
  /** For the row or the ActionLine that says how it went. */
  action: ButtonAction;
}

/** `save` resolves only once the change is known to be kept, and throws when it is not. */
export function useSaved<T extends string | number | boolean>(saved: T, save: (next: T) => Promise<unknown>, words: Partial<ActionWords> = {}): Saved<T> {
  // `read` is what the screen passed last, `kept` the newer of that and the last save that worked.
  const [{ read, kept, wanted }, setState] = useState<{ read: T; kept: T; wanted: { value: T } | null }>({ read: saved, kept: saved, wanted: null });
  const last = useRef(saved);
  const said: ActionWords = { working: words.working ?? t("memoryPage.saving"), done: words.done ?? t("memoryReview.saved"), failed: words.failed ?? t("memoryPage.didNotWork") };
  // Only a save that really starts is the wanted one: useAction refuses a second while one runs, also in the same moment.
  const start = (next: T) => {
    last.current = next;
    setState((now) => ({ ...now, wanted: { value: next } }));
    return save(next);
  };
  const { phase, error, run, dismiss } = useAction<[T], unknown>(start, { pending: said.working, success: said.done, failure: said.failed, successMs: 1200, fadeMs: 0,
    onSuccess: () => setState((now) => ({ ...now, kept: last.current, wanted: null })),
    onError: () => setState((now) => ({ ...now, wanted: null })),
  });
  // What was pressed stays on show: the save that runs is newer than this reading.
  if (!Object.is(saved, read)) setState((now) => ({ ...now, read: saved, kept: saved }));
  // The answer got lost but the change was kept: once the screen reads the wanted value, the failure is not true any more.
  // Only a read can make them equal here: what was pressed differed from `kept`, and a failed save leaves `kept` alone.
  const failed = phase === "error";
  useEffect(() => { if (failed && Object.is(kept, last.current)) dismiss(); }, [failed, kept, dismiss]);
  const value = wanted ? wanted.value : kept;
  const retry = () => void run(last.current);
  return { value, change: (next) => { if (!Object.is(next, value)) void run(next); }, retry, action: { phase, error, words: said, run: async () => retry() } };
}
