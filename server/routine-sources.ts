// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { JsonObject } from "./schema.ts";
import type { AppConfig } from "./config.ts";
import type { BotRecord } from "./store.ts";
import type { RoutineRun } from "./routines.ts";
import type { OpenCard } from "./brief-tracker.ts";
import { assertDraftOnlyCall } from "./bot-access.ts";
import { assertRelayBot, assertRelayStored } from "./connector-relay.ts";
import { type ConnectedAccountSummary, connectedAppsEpoch, connectedPanelInventory, relayConnectedAppCall } from "./composio.ts";
import { replyMessage } from "./connected-app-operations.ts";
import { allowed } from "./brief-feeds.ts";
import { redactSecretsInText } from "./redact.ts";
import { ownerTimeZone } from "./owner-time-zone.ts";

const tools = {
  gmail: ["Gmail", "GMAIL_FETCH_EMAILS"],
  googlecalendar: ["Google Calendar", "GOOGLECALENDAR_EVENTS_LIST"],
  slack: ["Slack", "SLACK_SEARCH_MESSAGES"],
} as const;
export const routineSources = z.array(z.object({
  app: z.enum(["gmail", "googlecalendar", "slack"]),
  accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
}).strict()).max(32).refine(rows => new Set(rows.map(r => r.app + ":" + r.accountId)).size === rows.length);
export type RoutineSource = z.infer<typeof routineSources>[number] & { alias?: string };
export function activeRoutineAccount(account: ConnectedAccountSummary) {
  return account.status === "ACTIVE" && !account.needsReconnect && (!account.expiresAt || account.expiresAt > Date.now());
}
/** The one rule for content of connected accounts: it is used only while every account it came from is chosen. The owner's own notes have none. */
export function fromChosen(sources: RoutineSource[] | undefined, from: { app?: string; accountId?: string }[]) {
  return from.every(row => !row.app || !!sources?.some(s => s.app === row.app && s.accountId === row.accountId));
}
/** What was delivered last time from one source: "record id:fingerprint", the time the check covered, and the last open card looked up. */
export type Positions = Record<string, { at: number; seen: string[]; card?: string }>;
export type SourceRecord = {
  id: string; source: string; title: string; sender?: string; place?: string; when?: string; changed?: true; at?: string;
  app?: string; checkedAt?: string; accountId?: string; messageId?: string; sourceRevision?: string;
};
export type RoutineFacts = {
  gaps: string[];
  read: string[];
  omitted: string[];
  /** Private appointments the owner did not include. */
  private: string[];
  /** The provider refused a paid read, so no model may be called on this check. */
  refused?: true;
  /** New or changed since the last delivered run. */
  records: SourceRecord[];
  /** Open cards as their source has them now, and the ids of those whose record no longer exists. */
  current: SourceRecord[];
  gone: string[];
  /** Of those, the ones whose text could not be read against the words to leave out. */
  unread?: string[];
  checked: Positions;
};
export function recordLine(row: Pick<SourceRecord, "source" | "sender" | "title" | "when" | "place" | "changed">) {
  return [row.changed && "Changed", row.source, row.sender, row.title, row.place, row.when].filter(Boolean).join(" · ");
}
const MAIL_LIMIT = 100, MAIL_PAGE = 50, LOOKUPS = 50;
// The app's answer comes first. Murage may add a note for bots after it, such as the one about the owner's time zone.
const envelope = z.object({ result: z.object({ isError: z.literal(false).optional(),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).rest(z.unknown()) }) });
const strings = z.record(z.string(), z.unknown());
const answer = z.object({ data: z.object({ results: z.array(z.object({ tool_slug: z.string(),
  response: z.object({ successful: z.boolean(), data: z.unknown(), error: z.unknown() }) })) }) });
