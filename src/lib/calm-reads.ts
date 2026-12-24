// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H75b: plain words and a time limit for two startup reads on a weak connection (designs/H75b-calm-reads-1026.md).
// Used by api() in state/store.tsx, never on the desktop app.
import { t } from "@/lib/i18n";

/** Response headers must arrive this long after api() was called, wait for the desktop secret included. */
export const CALM_HEADERS_MS = 55_000;
/** A body that has sent nothing for this long is ended. Bytes that keep arriving are never cut. */
export const CALM_BODY_SILENCE_MS = 30_000;

/** The only reads that get the time limit and the strict body rule. Each handler only reads (server/index.ts). A read joins this list
 * only with the same check in its own review; calm-reads-1026.test.ts pins the list. */
export const CALM_READ_PATHS = ["/api/config", "/api/bots"] as const;

/** A GET of one of the listed paths, with or without a query string. */
export function isCalmRead(path: string, method?: string): boolean {
  if ((method ?? "GET").toUpperCase() !== "GET") return false;
  const end = path.search(/[?#]/);
  return (CALM_READ_PATHS as readonly string[]).includes(end < 0 ? path : path.slice(0, end));
}

export const isWriteMethod = (method?: string): boolean => !["GET", "HEAD"].includes((method ?? "GET").toUpperCase());

/** The read ended by the clock. api() turns it into the plain sentence and one second try. */
export class CalmCut extends Error {
  constructor() { super("calm read cut"); }
}

export function calmSentence(write: boolean): string {
  if (write) return t("err.calm.writeDropped");
  return t(typeof navigator !== "undefined" && navigator.onLine === false ? "err.calm.offline" : "err.calm.noAnswer");
}

/** A TypeError (callers rely on that class and on there being no `status`) that says it plainly; the browser's own error rides in `cause`. */
export function calmTypeError(cause: unknown, write: boolean): TypeError {
  return new TypeError(calmSentence(write), { cause });
}

/** One clock for one read: ends it through `signal` when headers have not arrived in time. */
export interface CalmRun {
  readonly signal: AbortSignal;
  readonly cut: boolean;
  headersArrived(): void;
  stop(): void;
}

export function startCalmRun(callerSignal?: AbortSignal | null): CalmRun {
  const controller = new AbortController();
  let cut = false;
  const link = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) link();
  else callerSignal?.addEventListener("abort", link, { once: true });
  const timer = setTimeout(() => { cut = true; controller.abort(); }, CALM_HEADERS_MS);
  return {
    signal: controller.signal,
    get cut() { return cut; },
    headersArrived: () => clearTimeout(timer),
    stop: () => { clearTimeout(timer); callerSignal?.removeEventListener("abort", link); },
  };
}

/** `work`'s result, or CalmCut when it stays silent for `ms` (0 means no limit). */
function silentFor<T>(work: Promise<T>, ms: number, onCut?: () => void): Promise<T> {
  if (ms <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { onCut?.(); reject(new CalmCut()); }, ms);
    work.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/** The JSON body of a listed read. Throws CalmCut after `silenceMs` without a byte (0: never), or the stream's own error if it breaks
 * off. A complete body that is not JSON is `{}`, as today. */
export async function readCalmBody(res: Response, silenceMs: number): Promise<unknown> {
  const reader = res.body?.getReader?.();
  let text = "";
  if (reader) {
    const decoder = new TextDecoder();
    for (;;) {
      const part = await silentFor(reader.read(), silenceMs, () => void reader.cancel().catch(() => {}));
      if (part.done) break;
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  } else {
    text = await silentFor(res.text(), silenceMs);
  }
  try { return JSON.parse(text); } catch { return {}; }
}
