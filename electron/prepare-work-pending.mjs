import { readFileSync } from "node:fs";
import en from "../src/locales/en.json" with { type: "json" };
import { resolveStepUpLanguage, usableText } from "./step-up-locale.mjs";

const key = "recovery.downgradeWorkPending";
const cache = new Map();

/** The desktop uses its saved app language; the English CLI uses the same catalogue line. A refusal with one plain way out
 * (its reason, below) gets its own line. */
export function downgradeWorkPendingMessage(language = "en", reason) {
  const known = workPendingReason(reason);
  if (known) return WORK_PENDING_LINES[known];
  const code = resolveStepUpLanguage(language) ?? "en";
  if (code === "en") return en[key];
  if (!cache.has(code)) {
    try {
      const pack = JSON.parse(readFileSync(new URL(`../src/locales/${code}.json`, import.meta.url), "utf8"));
      cache.set(code, usableText(pack[key]) ? pack[key] : en[key]);
    } catch { cache.set(code, en[key]); }
  }
  return cache.get(code);
}

/** A work-pending refusal with one plain way out carries its reason (server: installation-app-schema-downgrade.ts) and gets its own line. */
const WORK_PENDING_LINES = {
  "limit-card": "A limit card is still open, or the choice made on it is still running. Answer or cancel the card in its chat, let the choice finish, then try again.",
  "write-applying": "A reviewed change is still being applied. Let it finish and check its result in its chat, then try again.",
  // a failover row is kept for good (server/limit-failovers.ts): no waiting ends this one, so it names the way that is left
  "limit-failover": "A chat here once moved to its bot's backup when it hit a limit, and 1.0.18 and earlier can't read this version's record of that move, so Murage can't go back that far. To go back, choose Help > Prepare to reinstall Murage 1.0.24.",
};
export function workPendingReason(value) { return typeof value === "string" && Object.hasOwn(WORK_PENDING_LINES, value) ? value : undefined; }