type Reply = z.infer<typeof answer>["data"]["results"][number]["response"];
const field = (value: unknown) => typeof value === "string" ? value.trim() : "";
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const listed = (app: RoutineSource["app"], data: unknown) => {
  const reply = strings.parse(data);
  return z.array(strings).parse(app === "gmail" ? reply.messages : app === "googlecalendar" ? reply.items : strings.parse(reply.messages).matches);
};
/** Only the app's own answer about the record counts, never a missing tool or connection. */
function missing(reply: Reply) {
  const text = JSON.stringify([reply.error, reply.data]);
  return !reply.successful && /\b(404|410)\b|requested entity was not found|\bnotFound\b/i.test(text) && !/account|connection|tool/i.test(text);
}
function describe(app: RoutineSource["app"], source: string, item: Record<string, unknown>) {
  const key = app === "gmail" ? field(item.messageId) || field(item.message_id) || field(item.id)
    : field(item.id) || field(item.permalink) || field(item.ts);
  if (!key) throw new Error("Incomplete record.");
  const cancelled = app === "googlecalendar" && item.status === "cancelled";
  const title = (cancelled ? "Cancelled: " : "") + (field(item.subject) || field(item.summary) || field(item.text) || (cancelled ? "appointment" : "(No subject)"));
  const organizer = strings.safeParse(item.organizer);
  const sender = field(item.sender) || field(item.from) || field(item.username) || field(item.user)
    || (organizer.success ? field(organizer.data.email) : "");
  const text = field(item.messageText) || field(item.body) || field(item.description) || field(item.snippet) || field(item.text);
  const place = app === "googlecalendar" ? field(item.location) : "";
  const date = app === "googlecalendar" ? strings.catch({}).parse(item.start ?? item.originalStartTime) : undefined;
  const time = date ? Date.parse(field(date.dateTime) || field(date.date)) : app === "slack" ? Number(item.ts) * 1000
    : Date.parse(field(item.messageTimestamp) || field(item.date));
  if (date && !cancelled && !Number.isFinite(time)) throw new Error("Incomplete appointment.");
  const allDay = !!date && !field(date.dateTime);
  const iso = (value: number) => Number.isFinite(value) ? new Date(value).toISOString() : "";
  const end = strings.catch({}).parse(app === "googlecalendar" ? item.end : undefined);
  const at = iso(time);
  // Everything a card or a line shows comes from this list, and the fingerprint covers all of it.
  const until = Date.parse(field(end.dateTime) || field(end.date));
  const day = (value: string) => allDay ? value.slice(0, 10) : value;
  const shown = { title, sender, place, when: [day(at), day(iso(until))].filter(Boolean).join(" to ") };
  const id = digest(source, key);
  const labels = z.array(z.string()).catch([]).parse(item.labelIds);
  // A mail never changes, and its body may be formatted differently in the list and in a lookup.
  return { id, key, shown, text, at, time, until, allDay, readable: !!(field(item.subject) || field(item.summary) || text), revision: digest(id, ...Object.values(shown), app === "gmail" ? "" : text),
    gone: cancelled || labels.includes("TRASH") || labels.includes("SPAM") };
}

/** In the owner's time zone. The fingerprint keeps the exact time, so another zone or language changes no record. */
function period({ time, until, allDay }: ReturnType<typeof describe>, language: string) {
  if (!Number.isFinite(time)) return "";
  // An all-day appointment is a date without a zone, and its end is the day after.
  const format = new Intl.DateTimeFormat(language, allDay ? { timeZone: "UTC", dateStyle: "medium" } : { timeZone: ownerTimeZone(), dateStyle: "medium", timeStyle: "short" });
  const last = allDay ? until - 86400000 : until;
  return last > time ? format.formatRange(time, last) : format.format(time);
}

