import { localeCode, t } from "./i18n";

/** Runtime-only marker the harness puts on a busy task while it waits for
 * another thread to release a shared folder, computer or browser profile, or
 * (a queued routine) for one of the bot's three thread slots. */
export type TaskResourceWait = {
  resource: "working-folder" | "computer" | "browser" | "shared" | "thread-slot";
  holderTitle?: string;
  routine?: "working" | "answer";
  /** Place in line, 1 = next (SL-L). Absent from an older server. */
  position?: number;
  /** About how long until this turn starts; absent until the server has measured enough. */
  estimateMs?: number;
};

const KINDS = new Set<TaskResourceWait["resource"]>(["working-folder", "computer", "browser", "shared", "thread-slot"]);

const PLACES = new Set(["one", "two", "few", "many", "other"]);

/** No wait is put in minutes past an hour: the server sends none (BROWSERQ-1020), and a 1.0.19 server's figure that long was never a measurement. */
export const WAIT_ESTIMATE_MAX_MS = 60 * 60_000;

/** "2nd", in the app language's own ordinal form. */
function place(position: number): string {
  let category = "other";
  try { category = new Intl.PluralRules(localeCode(), { type: "ordinal" }).select(position); } catch { /* unknown tag: "other" */ }
  const key = PLACES.has(category) ? category : "other";
  return t(`runtimeError.waiting.place.${key as "one" | "two" | "few" | "many" | "other"}`, { n: position });
}

/** The presence-row label for a waiting turn, or undefined when the task is
 * not waiting. Unknown kinds from a newer server read as "shared". A known
 * place in line reads "2nd in line for the working folder. Starts by itself
 * when the turns ahead finish.", with "About N min." once measured (never over an hour). */
export function resourceWaitLabel(wait: TaskResourceWait | undefined | null): string | undefined {
  if (!wait || typeof wait !== "object") return undefined;
  const kind = KINDS.has(wait.resource) ? wait.resource : "shared";
  const position = wait.position;
  if (kind !== "thread-slot" && typeof position === "number" && Number.isSafeInteger(position) && position >= 1) {
    let line = t(`runtimeError.waiting.${kind}.${wait.routine ? "routine" : "inLine"}`, { place: place(position) });
    if (wait.routine === "answer") return `${line} ${t("runtimeError.waiting.answer")}`;
    if (wait.routine === "working") line += ` ${t("runtimeError.waiting.start")}`;
    const estimate = wait.estimateMs;
    if (typeof estimate !== "number" || !Number.isFinite(estimate) || estimate <= 0 || estimate > WAIT_ESTIMATE_MAX_MS) return line;
    const minutes = Math.round(estimate / 60_000);
    // Under half a minute rounds to nothing: say nothing rather than "About 1 min".
    return minutes >= 1 ? `${line} ${t("runtimeError.waiting.estimate", { minutes })}` : line;
  }
  const title = typeof wait.holderTitle === "string" ? wait.holderTitle.trim() : "";
  return title
    ? t(`runtimeError.waiting.${kind}.named`, { title })
    : t(`runtimeError.waiting.${kind}.unnamed`);
}
