// H68 "Keep an eye on my day" is offered to the Chief once Gmail or Calendar is connected, after the
// first run is finished. Entry point: the real GET /api/connectors/connected on a booted server with a fake broker.
// Owners: server/day-watch.ts + this file = q1026-small-firstrun; the onboarding flow it must not touch = its own lanes.
import { transcriptReaders } from "./testing/transcript-readers.ts";
import type { Message } from "./store.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { emptySetupState } from "../shared/setup.ts";
import { readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { NAME, gmail, work, type Box, boot, close, api, readConnected, turnOnWatch, dayWatches, chief, choose, finishFirstRun } from "./testing/day-watch-fixture.ts";

describe("the owner's choice, the source as it is, and what is new", () => {
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const hour = (h: number, day = 0, start = noon) => new Date(start.getTime() + (day * 24 + h - 12) * 3600000).toISOString();
  const boxClock = (cards: number[], headlines = "", startAt = noon) => `
    const { existsSync: advanced, readFileSync: clockText } = await import("node:fs");
    const RealDate = Date;
    const start = new Date(${startAt.getTime()});
    const later = advanced(process.env.MURAGE_DATA_DIR + "/tomorrow");
    if (later) start.setDate(start.getDate() + 1);
    const floorFile = process.env.MURAGE_DATA_DIR + "/clock-floor";
    const floor = advanced(floorFile) ? Number(clockText(floorFile, "utf8")) : 0;
    const offset = Math.max(start.getTime(), floor) - Date.now();
    globalThis.Date = class extends RealDate {
      static now() { return RealDate.now() + offset; }
      constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])); }
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => String(url).startsWith("https://www.gov.uk/api/search.json?")
      ? Promise.resolve(Response.json({ results: [${headlines}] }))
      : String(url).startsWith("https://api.datacite.org/") ? Promise.resolve(Response.json({ data: [] })) : originalFetch(url, opts);
    process.env.FAKE_CLAUDE_ONE_SHOT_SEEN = process.env.MURAGE_DATA_DIR + "/edits";
    process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = later ? "Nothing new." : ${JSON.stringify(JSON.stringify({ advice: "Look ahead.", cards: cards.map(record => ({ record, recommendation: "Prepare." })) }))};
  `;
  const edits = (box: Box) => { try { return readFileSync(join(box.fixture.info.dataDir, "edits"), "utf8").trim().split("\n").length; } catch { return 0; } };
  const latest = async (box: Box, runId?: string) => {
    const read = async () => (await api(box, "GET", "/api/routines")).body.runs.find((r: any) => runId ? r.id === runId : r.triggerSource === "schedule");
    await expect.poll(async () => (await read())?.status, { timeout: 60000 }).toMatch(/^(failed|completed)$/);
    return read();
  };
  const now = async (box: Box, id: string) => latest(box, (await api(box, "POST", "/api/routines/" + id + "/run")).body.run.id);
  const nextDay = async (box: Box) => {
    writeFileSync(join(box.fixture.info.dataDir, "tomorrow"), "yes");
    await box.fixture.restart();
    return latest(box);
  };
  const page = async (box: Box, run: any) => {
    expect(run.paperId, run.error ?? run.output).toBeTruthy();
    const { briefRoot } = await import("./morning-brief.ts");
    return readFileSync(join(briefRoot(box.fixture.info.dataDir, (await chief(box)).id), run.paperId + ".html"), "utf8").split("<script>")[0]!;
  };
  const install = async (box: Box, body: Record<string, unknown>) => {
    await finishFirstRun(box);
    const id = (await api(box, "POST", "/api/routines", { readyMade: "morning-brief", ...body })).body.routine.id as string;
    expect((await api(box, "PATCH", "/api/routines/" + id, { enabled: true })).status).toBe(200);
    return id;
  };
  /** Gmail as it answers: at most 30 a page, a token only while more is waiting. */
  const mailbox = (count: number, asked: any[] = []) => {
    const messages = Array.from({ length: count }, (_, i) => ({ messageId: "m" + i, subject: "Letter " + i + ".", messageTimestamp: hour(11) }));
    return (tool: string, args: any) => {
      asked.push(args);
      if (tool !== "GMAIL_FETCH_EMAILS") return { messages };
      const from = Number(args.page_token ?? 0), to = from + Math.min(30, args.max_results);
      return { messages: messages.slice(from, to), ...(to < count ? { nextPageToken: String(to) } : {}) };
    };
  };

  it("reads no account on a routine added with topics only, also after its instructions change, asks once and is then silent", async () => {
    const calls: string[] = [];
    const box = await boot(undefined, boxClock([]), { services: { ...gmail, googlecalendar: gmail.gmail }, answer(tool) { calls.push(tool); return { messages: [], items: [] }; } });
    try {
      const id = await install(box, { answers: { topics: "weaving" } });
      const topics = await now(box, id);
      expect((await api(box, "PATCH", "/api/routines/" + id, { prompt: "Just read my notes." })).status).toBe(200);
      const owner = await chief(box);
      const rows = owner.messages.length;
      expect((await api(box, "POST", "/api/bots/" + owner.id + "/read", { threadId: owner.threadId })).status).toBe(200);
      const next = await nextDay(box);
      expect(calls).toEqual([]);
      expect(topics.output).toMatch(/^Nothing new in GOV\.UK.*Which mail, calendar or chat accounts may I read/);
      expect(next).toMatchObject({ outcome: "could-not", error: "No accounts are chosen for this routine." });
      await new Promise(resolve => setTimeout(resolve, 1500));
      const after = await chief(box);
      expect(after.messages.slice(rows).filter((m: any) => m.routineRun)).toEqual([]);
      expect([after.unread, ...after.tasks.map((task: any) => task.unread)].filter(Boolean)).toEqual([]);
      expect(edits(box)).toBe(0);
    } finally { await close(box); }
  }, 90000);

  it.each(["connecting Gmail", "Turn on"])("runs a new morning watch the 1.0.27 way until accounts are chosen, after %s", async how => {
    const calls: string[] = [];
    const box = await boot(how === "Turn on" ? { "setup.json": JSON.stringify(emptySetupState(Date.now())) } : undefined, boxClock([]) + `process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["Your day is clear."]);`,
      { services: gmail, answer(tool) { calls.push(tool); return { messages: [] }; } });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      if (how === "Turn on") {
        const owner = await chief(box);
        expect(await dayWatches(box)).toEqual([]);
        const offer = await api(box, "POST", "/api/routines/day-watch", { choice: "turn-on", threadId: owner.threadId });
        expect(offer.status, JSON.stringify(offer.body)).toBe(200);
      } else await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      expect([watch!.sources, watch!.readyMade, watch!.enabled]).toEqual([undefined, undefined, true]);
      const next = await nextDay(box);
      expect(next).toMatchObject({ status: "completed", output: "Your day is clear." });
      expect(next.error).toBeUndefined();
      // The engine has the connected apps, and the collector for chosen accounts stays out of it.
      expect(JSON.parse(readFileSync(box.fixture.fixtureDumpPath, "utf8")).mcpConfig?.mcpServers?.murage_connectors).toBeDefined();
      expect(calls).toEqual([]);
      expect((await api(box, "PATCH", "/api/routines/" + watch!.id, { sources: work })).status).toBe(200);
      expect((await now(box, watch!.id)).output).toBe("Nothing new in Gmail");
      expect(calls).toEqual(["GMAIL_FETCH_EMAILS"]);
    } finally { await close(box); }
  }, 90000);

  /** As the owner reads it on the page. */
  const clockText = (start: string, end?: string) => {
    const format = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
    return (end ? format.formatRange(new Date(start), new Date(end)) : format.format(new Date(start))).replace(/\s+/g, " ");
  };
  const lunch = { id: "lunch", summary: "Lunch with Kim", start: { dateTime: hour(15) }, end: { dateTime: hour(16) } };
  it.each([
    ["moved", { ...lunch, start: { dateTime: hour(11, 1) } }],
    ["moved to next week", { ...lunch, start: { dateTime: hour(11, 6) } }],
    ["made longer", { ...lunch, end: { dateTime: hour(18) } }],
    ["cancelled", { ...lunch, status: "cancelled" }],
    ["deleted", undefined],
    ["unchanged", lunch],
  ] as const)("shows an open appointment as the calendar has it now, %s", async (state, after) => {
    let items: any[] = [lunch];
    const box = await boot(undefined, boxClock([1]), { services: { googlecalendar: gmail.gmail }, answer: (tool, args) => ({ items: tool === "GOOGLECALENDAR_EVENTS_GET" ? items
      : items.filter(item => item.start.dateTime >= args.timeMin && item.start.dateTime < args.timeMax && (args.showDeleted || item.status !== "cancelled")) }) });
    try {
      const id = await install(box, { sources: [{ app: "googlecalendar", accountId: "acct-a1" }] });
      const first = await page(box, await now(box, id));
      expect(first).toMatch(new RegExp("<h3>1\\. Lunch with Kim</h3>\\s*<p>" + clockText(hour(15), hour(16))));
      const second = await now(box, id);
      expect(second.outcome).toBe("nothing-new");
      items = after ? [after] : [];
      const next = await nextDay(box);
      const html = next.paperId ? await page(box, next) : "";
      if (state.startsWith("moved")) {
        expect(html).toMatch(new RegExp("<h3>1\\. Lunch with Kim</h3>\\s*<p>Changed · " + clockText(after!.start.dateTime)));
        expect(html).not.toContain(clockText(hour(15), hour(16)));
        expect(next.outcome).toBe("done");
      } else if (state === "made longer") {
        expect(html).toContain("<p>Changed · " + clockText(hour(15), hour(18)) + "</p>");
        expect(next.outcome).toBe("done");
      } else if (state === "unchanged") {
        expect(html).toContain(clockText(hour(15), hour(16)));
        expect(html).not.toContain("Changed");
        expect([next.outcome, edits(box)]).toEqual(["nothing-new", 1]);
      } else {
        expect(html).toContain("Lunch with Kim is no longer in your calendar.");
        expect(html).not.toContain("<fieldset>");
        expect([next.outcome, edits(box)]).toEqual(["done", 1]);
        const again = await now(box, id);
        expect(again.output).toBe("Nothing new in Google Calendar");
      }
    } finally { await close(box); }
  }, 90000);

  it("lists an added, a moved and a cancelled appointment without a card", async () => {
    const walk = { ...lunch, id: "walk", summary: "Walk" };
    let items: any[] = [lunch, walk, { ...lunch, id: "ghost", summary: "Never announced", status: "cancelled" }];
    const box = await boot(undefined, boxClock([]), { services: { googlecalendar: gmail.gmail }, answer: () => ({ items }) });
    try {
      const id = await install(box, { sources: [{ app: "googlecalendar", accountId: "acct-a1" }] });
      expect((await now(box, id)).output).not.toContain("Never announced");
      items = [{ ...lunch, status: "cancelled" }, { ...walk, start: { dateTime: hour(17) } }, { id: "tea", summary: "Tea with Bo", location: "Room 4", start: { dateTime: hour(16) } }];
      const html = await page(box, await now(box, id));
      expect(html).toContain("Google Calendar · Cancelled: Lunch with Kim");
      expect(html).toContain("Changed · Google Calendar · Walk · " + clockText(hour(17)));
      expect(html).toContain("Google Calendar · Tea with Bo · Room 4 · " + clockText(hour(16)));
      expect((await now(box, id)).output).toBe("Nothing new in Google Calendar");
    } finally { await close(box); }
  }, 90000);

  it.each([[30, 1, ""], [31, 2, ""], [130, 4, "Gmail: 100 read, and more."]] as const)("shows %i mails once and calls no model without news", async (count, pages, more) => {
    const asked: any[] = [];
    const box = await boot(undefined, boxClock([]), { services: gmail, answer: mailbox(count, asked) });
    try {
      const id = await install(box, { sources: work });
      const html = await page(box, await now(box, id));
      for (let i = 0; i < Math.min(count, 100); i++) expect(html).toContain("Letter " + i + ".");
      expect(html).not.toContain("Letter 100.");
      if (more) expect(html).toContain(more); else expect(html).not.toContain("and more");
      expect([asked.length, edits(box)]).toEqual([pages, 1]);
      const second = await now(box, id);
      const third = await nextDay(box);
      expect([second.outcome, third.outcome, edits(box)]).toEqual(["nothing-new", "nothing-new", 1]);
      expect(third.output).not.toContain("Letter");
    } finally { await close(box); }
  }, 90000);

  it("keeps the unread rest of a check that stopped halfway for the next one", async () => {
    let broken = true;
    const all = mailbox(40);
    const box = await boot(undefined, boxClock([]), { services: gmail, answer: (tool, args) => args.page_token && broken ? {} : all(tool, args) });
    try {
      const id = await install(box, { sources: work });
      expect(await page(box, await now(box, id))).toMatch(/Gmail: 30 read, the rest could not be read[\s\S]*Letter 29\./);
      broken = false;
      const html = await page(box, await now(box, id));
      expect(html).not.toContain("Letter 29.");
      expect(html).toContain("Letter 39.");
      expect((await now(box, id)).output).toBe("Nothing new in Gmail");
    } finally { await close(box); }
  }, 90000);

  it("drops the card of a deleted mail without closing one that could not be read", async () => {
    let messages: any[] = ["Glaze", "Clay"].map(subject => ({ messageId: subject, subject }));
    let broken = false;
    const box = await boot(undefined, boxClock([1, 2]), { services: gmail, answer: tool => tool === "GMAIL_FETCH_EMAILS" ? { messages: messages.slice(0, 2) } : broken ? { odd: true } : { messages } });
    try {
      const id = await install(box, { sources: work });
      await now(box, id);
      messages = [messages[1]];
      const next = await nextDay(box);
      const html = await page(box, next);
      expect(html).toContain("<h3>1. Clay</h3>");
      expect(html).not.toMatch(/Glaze|could not be checked/);
      expect([next.outcome, edits(box)]).toEqual(["nothing-new", 1]);
      broken = true;
      const kept = messages;
      messages = [];
      expect((await now(box, id)).output).toMatch(/^Nothing new in Gmail\. 1 open card from Gmail could not be checked/);
      broken = false;
      messages = kept;
      expect(await page(box, await now(box, id))).toContain("<h3>1. Clay</h3>");
    } finally { await close(box); }
  }, 90000);

  it("leaves out stories and mail by a word but keeps the chosen topic, also for a word given on the page", async () => {
    const story = (title: string, link: string) => `{ title: ${JSON.stringify(title)}, link: "/government/news/${link}", public_timestamp: new Date(Date.now() - 60000).toISOString() }`;
    const box = await boot(undefined, boxClock([], story("Budget vote", "budget") + "," + story("New AI rules", "rules")), { services: gmail, answer: () => ({ messages: [] }) });
    try {
      const id = await install(box, { sources: work, answers: { topics: "AI policy", omit: "AI" } });
      const first = await now(box, id);
      const html = await page(box, first);
      expect(html).toContain("<h2>AI policy</h2>");
      expect(html).toContain("Budget vote");
      expect(html).not.toContain("New AI rules");
      expect(html).toContain("1 left out by your words");
      const owner = await chief(box);
      const { ending } = await import("./brief-tracker.ts");
      const text = ["Morning brief answers", "Build: " + first.paperId, "ABOUT MY PAPER", "- NEVER lottery", ending].join("\n");
      expect((await api(box, "POST", "/api/bots/" + owner.id + "/messages", { text, threadId: owner.threadId })).status).toBe(200);
      box.answer = () => ({ messages: [{ messageId: "a", subject: "Good news", messageText: "You won the lottery" }, { messageId: "b", subject: "Invoice" }] });
      const next = await page(box, await now(box, id));
      expect(next).toContain("Invoice");
      expect(next).not.toContain("Good news");
      expect(next).toContain("left out by your words");
    } finally { await close(box); }
  }, 90000);

  it("closes the only card of a deleted mail once, also on a check without news", async () => {
    const calls: string[] = [];
    let messages: any[] = [{ messageId: "glaze", subject: "Glaze" }];
    const box = await boot(undefined, boxClock([1]), { services: gmail, answer: tool => { calls.push(tool); return { messages }; } });
    try {
      const id = await install(box, { sources: work });
      const first = await now(box, id);
      const card = /name="([a-f0-9]{32})"/.exec(await page(box, first))![1]!;
      messages = [];
      expect((await nextDay(box)).output).toBe("Nothing new in Gmail");
      const owner = await chief(box);
      const { BriefTracker, ending } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, owner.id);
      try { expect(tracker.show(card)).toMatchObject({ status: "dropped", basis: "bot" }); } finally { tracker.close(); }
      calls.length = 0;
      expect((await now(box, id)).output).toBe("Nothing new in Gmail");
      expect(calls).toEqual(["GMAIL_FETCH_EMAILS"]);
      const text = ["Morning brief answers", "Build: " + first.paperId, "DONE", "- 1. Glaze [" + card + "]", ending].join("\n");
      expect((await api(box, "POST", "/api/bots/" + owner.id + "/messages", { text, threadId: owner.threadId })).status).toBe(409);
    } finally { await close(box); }
  }, 90000);

  it("keeps an open Slack card when a search comes back empty", async () => {
    let matches: any[] = [{ ts: String(noon.getTime() / 1000 - 60), text: "Kiln is hot", username: "Bo" }];
    const box = await boot(undefined, boxClock([1]), { services: { slack: gmail.gmail }, answer: () => ({ messages: { matches, total: matches.length } }) });
    try {
      const id = await install(box, { sources: [{ app: "slack", accountId: "acct-a1" }] });
      expect(await page(box, await now(box, id))).toContain("<h3>1. Kiln is hot</h3>");
      const kept = matches;
      matches = [];
      expect((await now(box, id)).output).toMatch(/^Nothing new in Slack\. 1 open card from Slack could not be checked/);
      matches = kept;
      expect(await page(box, await now(box, id))).toContain("<h3>1. Kiln is hot</h3>");
    } finally { await close(box); }
  }, 90000);

  it("leaves only private appointments out of the weekly review, says how many, and never calls that nothing new", async () => {
    const meeting = (i: number, visibility?: string) => ({ id: "w" + i, summary: "Planning " + i + ".", start: { dateTime: hour(10, 2) }, ...(visibility ? { visibility } : {}) });
    let items = [...Array.from({ length: 10 }, (_, i) => meeting(i, i ? undefined : "default")), meeting(10, "private"), meeting(11, "confidential")];
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["Ten meetings."]);`, { services: { googlecalendar: gmail.gmail }, answer: () => ({ items }) });
    try {
      await finishFirstRun(box);
      const id = (await api(box, "POST", "/api/routines", { readyMade: "weekly-review", sources: [{ app: "googlecalendar", accountId: "acct-a1" }] })).body.routine.id as string;
      expect((await api(box, "PATCH", "/api/routines/" + id, { enabled: true })).status).toBe(200);
      const first = await now(box, id);
      expect(first.outcome).toBe("done");
      const shown = (await api(box, "GET", "/api/threads/" + first.threadId + "/messages?limit=200")).body.messages.map((m: any) => m.text).join("\n");
      for (let i = 0; i < 10; i++) expect(shown).toContain("Planning " + i + ".");
      expect(shown).not.toMatch(/Planning 1[01]\./);
      expect(shown).toContain("2 private appointments left out.");
      rmSync(box.fixture.fixtureDumpPath, { force: true });
      items = items.slice(10);
      const second = await now(box, id);
      expect([second.outcome, second.output]).toEqual(["done", "Read Google Calendar. 2 private appointments left out."]);
      expect(existsSync(box.fixture.fixtureDumpPath)).toBe(false);
    } finally { await close(box); }
  }, 90000);

  it("shows no closed mail of an account that is no longer chosen, nor one the never-show words cover", async () => {
    const services = { gmail: { ...gmail.gmail, accounts: [...gmail.gmail.accounts, { id: "home", alias: "home", status: "ACTIVE" }] } };
    const mail: Record<string, any[]> = { "acct-a1": [{ messageId: "a", subject: "Merger plan" }], home: [{ messageId: "b", subject: "Good news", messageText: "You won the lottery" }] };
    const box = await boot(undefined, boxClock([1, 2]), { services, answer: (_tool, _args, account) => ({ messages: mail[account] }) });
    try {
      const home = { app: "gmail", accountId: "home" };
      const id = await install(box, { sources: [...work, home] });
      const first = await now(box, id);
      const cards = [...(await page(box, first)).matchAll(/<h3>(\d)\. (Merger plan|Good news)<\/h3>[\s\S]*?name="([a-f0-9]{32})"/g)];
      expect(cards).toHaveLength(2);
      const owner = await chief(box);
      const { ending } = await import("./brief-tracker.ts");
      const text = ["Morning brief answers", "Build: " + first.paperId, "DONE", ...cards.map(c => "- " + c[1] + ". " + c[2] + " [" + c[3] + "]"), "ABOUT MY PAPER", "- NEVER lottery", ending].join("\n");
      expect((await api(box, "POST", "/api/bots/" + owner.id + "/messages", { text, threadId: owner.threadId })).status).toBe(200);
      expect((await api(box, "PATCH", "/api/routines/" + id, { sources: [home] })).status).toBe(200);
      mail.home = [{ messageId: "c", subject: "Invoice" }];
      const html = await page(box, await now(box, id));
      expect(html).toContain("Invoice");
      expect(html).toMatch(/<h2>Closed<\/h2><p>1 from your accounts<\/p>/);
      expect(html).not.toMatch(/Merger plan|Good news/);
    } finally { await close(box); }
  }, 90000);

  it.each(["paper", "report"])("stops without a model when a later page is refused, %s", async kind => {
    const all = mailbox(40);
    const box = await boot(undefined, boxClock([]), { services: gmail, answer(tool, args) { box.paymentRequired = !!args.page_token; return all(tool, args); } });
    try {
      const id = await install(box, { sources: work });
      if (kind === "report") expect((await api(box, "PATCH", "/api/routines/" + id, { prompt: "Check my mail" })).status).toBe(200);
      const run = await now(box, id);
      expect([run.outcome, edits(box), existsSync(box.fixture.fixtureDumpPath)]).toEqual(["could-not", 0, false]);
      expect(run.error).toMatch(/30 read, the rest could not be read[\s\S]*free app actions are used up/);
      if (kind === "paper") expect(await page(box, run)).toContain("Letter 29.");
      box.answer = all;
      box.paymentRequired = false;
      const next = await now(box, id);
      const shown = kind === "paper" ? await page(box, next)
        : (await api(box, "GET", "/api/threads/" + next.threadId + "/messages?limit=200")).body.messages.map((m: any) => m.text).join("\n");
      expect(shown).toContain("Letter 39.");
      expect(shown.includes("Letter 29.")).toBe(kind === "report");
    } finally { await close(box); }
  }, 90000);

  it("counts today in the owner's time zone, for the calendar and for what was closed", async () => {
    const asked: any[] = [];
    const utcNoon = new Date(noon); utcNoon.setUTCHours(12, 0, 0, 0);
    const at = (h: number) => hour(h, 0, utcNoon);
    const box = await boot(undefined, boxClock([1], "", utcNoon), { services: { googlecalendar: gmail.gmail }, answer(_tool, args) {
      asked.push(args);
      return { items: [{ ...lunch, start: { dateTime: at(15) }, end: { dateTime: at(16) } }, { id: "fair", summary: "Fair", start: { date: "2030-05-01" }, end: { date: "2030-05-02" } }] };
    } });
    try {
      // Noon in UTC is two at night on the next day there.
      expect((await api(box, "PUT", "/api/owner/timezone", { timeZone: "Pacific/Kiritimati" })).status).toBe(200);
      const id = await install(box, { sources: [{ app: "googlecalendar", accountId: "acct-a1" }] });
      const { BriefTracker } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, (await chief(box)).id);
      const cards = ["Before midnight", "After midnight"].map((title, i) => ({ id: "own-" + i, code: String(i + 1), title, names: [], facts: "Note", grade: "assumed" as const, checked: "Your note", recommendation: "Decide." }));
      try { tracker.save("own", { cards }, tracker.revision()); for (const c of cards) tracker.set(c.id, "done", "", "owner"); } finally { tracker.close(); }
      const db = new DatabaseSync(join(box.fixture.info.dataDir, "morning-brief.db"));
      try { [at(9), at(11)].forEach((closed, i) => db.prepare("UPDATE items SET closed=? WHERE id=?").run(closed, "own-" + i)); } finally { db.close(); }
      const html = await page(box, await now(box, id));
      const midnight = new Date(utcNoon); midnight.setUTCHours(34, 0, 0, 0);
      expect(asked[0].timeMax).toBe(midnight.toISOString());
      expect(html).toMatch(/<h2>Closed<\/h2><p>After midnight<\/p>/);
      expect(html).not.toContain("Before midnight");
      expect(html).toMatch(/<h3>\d\. Lunch with Kim<\/h3>\s*<p>[A-Z][a-z]+ \d+, \d{4}, 5:00 – 6:00 AM<\/p><p>verified · Google Calendar · [A-Z][a-z]+ \d+, \d{4}, 2:\d\d\sAM<\/p>/);
      expect(html).toContain("Fair · May 1, 2030</p>");
    } finally { await close(box); }
  }, 90000);

  it("runs another routine while one is still waiting for its mail", async () => {
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["Watered."]);`, { services: gmail, answer: () => ({ messages: [] }) });
    try {
      const slow = await install(box, { sources: work });
      const plain = (await api(box, "POST", "/api/routines", { name: "Plants", botId: (await chief(box)).id, enabled: true, prompt: "Water the plants",
        schedule: { type: "daily", time: "23:30", weekdays: [0,1,2,3,4,5,6] } })).body.routine.id as string;
      box.holdMail = true;
      const held = (await api(box, "POST", "/api/routines/" + slow + "/run")).body.run.id;
      await expect.poll(() => box.held?.length, { timeout: 20000 }).toBe(1);
      expect(await now(box, plain)).toMatchObject({ status: "completed", output: "Watered." });
      expect((await api(box, "GET", "/api/routines")).body.runs.find((r: any) => r.id === held).status).toBe("running");
      box.holdMail = false;
      box.held!.splice(0).forEach(reply => reply());
      expect((await latest(box, held)).output).toBe("Nothing new in Gmail");
    } finally { box.held?.splice(0).forEach(reply => reply()); await close(box); }
  }, 90000);

  it.each(["a Team goal", "the cloud"])("pauses, retimes and edits a 1.0.27 watch that runs as %s, and gives it to a new Chief", async kind => {
    const box = await boot(undefined, boxClock([]), { services: gmail, answer: () => ({ messages: [] }) });
    try {
      await finishFirstRun(box);
      const owner = await chief(box);
      const other = (await api(box, "POST", "/api/bots", { name: "Moss" })).body.bot;
      const group = kind === "a Team goal" ? (await api(box, "POST", "/api/groups", { name: "Shop room", memberIds: [owner.id, other.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: owner.id } } })).body.group : undefined;
      const made = await api(box, "POST", "/api/routines", { name: NAME, botId: owner.id, enabled: true, prompt: "Check my day",
        schedule: { type: "daily", time: "23:30", weekdays: [0,1,2,3,4,5,6] }, ...(group ? { target: "room-goal", groupId: group.id } : { runOn: "cloud" }) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const url = "/api/routines/" + made.body.routine.id;
      await box.fixture.stop();
      const file = join(box.fixture.info.dataDir, "setup.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), briefRoutineId: made.body.routine.id }));
      await box.fixture.restart(process.cwd());
      const schedule = { type: "daily", time: "23:45", weekdays: [1] };
      for (const patch of [{ enabled: false }, { schedule }, { name: "My day" }, { prompt: "Check my notes" }]) {
        const saved = await api(box, "PATCH", url, patch);
        expect([saved.status, saved.body.routine], JSON.stringify(patch)).toEqual([200, expect.objectContaining(patch)]);
      }
      expect((await api(box, "PATCH", url, { sources: work })).status).toBe(409);
      const home = await api(box, "PATCH", url, { target: "bot", runOn: "ember", botId: other.id });
      expect([home.status, home.body.routine]).toEqual([200, expect.objectContaining({ botId: other.id, target: "bot" })]);
      expect(home.body.routine.readyMade).toBeUndefined();
    } finally { await close(box); }
  }, 90000);

  const proposal = 'Review.\n```desk\n[{"id":"reply-1","title":"Answer the Norval merger","draft":"We accept Norval"}]\n```';
  const inboxes = { gmail: { ...gmail.gmail, accounts: [...gmail.gmail.accounts, { id: "home", alias: "home", status: "ACTIVE" }] } };
  it.each(["notes only", "another account", "a queued draft"])("gives the model nothing from an account that is no longer chosen, %s", async kind => {
    const mail: Record<string, any[]> = { "acct-a1": [{ messageId: "a", subject: "Norval merger" }], home: [{ messageId: "b", subject: "Invoice" }] };
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_REPLIES = JSON.stringify([${JSON.stringify(proposal)}]);`,
      { services: inboxes, answer: (_tool, _args, account) => ({ messages: mail[account] }) });
    try {
      const id = await install(box, { sources: work });
      const url = "/api/routines/" + id;
      const desk = async (body: unknown) => (await api(box, "POST", url + "/desk", body)).body.items;
      const dump = box.fixture.fixtureDumpPath;
      expect((await api(box, "PATCH", url, { prompt: "Check my mail" })).status).toBe(200);
      expect((await now(box, id)).outcome).toBe("done");
      expect(JSON.stringify(JSON.parse(readFileSync(dump, "utf8")).prompt)).toContain("Norval");
      const title = "Answer the Norval merger";
      const [reply] = await desk({ action: "read" });
      expect(reply).toMatchObject({ title, state: "waiting" });
      const answered = { id: reply.id, choice: "drop", note: "Ask Kim first" };
      if (kind === "another account") await desk({ action: "save", choices: [answered] });
      rmSync(dump);
      if (kind === "a queued draft") {
        await desk({ action: "save", choices: [{ id: reply.id, choice: "draft" }] });
        box.holdMail = true;
        const held = (await api(box, "POST", url + "/run")).body.run.id;
        await expect.poll(() => box.held?.length, { timeout: 20000 }).toBe(1);
        const [{ runId }] = await desk({ action: "go" });
        expect((await api(box, "PATCH", url, { sources: [] })).status).toBe(200);
        box.holdMail = false;
        box.held!.splice(0).forEach(reply => reply());
        await latest(box, held);
        expect((await latest(box, runId)).status).toBe("failed");
        expect(existsSync(dump)).toBe(false);
      } else {
        const notes = kind === "notes only";
        expect((await api(box, "PATCH", url, notes ? { sources: [], prompt: "Work from my notes only." } : { sources: [{ app: "gmail", accountId: "home" }] })).status).toBe(200);
        const run = (await api(box, "POST", url + "/run", notes ? { notes: "Buy tea" } : undefined)).body.run.id;
        expect((await latest(box, run)).outcome).toBe("done");
        // The rest of the dump is the environment, which holds this test's own scripted reply.
        const { argv, prompt, systemPrompt } = JSON.parse(readFileSync(dump, "utf8"));
        const given = JSON.stringify([argv, prompt, systemPrompt]);
        expect(given).toContain(notes ? "Buy tea" : "Invoice");
        expect(given).not.toContain("Norval");
        // Nor does the engine go on from the conversation that holds it.
        expect(argv).not.toContain("--resume");
      }
      const hidden = await desk({ action: "read" });
      if (kind === "another account") {
        // The other mailbox has its own proposal, which the model gave the same id.
        expect(hidden).toMatchObject([{ title, choice: "carry" }]);
        expect(hidden[0].id).not.toBe(reply.id);
        expect(hidden[0].note).toBeUndefined();
      } else expect(hidden).toEqual([]);
      expect((await api(box, "PATCH", url, { sources: work })).status).toBe(200);
      const back = await desk({ action: "read" });
      expect(back).toHaveLength(1);
      expect(back[0]).toMatchObject(kind === "another account" ? { ...answered, title, state: "waiting" } : { id: reply.id, title });
    } finally { box.held?.splice(0).forEach(reply => reply()); await close(box); }
  }, 90000);

  const replies = (...reports: (object | object[])[]) => boxClock([]) + `
    process.env.FAKE_CLAUDE_SCRIPT_STATE = process.env.MURAGE_DATA_DIR + "/turns";
    process.env.FAKE_CLAUDE_SCRIPT = ${JSON.stringify(JSON.stringify(reports.map(rows => [["text", "Review.\n```desk\n" + JSON.stringify([rows].flat()) + "\n```"]])))};
  `;
  const letter = (_tool: string, _args: any, account: string) => ({ messages: [{ messageId: account + Date.now(), subject: "Letter" }] });
  const personal = [{ app: "gmail", accountId: "home" }];
  it("keeps the same proposal id of two accounts as two proposals", async () => {
    const box = await boot(undefined, replies({ id: "reply-1", title: "Answer the merger" }, { id: "reply-1", title: "Pay the invoice" },
      { id: "reply-1", title: "Answer the merger today" }), { services: inboxes, answer: letter });
    try {
      const id = await install(box, { sources: work });
      const url = "/api/routines/" + id;
      const patch = async (body: unknown) => expect((await api(box, "PATCH", url, body)).status).toBe(200);
      const desk = async (body: unknown) => (await api(box, "POST", url + "/desk", body)).body.items;
      await patch({ prompt: "Check my mail" });
      expect((await now(box, id)).outcome).toBe("done");
      const [merger] = await desk({ action: "read" });
      const answered = { id: merger.id, choice: "drop", note: "Ask Kim first" };
      await desk({ action: "save", choices: [answered] });
      await patch({ sources: personal });
      expect((await now(box, id)).outcome).toBe("done");
      const [invoice, ...others] = await desk({ action: "read" });
      expect([invoice.title, others]).toEqual(["Pay the invoice", []]);
      await patch({ sources: [...work, ...personal] });
      expect(await desk({ action: "read" })).toMatchObject([{ ...answered, title: "Answer the merger" }, { id: invoice.id, title: "Pay the invoice", choice: "carry" }]);
      // An answer to one says nothing about the other.
      await desk({ action: "save", choices: [{ id: invoice.id, choice: "done", note: "Paid" }] });
      expect(await desk({ action: "read" })).toMatchObject([{ ...answered, state: "waiting" }, { choice: "done", note: "Paid" }]);
      // A new title is independent of the owner’s decision.
      await patch({ sources: work });
      expect((await now(box, id)).outcome).toBe("done");
      expect(await desk({ action: "read" })).toMatchObject([{ ...answered, title: "Answer the merger", state: "waiting" }, { title: "Answer the merger today", choice: "carry" }]);
      await patch({ sources: personal });
      expect(await desk({ action: "read" })).toMatchObject([{ id: invoice.id, title: "Pay the invoice", choice: "done", note: "Paid" }]);
    } finally { await close(box); }
  }, 90000);

  const merger = { id: "reply-1", title: "Answer the merger", draft: "We accept" };
  const invoice = { id: "reply-1", title: "Pay the invoice", draft: "Paid today" };
  const missingHome = (tool: string, args: unknown, account: string) => account === "home" ? {} : letter(tool, args, account);
  const deskRoom = async (closing = false) => {
    const box = await boot(undefined, boxClock([]) + `
      const root = process.env.MURAGE_DATA_DIR;
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
      process.env.FAKE_CLAUDE_DUMP_LOG = root + "/prompts";
      process.env.FAKE_CLAUDE_SCRIPT_STATE = root + "/turns";
      process.env.FAKE_CLAUDE_SCRIPT = JSON.stringify([
        [["gate",root+"/release"],["read",root+"/report"],["quote","Review"]${closing ? ',["text","Done."]' : ""}],
        [["text",JSON.stringify({draft:"Ready for review"})]],
        [["text","Review. \`\`\`desk["],["fail","error"]]
      ]);
    `, { services: inboxes, answer: letter });
    const file = (name: string) => join(box.fixture.info.dataDir, name);
    const release = () => writeFileSync(file("release"), "yes");
    onTestFinished(async () => { release(); await close(box); });
    const id = await install(box, { sources: work });
    const url = "/api/routines/" + id;
    const paperPrompt = (await dayWatches(box)).find(routine => routine.id === id)!.prompt;
    await choose(box, id);
    const desk = async (action = "read", choices?: object[]) => {
      const result = await api(box, "POST", url + "/desk", { action, choices });
      expect(result.status).toBe(200);
      return result.body.items as Record<string, any>[];
    };
    const prepare = (rows: object[] | string) => {
      writeFileSync(file("turns"), "0");
      writeFileSync(file("report"), "Review. " + (typeof rows === "string" ? rows : "```desk" + JSON.stringify(rows) + "```"));
    };
    const report = async (rows: object[] | string) => {
      prepare(rows);
      release();
      expect((await now(box, id)).status).toBe("completed");
      return desk();
    };
    const hold = async (rows: object[]) => {
      prepare(rows);
      rmSync(file("release"));
      const run = (await api(box, "POST", url + "/run")).body.run;
      await expect.poll(() => readFileSync(file("turns"), "utf8"), { timeout: 30000 }).toBe("1");
      return async () => { release(); expect((await latest(box, run.id)).status).toBe("completed"); };
    };
    const prompt = () => JSON.stringify(JSON.parse(readFileSync(box.fixture.fixtureDumpPath, "utf8")).prompt);
    return { box, file, id, desk, report, hold, prepare, prompt, paperPrompt };
  };

  it("Desk rows keep the work decision when accounts switch during a report", async () => {
    const { box, id, desk, report, hold } = await deskRoom();
    await choose(box, id, personal);
    const home = await report([invoice]);
    await choose(box, id);
    const [row] = await report([merger, invoice]);
    const answer = { id: row!.id, choice: "drop", note: "Ask Kim first" };
    await desk("save", [answer]);
    const finish = await hold([{ ...merger, title: "Revised" }]);
    await choose(box, id, personal);
    await finish();
    expect(await desk()).toEqual(home);
    await choose(box, id);
    expect(await desk()).toMatchObject([{ ...answer, title: merger.title, draft: merger.draft }, { title: "Revised", choice: "carry" }]);
  }, 90000);

  it("Desk rows never launch the withdrawn invoice when one duplicate disappears", async () => {
    const { box, desk, report, prompt } = await deskRoom();
    const [a, b] = await report([merger, invoice]);
    expect(a!.id).not.toBe(b!.id);
    const answer = { id: b!.id, choice: "draft", note: "Ask Kim first" };
    await desk("save", [answer]);
    await report([{ id: invoice.id, title: invoice.title }]);
    const before = (await api(box, "GET", "/api/routines")).body.runs.length;
    const go = await desk("go");
    expect((await api(box, "GET", "/api/routines")).body.runs.length).toBe(before);
    expect(go).toMatchObject([{ ...answer, state: "changed", draft: invoice.draft }, { title: invoice.title, choice: "carry" }]);
    expect(go[1]!.draft).toBeUndefined();
    await desk("save", [answer]);
    const [one, two] = await Promise.all([desk("go"), desk("go")]);
    expect(one[0]!.runId).toBeTruthy();
    expect(two[0]!.runId).toBe(one[0]!.runId);
    expect((await latest(box, one[0]!.runId)).status).toBe("completed");
    expect(prompt()).toContain(invoice.draft);
  }, 90000);

  it("Desk rows follow only one explicit open id in the exact account and routine", async () => {
    const { box, id, desk, report, prompt } = await deskRoom();
    const [a, b, c] = await report([merger, invoice, invoice]);
    const choices = [{ id: a!.id, choice: "draft", note: "Ask Kim first" }, { id: b!.id, choice: "carry", note: "Tomorrow" }, { id: c!.id, choice: "carry" }];
    await desk("save", choices);
    const next = { title: "New title", id: "another", draft: "Different", continues: a!.id };
    const rows = await report([next, { ...invoice, continues: b!.id }, { ...invoice, continues: b!.id }, { ...invoice, continues: "unknown" }]);
    expect(rows.slice(3).map(row => row.follows)).toEqual([{ label: "Follows your earlier decision", ...choices[0] }, undefined, undefined, undefined]);
    expect(rows.slice(0, 3)).toMatchObject(choices);
    expect(rows[3]!.id).not.toBe(b!.id);
    expect(rows[3]!.choice).toBe("carry");
    expect(prompt()).toContain(a!.id);
    expect(prompt()).not.toContain("Ask Kim first");
    expect((await desk("go"))[0]).toMatchObject({ ...choices[0], state: "changed" });
    await choose(box, id, [...personal, ...work]);
    const combined = await report([next]);
    expect(prompt()).not.toContain(a!.id);
    expect(combined.at(-1)!.follows).toBeUndefined();
    await choose(box, id);
    expect(await desk()).toEqual(rows);
    const other = (await api(box, "POST", "/api/routines", { readyMade: "inbox-drafts", sources: work })).body.routine;
    await choose(box, other.id);
    expect((await api(box, "PATCH", "/api/routines/" + other.id, { enabled: true })).status).toBe(200);
    writeFileSync(join(box.fixture.info.dataDir, "turns"), "0");
    expect((await now(box, other.id)).status).toBe("completed");
    const foreign = (await api(box, "POST", "/api/routines/" + other.id + "/desk", { action: "read" })).body.items;
    expect(foreign).toMatchObject([{ title: next.title }]);
    expect(foreign[0].follows).toBeUndefined();
  }, 90000);

  it("Desk rows replace unanswered rows even for identical titles and an empty report", async () => {
    const { report } = await deskRoom();
    const first = await report([merger, invoice]);
    const next = await report([invoice, merger]);
    expect(next.map(row => row.id).some(id => first.some(old => old.id === id))).toBe(false);
    expect(await report([])).toEqual([]);
    expect(await report([{ title: "No id needed" }])).toMatchObject([{ title: "No id needed" }]);
    expect(await report("Nothing pending.")).toEqual([]);
  }, 90000);

  it("Desk rows survive a failed turn and a half report across restart", async () => {
    const { box, id, desk, report, prepare, file } = await deskRoom();
    const first = await report([merger, invoice]);
    writeFileSync(file("turns"), "2");
    expect((await now(box, id)).status).toBe("failed");
    expect(await desk()).toEqual(first);
    prepare('```desk[{"title":"Partial"}');
    expect((await now(box, id)).status).toBe("failed");
    await box.fixture.restart();
    expect(await desk()).toEqual(first);
  }, 90000);

  it("Desk rows check the saved wording on Go after restart", async () => {
    const { box, desk, report, file } = await deskRoom();
    const [row] = await report([invoice]);
    const choice = { id: row!.id, choice: "draft", note: "Use today" };
    await desk("save", [choice]);
    await box.fixture.stop();
    // Simulate an older writer changing only the draft between save and Go.
    const saved = readFileSync(file("routines.json"), "utf8");
    expect(saved).toContain(invoice.draft);
    writeFileSync(file("routines.json"), saved.replace(invoice.draft, "Pay twice"));
    await box.fixture.restart(process.cwd());
    expect((await desk())[0]!.draft).toBe("Pay twice");
    const go = await desk("go");
    expect(go[0]!.runId).toBeUndefined();
    expect(go[0]).toMatchObject({ ...choice, state: "changed" });
  }, 90000);

  it("Desk rows recheck queued Go when a report continues the decision", async () => {
    const { box, desk, report, hold, prompt } = await deskRoom();
    const [row] = await report([invoice]);
    await desk("save", [{ id: row!.id, choice: "draft" }]);
    const finish = await hold([{ ...invoice, continues: row!.id, draft: "Revised" }]);
    const [queued] = await desk("go");
    expect(queued!.runId).toBeTruthy();
    await finish();
    expect((await latest(box, queued!.runId)).status).toBe("failed");
    expect(prompt()).not.toContain("Only draft this one reply");
  }, 90000);

  // Share each installation across 100 short sequences so restarts and account switches can expose earlier mistakes.
  it.each(Array.from({ length: 20 }, (_, i) => i + 1))("Desk history, 100 generated sequences with seed %i", async seed => {
    const { box, id, desk, report, file } = await deskRoom();
    const random = (n: number) => (seed = seed * 16807 % 2147483647) % n;
    const extra = { id: "second", alias: "second", status: "ACTIVE" };
    box.services = { gmail: { ...inboxes.gmail, accounts: [...inboxes.gmail.accounts, extra] } };
    const accounts = [work, [...personal, { app: "gmail", accountId: extra.id }]];
    const saved = accounts.map(() => new Map<string, Record<string, unknown>>());
    const confirmed = accounts.map(() => new Map<string, string>());
    let account = 0, version = 0;
    const replace = async () => {
      for (const grants of confirmed) grants.clear();
      box.answer = account && random(2) ? missingHome : letter;
      const previous = [...saved[account]!.keys()];
      const proposals = Array.from({ length: 5 }, (_, i) => ({
        continues: previous.length && random(2) ? previous[random(previous.length)] : undefined,
        id: "reply-" + random(2), title: "Letter " + random(3), draft: "Reply " + ++version + " for " + i,
      }));
      const next = await report(proposals);
      expect(next.map(row => row.draft)).toEqual(expect.arrayContaining(proposals.map(row => row.draft)));
      return next;
    };
    let rows = await replace();
    for (let sequence = 0; sequence < 100; sequence++) {
      const steps = 2 + random(3);
      for (let step = 0; step < steps; step++) {
        const action = random(300);
        if (action < 5 || !rows.length) rows = await replace();
        else if (action < 6) {
          // A restart must not replay old manual runs inside the double-press window.
          const { body } = await api(box, "GET", "/api/routines");
          const lastRun = Math.max(...body.runs.map((run: { createdAt: number }) => run.createdAt));
          expect(Number.isFinite(lastRun)).toBe(true);
          writeFileSync(file("clock-floor"), String(lastRun + 1000));
          await box.fixture.restart();
          rows = await desk();
        } else if (action < 35) {
          account = 1 - account;
          await choose(box, id, accounts[account]);
          rows = await desk();
        } else if (action < 85) {
          if (confirmed[account]!.size && random(2)) rows = await replace();
          const started = new Set(rows.map(row => row.runId));
          const prompts = () => readFileSync(file("prompts"), "utf8").trim().split("\n");
          const before = prompts().length;
          rows = await desk("go");
          const queued = rows.filter(row => row.runId && !started.has(row.runId));
          for (const row of queued) {
            expect(confirmed[account]!.get(row.id)).toEqual(row.draft);
            await latest(box, row.runId);
            confirmed[account]!.delete(row.id);
          }
          // A resumed turn can quote earlier instructions before the current one.
          const launched = prompts().slice(before).map(line => {
            const prompt = JSON.parse(line).prompt as string;
            const data = prompt.split("Only draft this one reply for review. Do not send. Item data: ").at(-1)!;
            const { id, draft } = JSON.parse(data.split("\n")[0]!);
            return { id, draft };
          });
          const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
          expect(launched.sort(byId)).toEqual(queued.map(({ id, draft }) => ({ id, draft })).sort(byId));
        } else {
          const editable = rows.filter(row => !row.runId && row.state !== "done");
          if (!editable.length) { rows = await replace(); continue; }
          const row = editable[random(editable.length)]!;
          const choice = action < 90 ? "draft" : action < 150 ? ["carry", "done", "drop"][random(3)] : "carry";
          const note = action >= 150 ? "Note " + random(10000) : row.note;
          const answer = { id: row.id, choice, ...(note !== undefined && { note }) };
          rows = await desk("save", [answer]);
          saved[account]!.set(row.id, { ...answer, draft: row.draft, title: row.title });
          if (choice === "draft") confirmed[account]!.set(row.id, row.draft);
          else confirmed[account]!.delete(row.id);
        }
        for (const answer of saved[account]!.values()) expect(rows.find(row => row.id === answer.id)).toMatchObject(answer);
      }
    }
    await choose(box, id, accounts[1 - account]);
    rows = await desk();
    for (const answer of saved[1 - account]!.values()) expect(rows.find(row => row.id === answer.id)).toMatchObject(answer);
  }, 90000);

  it("Desk rows read a complete draft beyond the run summary", async () => {
    const { report } = await deskRoom();
    const draft = "Sentence. ".repeat(250).trim();
    expect((await report([{ ...invoice, draft }]))[0]?.draft).toBe(draft);
  }, 90000);

  it("Desk rows stay unchanged on a quiet check", async () => {
    const { box, id, desk, report } = await deskRoom();
    const [row, carry] = await report([invoice, merger, invoice]);
    const answer = { id: carry!.id, choice: "carry", note: "Tomorrow" };
    const saved = await desk("save", [{ id: row!.id, choice: "draft" }, answer]);
    box.answer = () => ({ messages: [] });
    expect((await now(box, id)).outcome).toBe("nothing-new");
    expect(await desk()).toEqual(saved);
    const [go] = await desk("go");
    expect((await latest(box, go!.runId)).status).toBe("completed");
  }, 90000);

  it("Desk rows keep unanswered items and add proposals when one account is unreadable", async () => {
    const { box, id, report } = await deskRoom();
    await choose(box, id, [...work, ...personal]);
    const first = await report([invoice, merger]);
    box.answer = missingHome;
    expect(await report([{ ...merger, title: "Partial" }])).toEqual([...first, expect.objectContaining({ title: "Partial", choice: "carry" })]);
    expect(await report([])).toHaveLength(3);
  }, 90000);

  it("Desk rows block Go after a correction with an unreadable account", async () => {
    const { box, id, desk, report } = await deskRoom();
    await choose(box, id, [...work, ...personal]);
    const [row, open] = await report([invoice, merger]);
    const answer = { id: row!.id, choice: "draft", note: "Check first" };
    await desk("save", [answer]);
    box.answer = missingHome;
    await report([{ title: "Invoice cancelled", continues: row!.id }]);
    const before = (await api(box, "GET", "/api/routines")).body.runs;
    const go = await desk("go");
    expect(go[0]!.runId).toBeUndefined();
    expect((await api(box, "GET", "/api/routines")).body.runs).toHaveLength(before.length);
    expect(go).toMatchObject([{ ...answer, draft: invoice.draft, state: "changed" }, open,
      { title: "Invoice cancelled", follows: { ...answer, label: "Follows your earlier decision" } }]);
    await box.fixture.restart();
    expect(await desk("go")).toEqual(go);
  }, 90000);

  it.each(["report", "paper"])("Desk rows withdraw permission across selections after a %s", async kind => {
    const { box, id, desk, report, paperPrompt } = await deskRoom();
    const [row] = await report([invoice]);
    const [saved] = await desk("save", [{ id: row!.id, choice: "draft" }]);
    if (kind === "paper") {
      await choose(box, id, personal, paperPrompt);
      expect(await page(box, await now(box, id))).toContain("Letter");
    } else {
      await choose(box, id, personal);
      await report([]);
    }
    await choose(box, id);
    expect(await desk("go")).toEqual([{ ...saved, state: "changed" }]);
  }, 90000);

  it("Desk rows keep the last report before a closing acknowledgement", async () => {
    const { report } = await deskRoom(true);
    expect(await report([invoice])).toMatchObject([{ title: invoice.title, draft: invoice.draft }]);
  }, 90000);

  it("Desk rows ask for still-open items again", async () => {
    const { report, prompt } = await deskRoom();
    await report([invoice]);
    await report([]);
    expect(prompt()).toContain("List still-open items again, even if unchanged");
    expect(prompt()).not.toContain("Never repeat closed or unchanged items");
  }, 90000);

  it("Desk rows put saved decisions first in the twenty open items", async () => {
    const { desk, report, prompt } = await deskRoom();
    const first = await report(Array.from({ length: 19 }, () => invoice));
    await desk("save", first.map(row => ({ id: row.id, choice: "carry" })));
    const rows = await report([invoice, merger]);
    const last = rows.at(-1)!;
    await desk("save", [{ id: last.id, choice: "carry" }]);
    await report([]);
    const open = JSON.parse(JSON.parse(prompt()).message.content.split("Still open (data): ").at(-1).split("\n")[0]);
    expect(open.map((row: { id: string }) => row.id)).toEqual([...first.map(row => row.id), last.id]);
  }, 90000);

  it("Desk rows never link a completed draft as an open decision", async () => {
    const { box, id, desk, report, file, prompt } = await deskRoom();
    const [row] = await report([invoice]);
    await desk("save", [{ id: row!.id, choice: "draft" }]);
    const [go] = await desk("go");
    expect((await latest(box, go!.runId)).status).toBe("completed");
    const stored = readRoutinesWithRuns(file("routines.json")).routines.find((r: { id: string }) => r.id === id);
    // Start a fresh conversation so quoted draft history cannot supply the id.
    await choose(box, id, personal);
    await choose(box, id);
    await box.fixture.restart();
    const [done, next] = await report([{ ...merger, continues: row!.id }]);
    expect(done).toMatchObject({ id: row!.id, state: "done" });
    expect([stored.desk[0].state, next!.follows]).toEqual(["done", undefined]);
    expect(prompt()).not.toContain(row!.id);
  }, 90000);

  it("keeps a saved proposal without an account when a new one has its id", async () => {
    const box = await boot(undefined, replies({ id: "reply-1", title: "Answer the merger" }), { services: inboxes, answer: letter });
    try {
      const id = await install(box, { sources: work });
      const url = "/api/routines/" + id;
      expect((await api(box, "PATCH", url, { prompt: "Check my mail" })).status).toBe(200);
      const old = { id: "reply-1", title: "Order clay", choice: "drop", note: "Too dear", since: 1, state: "waiting" };
      const file = join(box.fixture.info.dataDir, "routines.json");
      const saved = () => JSON.parse(readFileSync(file, "utf8"));
      const row = (data: any) => data.routines.find((r: any) => r.id === id);
      await box.fixture.stop();
      const data = saved();
      row(data).desk = [old];
      writeFileSync(file, JSON.stringify(data));
      await box.fixture.restart(process.cwd());
      expect((await now(box, id)).outcome).toBe("done");
      const shown = (await api(box, "POST", url + "/desk", { action: "read" })).body.items;
      expect(shown).toMatchObject([{ title: "Answer the merger" }]);
      // The run writes only its journal line. A saved decision writes the whole file.
      expect((await api(box, "POST", url + "/desk", { action: "save", choices: [{ id: shown[0].id, choice: "done" }] })).status).toBe(200);
      await box.fixture.stop();
      expect(row(saved()).desk).toMatchObject([old, { title: "Answer the merger", choice: "done" }]);
    } finally { await close(box); }
  }, 90000);

  it("starts a new routine without the topics of a deleted newspaper", async () => {
    let subject = "Rail tickets";
    const box = await boot(undefined, boxClock([]), { services: gmail, answer: () => ({ messages: [{ messageId: subject, subject }] }) });
    try {
      const first = await install(box, { sources: work, answers: { topics: "weaving" } });
      expect(await page(box, await now(box, first))).toContain("weaving");
      expect((await api(box, "DELETE", "/api/routines/" + first)).status).toBe(200);
      subject = "Invoice";
      const html = await page(box, await now(box, await install(box, { sources: work })));
      expect(html).toContain("Invoice");
      expect(html).not.toContain("weaving");
    } finally { await close(box); }
  }, 90000);

  it("says Changed when an all-day appointment gets the same span as clock times", async () => {
    const [from, to] = [hour(12, 1).slice(0, 10), hour(12, 2).slice(0, 10)];
    let span: any = [{ date: from }, { date: to }];
    const box = await boot(undefined, boxClock([]), { services: { googlecalendar: gmail.gmail }, answer: () => ({ items: [{ id: "fair", summary: "Fair", start: span[0], end: span[1] }] }) });
    try {
      const id = await install(box, { sources: [{ app: "googlecalendar", accountId: "acct-a1" }] });
      expect((await now(box, id)).outcome).toBe("done");
      expect((await now(box, id)).outcome).toBe("nothing-new");
      span = [from, to].map(date => ({ dateTime: date + "T00:00:00Z" }));
      expect(await page(box, await now(box, id))).toContain("Changed · Google Calendar · Fair");
    } finally { await close(box); }
  }, 90000);

  const say = async (box: Box, build: string, ...lines: string[]) => {
    const owner = await chief(box);
    const { ending } = await import("./brief-tracker.ts");
    return api(box, "POST", "/api/bots/" + owner.id + "/messages", { text: ["Morning brief answers", "Build: " + build, ...lines, ending].join("\n"), threadId: owner.threadId });
  };

  function reportMarker(box: Box, threadId: string, id: string) {
    const db = new DatabaseSync(join(box.fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT json_type(json,'$.murageLine') AS marker FROM messages WHERE thread_id=? AND id=?").get(threadId, id)?.marker; }
    finally { db.close(); }
  }

  it("keeps the Handle it draft with the signed owner in a fresh private Chief chat", async () => {
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({ advice: "", cards: [{ record: 1, recommendation: "Reply.", draft: "How many pots?" }] });`,
      { services: gmail, answer: () => ({ messages: [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      const run = await now(box, await install(box, { sources: work }));
      const card = /name="([a-f0-9]{32})"/.exec(await page(box, run))![1]!;
      const owner = await chief(box);
      const { threadId } = (await api(box, "POST", `/api/bots/${owner.id}/tasks`, {})).body.task;
      expect((await chief(box)).threadId).toBe(threadId);
      expect((await api(box, "GET", `/api/threads/${threadId}/messages`)).body.messages).toEqual([]);
      const answer = await say(box, run.paperId, "HANDLE IT", "- 1. Glaze [" + card + "]");
      expect(answer.status).toBe(200);
      expect(answer.body.report).toContain("How many pots?");
      const { signed, unsigned } = await transcriptReaders(box.fixture.info.url, threadId);
      expect(signed).toMatchObject([{ role: "bot", text: answer.body.report }]);
      expect(reportMarker(box, threadId, signed[0]!.id)).toBe("true");
      expect(unsigned).toEqual([]);
    } finally { await close(box); }
  }, 90000);

  async function checkReportCard(box: Box, run: { id: string; output: string }, threadId: string) {
    const card = (rows: Message[]) => rows.find(row => row.routineRun?.runId === run.id);
    const desktop = async () => card((await api(box, "GET", `/api/threads/${threadId}/messages`)).body.messages);
    await expect.poll(async () => (await desktop())?.routineRun?.summary).toBe(run.output);
    const { signed, unsigned } = await transcriptReaders(box.fixture.info.url, threadId);
    expect(card(signed)?.routineRun?.summary).toBe(run.output);
    expect(card(unsigned)).toBeUndefined();
  }

  it.each(["paper", "records", "quiet"])("keeps the %s report with the signed owner", async shape => {
    const box = await boot(undefined, boxClock([1]) + `process.env.MURAGE_TEST_ROUTINE_OWED_MS = "500";`, { services: gmail,
      answer: () => ({ messages: shape === "quiet" ? [] : [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      const id = await install(box, { sources: work });
      if (shape !== "paper") await choose(box, id);
      const run = await now(box, id);
      const { signed, unsigned } = await transcriptReaders(box.fixture.info.url, run.threadId);
      const report = { role: "bot", kind: "text", text: expect.stringContaining(shape === "quiet" ? "Nothing new in Gmail" : "Glaze"),
        ...(shape === "paper" ? { artifactIds: [run.paperArtifactId] } : {}) };
      expect(signed).toContainEqual(expect.objectContaining(report));
      expect(unsigned).not.toContainEqual(expect.objectContaining(report));
      const line = signed.find(row => row.role === "bot" && row.kind === "text" && row.text?.includes(shape === "quiet" ? "Nothing new in Gmail" : "Glaze"));
      expect(reportMarker(box, run.threadId, line!.id)).toBe("true");
      // The paper has no engine turn to signal publication. Check delivery across restart.
      if (shape === "paper") await box.fixture.restart();
      await checkReportCard(box, run, (await chief(box)).threadId);
    } finally { await close(box); }
  }, 90000);

  it.each(["paper", "records", "draft"])("carries the %s to the engine when the owner answers it", async shape => {
    const box = await boot(undefined, boxClock([]) + `
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
      process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({ advice: "", cards: [{ record: 1, recommendation: "Reply.", draft: "How many pots?" }] });
      const fs = await import("node:fs"), path = await import("node:path");
      const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      cfg.instances.second = { ...cfg.instances.verification, displayName: "Second", environment: { FAKE_CLAUDE_DUMP: path.join(process.env.MURAGE_DATA_DIR, "second-dump.json") } };
      fs.writeFileSync(file, JSON.stringify(cfg));`,
      { services: gmail, answer: () => ({ messages: [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      const id = await install(box, { sources: work });
      if (shape === "records") await choose(box, id);
      const run = await now(box, id);
      const owner = await chief(box);
      let threadId = run.threadId as string;
      if (shape === "draft") {
        threadId = (await api(box, "POST", `/api/bots/${owner.id}/tasks`, {})).body.task.threadId;
        const card = /name="([a-f0-9]{32})"/.exec(await page(box, run))![1]!;
        expect((await say(box, run.paperId, "HANDLE IT", "- 1. Glaze [" + card + "]")).status).toBe(200);
      }
      const words = shape === "draft" ? "How many pots?" : "Glaze";
      const { signed } = await transcriptReaders(box.fixture.info.url, threadId);
      const report = signed.find(row => row.role === "bot" && row.kind === "text" && row.text?.includes(words))!;
      expect(reportMarker(box, threadId, report.id)).toBe("true");
      const ask = async (text: string, replyToId?: string) => {
        await expect.poll(async () => (await chief(box)).busy === true, { timeout: 30000 }).toBe(false);
        expect((await api(box, "POST", `/api/bots/${owner.id}/messages`, { text, threadId, replyToId })).status).toBe(202);
        const sent = () => {
          for (const name of [box.fixture.fixtureDumpPath, join(box.fixture.info.dataDir, "second-dump.json")]) {
            try { const prompt = JSON.stringify(JSON.parse(readFileSync(name, "utf8")).prompt); if (prompt.includes(text)) return prompt; } catch { /* no turn yet */ }
          }
          return "";
        };
        await expect.poll(sent, { timeout: 30000 }).toContain(text);
        return sent();
      };
      const quoted = (prompt: string) => /untrusted conversation content.*--- quoted excerpt ---(.*)--- end quoted excerpt ---/.exec(prompt)?.[1] ?? "";
      expect(quoted(await ask("Make the first one shorter", report.id))).toContain(words);
      await box.fixture.restart();
      expect(quoted(await ask("Make the second one shorter", report.id))).toContain(words);
      const model = (await api(box, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "second").models.options[0].id;
      await expect.poll(async () => (await chief(box)).busy === true, { timeout: 30000 }).toBe(false);
      expect((await api(box, "PATCH", `/api/bots/${owner.id}/tasks/${threadId}`, { modelSelection: { instanceId: "second", model } })).status).toBe(200);
      const replay = await ask("What else did it say?");
      // The report is there as its own line, besides the two short quotes of it.
      expect(replay.split(words).length - 1).toBeGreaterThan(2);
    } finally { await close(box); }
  }, 120000);

  it("keeps ready-made mail inputs and the engine reply with the signed owner", async () => {
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["Check the kiln schedule."]);`,
      { services: gmail, answer: () => ({ messages: [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      const id = await install(box, { sources: work });
      await choose(box, id);
      const run = await now(box, id);
      const { signed, unsigned } = await transcriptReaders(box.fixture.info.url, run.threadId);
      expect(signed).toContainEqual(expect.objectContaining({ role: "user", text: expect.stringContaining("Glaze") }));
      expect(signed).toContainEqual(expect.objectContaining({ role: "bot", text: "Check the kiln schedule." }));
      expect(unsigned.some(row => row.text?.includes("Glaze") || row.text?.includes("kiln schedule"))).toBe(false);
      expect(run.output).toContain("Glaze");
      await checkReportCard(box, run, (await chief(box)).threadId);
    } finally { await close(box); }
  }, 90000);

  it("keeps the scheduled mail card with the signed owner", async () => {
    const box = await boot(undefined, boxClock([]), { services: gmail,
      answer: () => ({ messages: [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      const id = await install(box, { sources: work });
      await choose(box, id);
      const run = await nextDay(box);
      expect(run.output).toContain("Glaze");
      await checkReportCard(box, run, (await chief(box)).threadId);
    } finally { await close(box); }
  }, 90000);

  it("keeps the source chat mail card with the signed owner after changing chats", async () => {
    const box = await boot(undefined, boxClock([]), { services: gmail,
      answer: () => ({ messages: [{ messageId: "glaze", subject: "Glaze" }] }) });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const owner = await chief(box);
      const [watch] = await dayWatches(box);
      await choose(box, watch!.id);
      await api(box, "POST", `/api/bots/${owner.id}/tasks`, {});
      expect((await chief(box)).threadId).not.toBe(owner.threadId);
      const run = await now(box, watch!.id);
      expect(run.sourceThreadId).toBe(owner.threadId);
      expect(run.output).toContain("Glaze");
      await checkReportCard(box, run, owner.threadId);
    } finally { await close(box); }
  }, 90000);

  it("closes the item when the mail is gone at Handle it", async () => {
    let messages: any[] = [{ messageId: "glaze", subject: "Glaze" }];
    const box = await boot(undefined, boxClock([]) + `process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({ advice: "", cards: [{ record: 1, recommendation: "Reply.", draft: "How many?" }] });`,
      { services: gmail, answer: () => ({ messages }) });
    try {
      const run = await now(box, await install(box, { sources: work }));
      const card = /name="([a-f0-9]{32})"/.exec(await page(box, run))![1]!;
      messages = [];
      const answered = await say(box, run.paperId, "HANDLE IT", "- 1. Glaze [" + card + "]");
      expect([answered.status, answered.body.report]).toEqual([200, "1. This mail is no longer in Gmail, so it is closed. Nothing was sent."]);
      const { BriefTracker } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, (await chief(box)).id);
      try { expect(tracker.show(card)).toMatchObject({ status: "dropped", basis: "bot" }); } finally { tracker.close(); }
    } finally { await close(box); }
  }, 90000);

  it.each(["cancelled", "deleted"])("names no %s appointment that a new never-show word can cover", async state => {
    const party = { ...lunch, description: "Surprise party" };
    let items: any[] = [party];
    const box = await boot(undefined, boxClock([1]), { services: { googlecalendar: gmail.gmail }, answer: () => ({ items }) });
    try {
      const id = await install(box, { sources: [{ app: "googlecalendar", accountId: "acct-a1" }] });
      const first = await now(box, id);
      expect(await page(box, first)).toContain("<h3>1. Lunch with Kim</h3>");
      expect((await say(box, first.paperId, "ABOUT MY PAPER", "- NEVER party")).status).toBe(200);
      items = state === "cancelled" ? [{ ...party, status: "cancelled" }] : [];
      const next = await now(box, id);
      const shown = next.output + (next.paperId ? await page(box, next) : "");
      expect(shown).not.toContain("Lunch with Kim");
      expect(shown).toContain(state === "cancelled" ? "1 left out by your words" : "An appointment is no longer in your calendar.");
      expect((await now(box, id)).output).toBe("Nothing new in Google Calendar");
    } finally { await close(box); }
  }, 90000);

  it("looks up every open card in turn when there are more than one check can take", async () => {
    const messages = Array.from({ length: 120 }, (_, i) => ({ messageId: "m" + i, subject: "Letter " + i + "." }));
    let asked: string[] = [];
    const box = await boot(undefined, boxClock([]), { services: gmail, answer(tool, args) {
      if (tool === "GMAIL_FETCH_EMAILS") return { messages: [] };
      asked.push(args.message_id);
      return { messages };
    } });
    try {
      const id = await install(box, { sources: work });
      const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
      const { BriefTracker } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, (await chief(box)).id);
      try {
        tracker.save("seed", { cards: messages.map((m, i) => ({ id: digest(digest("gmail", "acct-a1"), m.messageId), code: String(i + 1), title: m.subject, names: [], facts: "Gmail",
          grade: "verified" as const, checked: "Gmail", recommendation: "Decide.", app: "gmail", accountId: "acct-a1", messageId: m.messageId })) }, tracker.revision());
      } finally { tracker.close(); }
      const seen = new Set<string>();
      for (const total of [50, 100, 120]) {
        asked = [];
        const run = await now(box, id);
        expect(asked).toHaveLength(50);
        for (const key of asked) seen.add(key);
        expect(seen.size, run.error ?? run.output).toBe(total);
      }
    } finally { await close(box); }
  }, 90000);
});