/** `follow`: open cards to draw again. `list: false` reads those records only. */
export async function collectRoutineSources(cfg: AppConfig, run: Pick<RoutineRun, "botId" | "readyMade" | "manual" | "startedAt"> & { routineId?: string }, bot: () => BotRecord | null | undefined,
  guard: () => void, since: Positions, sources: RoutineSource[], options: { private?: boolean; omit?: string[]; follow?: OpenCard[]; list?: false } = {}): Promise<RoutineFacts> {
  const facts: RoutineFacts = { gaps: [], read: [], records: [], omitted: [], private: [], current: [], gone: [], checked: {} };
  if (!sources.length) return facts;
  const panel = await connectedPanelInventory(cfg, { force: true }).catch(() => null);
  const read = panel?.kind === "ok" ? panel.read : null;
  const services = read?.complete && !read.revalidating && read.inventoryIdentity ? read.services : null;
  const epoch = connectedAppsEpoch();
  const now = run.startedAt ?? Date.now();
  const week = run.readyMade === "weekly-review";
  const omit = options.omit ?? [];
  const names = sources.map(({ app, accountId, alias }, i) => {
    const name = tools[app][0];
    if (!sources.some(s => s.app === app && s.accountId !== accountId)) return name;
    const current = services?.[app]?.accounts.find(a => a.id === accountId);
    return name + " " + redactSecretsInText(current?.alias || alias || "account " + (i + 1));
  });
  const labels = names.map((name, i) => names.some((other, n) => n !== i && other === name) ? name + " (" + (i + 1) + ")" : name);
  let refused: "free" | "credit" | undefined;
  const ask = async (calls: { tool_slug: string; account: string; arguments: JsonObject }[]) => {
    const id = randomUUID();
    const request = { jsonrpc: "2.0", id, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: calls } } };
    const authorize = () => {
      guard();
      if (epoch !== connectedAppsEpoch()) throw new Error("Connection changed.");
      assertDraftOnlyCall(request);
      assertRelayBot(bot(), request, false, services);
    };
    authorize();
    const reply = await relayConnectedAppCall(cfg, request, undefined, authorize, {
      botId: run.botId, routineId: run.routineId, scheduled: !run.manual,
      onPaymentRequired: free => { refused = free ? "free" : "credit"; },
      authorizeStored: used => assertRelayStored(bot(), used, false, services),
    });
    authorize();
    if (reply.status === 402 || reply.upstreamStatus === 402) refused ??= "credit";
    if (refused) throw new Error("Payment required.");
    const { results } = answer.parse(JSON.parse(envelope.parse(replyMessage(reply, id)).result.content[0].text)).data;
    if (results.length !== calls.length || results.some((row, i) => row.tool_slug !== calls[i]!.tool_slug)) throw new Error("Unexpected source.");
    return results.map(row => row.response);
  };
  const waiting: { index: number; source: string; cards: OpenCard[] }[] = [];
  const hidden = (index: number, count: number) => {
    if (count) facts.gaps.push(count + (count === 1 ? " open card from " : " open cards from ") + labels[index] + " could not be checked, so " + (count === 1 ? "it is" : "they are") + " not shown. Nothing was closed.");
  };
  const refusal = (left: string) => {
    const de = cfg.language === "de";
    facts.refused = true;
    const names = left === "Gmail, Google Calendar" ? (de ? "Mail und Kalender" : "Mail and calendar") : left;
    facts.gaps.push(de
      ? names + (refused === "free" ? " nicht gelesen. Die kostenlosen App-Aktionen für heute sind aufgebraucht." : " nicht gelesen. Prüfe dein Flux-Guthaben.")
      : names + (refused === "free" ? " weren't read. Today's free app actions are used up." : " could not be read. Check your Flux credit."));
  };
  const cardsOf = ({ app, accountId }: RoutineSource) => options.follow?.filter(card => card.app === app && card.accountId === accountId) ?? [];
  const stop = (index: number, count = 0) => {
    refusal(labels.slice(index).join(", "));
    hidden(index, count);
    for (let i = index + 1; i < sources.length; i++) hidden(i, cardsOf(sources[i]!).length);
  };
  /** The one place a record becomes a line or a card. The words are checked while its text is still here. */
  const take = (index: number, source: string, item: Record<string, unknown>, mode: { delivered: Set<string>; card?: OpenCard; first?: number }) => {
    const { app, accountId } = sources[index]!;
    const found = describe(app, source, item);
    const mark = found.id + ":" + found.revision;
    const visible = [...Object.values(found.shown), found.text].every(value => allowed(value, omit));
    if (mode.card && found.gone) {
      facts.gone.push(found.id);
      if (!visible) facts.omitted.push(found.id);
      else if (!found.readable) (facts.unread ??= []).push(found.id);
      return mark;
    }
    const known = [...mode.delivered].some(row => row.startsWith(found.id + ":"));
    // An appointment cancelled before the owner ever heard of it is no news.
    if (found.gone && !known) return mark;
    const changed = mode.card ? mode.card.sourceRevision !== found.revision : known;
    const fresh = mode.card ? changed : !mode.delivered.has(mark) && !(mode.first && found.time < mode.first);
    if (!fresh && !mode.card) return mark;
    if (!visible) { facts.omitted.push(found.id); return mark; }
    const short = (value: string) => redactSecretsInText(value).replace(/\s+/g, " ").slice(0, 180);
    const shown = { ...found.shown, when: period(found, cfg.language ?? "en") };
    const record: SourceRecord = { id: found.id, app, source: labels[index]!, checkedAt: new Date().toISOString(),
      accountId, messageId: found.key, sourceRevision: found.revision, title: short(shown.title), ...(found.at ? { at: found.at } : {}),
      ...Object.fromEntries((["sender", "place", "when"] as const).filter(key => shown[key]).map(key => [key, short(shown[key])])), ...(changed && !found.gone ? { changed: true } : {}) };
    if (mode.card) facts.current.push(record);
    if (fresh) facts.records.push(record);
    return mark;
  };

  for (const [index, { app, accountId: account }] of sources.entries()) {
    guard();
    const label = labels[index]!;
    const source = digest(app, account);
    const cards = cardsOf(sources[index]!);
    const service = services?.[app];
    if (!service?.connected || service.needsReconnect || !service.accounts.some(a => a.id === account && activeRoutineAccount(a))) {
      facts.gaps.push(label + " was not read. " + (services ? "Account not connected." : "Check the connection and bot access."));
      hidden(index, cards.length);
      continue;
    }
    if (options.list === false) { waiting.push({ index, source, cards }); continue; }
    const last = since[source];
    const start = last?.at ?? now - (week ? 7 : 1) * 86400000;
    const end = new Date(now);
    end.setHours(24, 0, 0, 0);
    if (week) end.setDate(end.getDate() + 7);
    // Slack has no lookup by id, so the search also covers the day of every open card. Its "after" excludes the day it names.
    const slackDay = new Date(Math.min(start, ...cards.map(card => Date.parse(card.at ?? "")).filter(Number.isFinite)) - 86400000);
    const args: JsonObject = app === "gmail" ? { query: "in:inbox after:" + Math.floor(start / 1000) }
      : app === "slack" ? { query: "to:me after:" + slackDay.toISOString().slice(0, 10), count: 100, sort: "timestamp", sort_dir: "desc" }
      : { calendarId: "primary", timeMin: new Date(start).toISOString(), timeMax: end.toISOString(), singleEvents: true, orderBy: "startTime", showDeleted: true, maxResults: 100 };
    const rows: Record<string, unknown>[] = [];
    let token = "", total = 0, partial = false;
    try {
      for (let page = 0; page < 8; page++) {
        const [reply] = await ask([{ tool_slug: tools[app][1], account, arguments: { ...args,
          ...(app === "gmail" ? { max_results: Math.min(MAIL_PAGE, MAIL_LIMIT - rows.length) } : {}), ...(token ? { page_token: token } : {}) } }]);
        if (!reply!.successful) throw new Error("Unreadable list.");
        rows.push(...listed(app, reply!.data));
        const data = strings.parse(reply!.data);
        token = field(data.nextPageToken) || field(data.next_page_token);
        if (app === "slack") total = z.number().catch(0).parse(strings.parse(data.messages).total);
        if (app !== "gmail" || !token || rows.length >= MAIL_LIMIT) break;
      }
    } catch { partial = true; }
    const surplus = rows.splice(MAIL_LIMIT).length;
    const seen = new Set<string>();
    const delivered = new Set(last?.seen);
    const before = { records: facts.records.length, current: facts.current.length, gone: facts.gone.length, omitted: facts.omitted.length, private: facts.private.length };
    try {
      if (partial && !rows.length) throw new Error("Unreadable source.");
      const keys = new Set<string>();
      for (const item of rows) {
        const { id } = describe(app, source, item);
        if (keys.has(id)) continue;
        keys.add(id);
        // Not delivered, so it is new if the owner includes private appointments later.
        if (app === "googlecalendar" && week && !options.private && /^(private|confidential)$/.test(field(item.visibility))) { facts.private.push(id); continue; }
        seen.add(take(index, source, item, { delivered, card: cards.find(card => card.id === id), first: app === "slack" && !last ? start : undefined }));
      }
      waiting.push({ index, source, cards: cards.filter(card => !keys.has(card.id)) });
    } catch {
      // One unreadable record makes the whole source unread: nothing of it is shown and its position stays.
      for (const list of ["records", "current", "gone", "omitted", "private"] as const) facts[list].length = before[list];
      if (refused) { stop(index, cards.length); break; }
      hidden(index, cards.length);
      facts.gaps.push(label + " could not be read. Check the connection and bot access.");
      continue;
    }
    // A check that stopped halfway keeps its start, so the rest is still new next time.
    facts.checked[source] = partial ? { at: start, seen: [...new Set([...delivered, ...seen])].slice(-500) } : { at: now, seen: [...seen] };
    if (last?.card) facts.checked[source].card = last.card;
    if (partial) {
      facts.gaps.push(label + ": " + rows.length + " read, the rest could not be read.");
      if (refused) { stop(index); break; }
      continue;
    }
    facts.read.push(label);
    const rest = surplus || (!last && total > rows.length ? total - rows.length : 0);
    if (token || rest || total > rows.length) facts.gaps.push(label + ": " + rows.length + " read, and " + (rest && !token ? rest + " more." : "more."));
  }
  if (facts.private.length) facts.gaps.push(facts.private.length + (facts.private.length === 1 ? " private appointment" : " private appointments") + " left out.");
  for (const { index, source, cards } of waiting) {
    guard();
    const { app, accountId: account } = sources[index]!;
    let unknown = cards.length;
    // Slack has no lookup of one message, and a search without it proves nothing: its card stays open.
    if (cards.length && app !== "slack" && !refused) try {
      // Each check goes on after the last card the previous one looked up.
      const turn = (card: OpenCard) => card.id > (since[source]?.card ?? "") ? 0 : 1;
      const asked = cards.toSorted((a, b) => turn(a) - turn(b) || (a.id < b.id ? -1 : 1)).slice(0, LOOKUPS);
      const replies = await ask(asked.map(card => ({ account, tool_slug: app === "gmail" ? "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" : "GOOGLECALENDAR_EVENTS_GET",
        arguments: (app === "gmail" ? { message_id: card.messageId } : { calendar_id: "primary", event_id: card.messageId }) as JsonObject })));
      if (facts.checked[source]) facts.checked[source].card = asked.at(-1)!.id;
      for (const [i, reply] of replies.entries()) {
        const card = asked[i]!;
        if (missing(reply)) { facts.gone.push(card.id); (facts.unread ??= []).push(card.id); unknown--; continue; }
        if (!reply.successful) continue;
        try {
          const data = strings.parse(reply.data);
          const item = strings.catch(data).parse(data.response_data ?? data.event_data ?? data);
          if (describe(app, source, item).key !== card.messageId) continue;
          const mark = take(index, source, item, { delivered: new Set(), card });
          facts.checked[source]?.seen.push(mark);
          unknown--;
        } catch { /* unreadable, so it stays unknown */ }
      }
    } catch {
      if (refused) refusal((cfg.language === "de" ? "Offene Karten aus " : "Open cards from ") + labels[index]);
    }
    hidden(index, unknown);
  }
  guard();
  return facts;
}
