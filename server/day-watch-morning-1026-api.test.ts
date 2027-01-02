// H68 "Keep an eye on my day" is offered to the Chief once Gmail or Calendar is connected, after the
// first run is finished. Entry point: the real GET /api/connectors/connected on a booted server with a fake broker.
// Owners: server/day-watch.ts + this file = q1026-small-firstrun; the onboarding flow it must not touch = its own lanes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { NAME, gmail, work, type Box, boot, close, api, readConnected, turnOnWatch, dayWatches, chief, choose, finishFirstRun } from "./testing/day-watch-fixture.ts";

describe("next scheduled morning", () => {
  const clock = `
    const { existsSync: advanced } = await import("node:fs");
    const RealDate = Date;
    const start = new Date(${Date.now()}); // Both boots use the same day even across midnight.
    start.setHours(12, 0, 0, 0);
    if (advanced(process.env.MURAGE_DATA_DIR + "/tomorrow")) start.setDate(start.getDate() + 1);
    const offset = start.getTime() - Date.now();
    globalThis.Date = class extends RealDate {
      static now() { return RealDate.now() + offset; }
      constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])); }
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => String(url).startsWith("https://www.gov.uk/api/search.json?")
      ? Promise.resolve(Response.json({ results: [] }))
      : String(url).startsWith("https://api.datacite.org/") ? Promise.resolve(new Response("", {status:503})) : originalFetch(url, opts);
    process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({ advice: "Review quantities.", cards: [
      {record: 1, recommendation: "Confirm the order.", draft: "How many pots?"},
      {record: 2, recommendation: "Check availability.", draft: "Which date?"}
    ] });
    process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(["Please provide notes."]);
  `;
  const services = { ...gmail, googlecalendar: gmail.gmail, slack: gmail.gmail };
  const path = (id: string) => "/api/routines/" + id;
  async function install(box: Box, topics?: string) {
    await finishFirstRun(box);
    const sources = Object.keys(box.services).map(app => ({ app, accountId: "acct-a1" }));
    return (await api(box, "POST", "/api/routines", { readyMade: "morning-brief", sources, answers: topics ? { topics } : {} })).body.routine.id as string;
  }
  async function finished(box: Box, id: string, manual: boolean) {
    const read = async () => (await api(box, "GET", "/api/routines")).body.runs.find((run: any) =>
      run.routineId === id && run.triggerSource === (manual ? "manual" : "schedule"));
    await expect.poll(async () => (await read())?.status, { timeout: 60000 }).toMatch(/^(failed|completed)$/);
    return read();
  }
  async function tomorrow(box: Box, id: string) {
    expect((await api(box, "PATCH", path(id), { enabled: true })).status).toBe(200);
    writeFileSync(join(box.fixture.info.dataDir, "tomorrow"), "yes");
    await box.fixture.restart();
    return finished(box, id, false);
  }
  it("leaves trial notes and proposals out of the next paper", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: [{ messageId: "new", subject: "Workshop" }] }) });
    try {
      const id = await install(box);
      await api(box, "POST", path(id) + "/run", { notes: "Private piano lesson" });
      expect((await finished(box, id, true)).output).toContain("Private piano lesson");
      const next = await tomorrow(box, id);
      expect(next.output).toContain("Workshop");
      const { briefRoot } = await import("./morning-brief.ts");
      const page = readFileSync(join(briefRoot(box.fixture.info.dataDir, (await chief(box)).id), next.paperId + ".html"), "utf8");
      expect(page).not.toContain("Private piano lesson");
      expect(page).not.toContain("Check availability.");
    } finally { await close(box); }
  }, 90000);

  it.each(["disconnected", "changed with note", "402", "unchanged", "switched chat"])("keeps undelivered requests on the page and checks only mail once, %s", async mode => {
    const calls: string[] = [];
    let messageId = "original";
    const box = await boot(undefined, clock, { services, answer(tool, args) {
      calls.push(tool);
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        const i = args.message_id.slice(-1);
        return { subject: i === "0" ? "Pottery" : "Weaving", messageId: messageId + i };
      }
      if (tool !== "GMAIL_FETCH_EMAILS") return tool.startsWith("SLACK") ? { messages: { matches: [] } } : { items: [] };
      return { messages: ["Pottery", "Weaving"].map((subject, i) => ({ subject, threadId: subject, messageId: messageId + i })) };
    } });
    try {
      const id = await install(box);
      const owner = await chief(box);
      await api(box, "POST", path(id) + "/run");
      const first = await finished(box, id, true);
      const { BriefTracker, ending } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, owner.id);
      const cards = JSON.parse(String(tracker.build(first.paperId)?.data)).cards;
      tracker.close();
      expect(cards.map((c: any) => c.title)).toEqual(["Pottery", "Weaving"]);
      const text = ["Morning brief answers", "Build: " + first.paperId, "HANDLE IT",
        ...cards.flatMap((c: any) => ["- " + c.code + ". " + c.title + " [" + c.id + "]", ...(mode === "changed with note" ? ["Note: Warmer"] : [])]), ending].join("\n");
      if (mode === "changed with note") messageId = "new";
      if (mode === "disconnected") box.services = {};
      box.paymentRequired = mode === "402";
      calls.length = 0;
      const paste = () => api(box, "POST", "/api/bots/" + owner.id + "/messages", { text, threadId: owner.threadId });
      box.holdMail = mode === "switched chat";
      const pending = paste();
      if (box.holdMail) {
        try {
          await expect.poll(() => box.held?.length).toBe(1);
          const switched = await api(box, "POST", "/api/bots/" + owner.id + "/tasks", {});
          expect(switched.body.task.threadId).not.toBe(owner.threadId);
        } finally { box.held?.shift()?.(); }
      }
      const result = await pending;
      const replay = await paste();
      // One request holds both lookups, and nothing else of the mailbox is read.
      expect.soft(calls).toEqual(Array(mode === "disconnected" ? 0 : 2).fill("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"));
      box.services = services;
      box.paymentRequired = box.holdMail = false;
      const next = await tomorrow(box, id);
      const after = new BriefTracker(box.fixture.info.dataDir, owner.id);
      try {
        expect.soft(cards.map((c: any) => after.show(c.id)?.status)).toEqual(Array(2).fill(mode === "unchanged" ? "with_bot" : "open"));
      } finally { after.close(); }
      if (mode === "unchanged") {
        expect(result.body.report).toContain("How many pots?");
        expect(next.output ?? "").not.toMatch(/Pottery|Weaving/);
      } else {
        expect(next.output ?? "").toContain("Pottery");
        expect(next.output ?? "").toContain("Weaving");
        if (mode === "switched chat") {
          expect(result.status).toBe(409);
          expect(replay.status).toBe(403);
          return;
        }
        expect(result.body.report).not.toMatch(/How many pots|Which date/);
      }
      expect(replay.status).toBe(409);
      expect(replay.body).toMatchObject({ replay: true, report: "1. Already answered. Skipped.\n2. Already answered. Skipped." });
    } finally { await close(box); }
  }, 90000);

  it("does not turn a paused preview into a standing proposal", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: [{ messageId: "old", subject: "Preview only" }] }) });
    try {
      const id = await install(box);
      await api(box, "POST", path(id) + "/run");
      const trial = await finished(box, id, true);
      expect(trial.output).toContain("Preview only");
      box.answer = () => ({ messages: [{ messageId: "new", subject: "New arrival" }] });
      const next = await tomorrow(box, id);
      expect(next.output).toContain("New arrival");
      expect(next.output).not.toContain("Preview only");
      const { BriefTracker } = await import("./brief-tracker.ts");
      const tracker = new BriefTracker(box.fixture.info.dataDir, (await chief(box)).id);
      try { expect(String(tracker.build(trial.paperId)?.data)).not.toContain("Preview only"); }
      finally { tracker.close(); }
    } finally { await close(box); }
  }, 90000);

  it.each(["plain", "paper"])("delivers one calm line after a successful empty %s check", async shape => {
    const box = await boot(undefined, clock, { services: shape === "plain" ? services : {}, answer: tool =>
      tool.startsWith("GMAIL") ? { messages: [] } : tool.startsWith("SLACK") ? { messages: { matches: [] } } : { items: [] } });
    try {
      const id = await install(box, shape === "paper" ? "weaving" : undefined);
      const next = await tomorrow(box, id);
      expect(next.outcome).toBe("nothing-new");
      const line = shape === "plain" ? "Nothing new in Gmail, Google Calendar, Slack"
        : "Nothing new in GOV.UK (Open Government Licence v3.0). weaving · DataCite research · DOWN";
      expect(next.output).toBe(line);
      expect(next.paperId).toBeUndefined();
      const cards = async () => (await chief(box)).messages.filter((m: any) => m.routineRun?.runId === next.id);
      await expect.poll(cards).toMatchObject([{ text: line, routineRun: { outcome: "nothing-new", summary: line } }]);
    } finally { await close(box); }
  }, 90000);

  it.each(["Just read my notes", "Just read Gmail", "Just read my calendar"])("limits a changed day watch to its card selection, %s", async prompt => {
    const calls: string[] = [];
    const box = await boot(undefined, clock, { services, answer(tool) {
      calls.push(tool);
      return tool.startsWith("GMAIL") ? { messages: [] } : tool.startsWith("SLACK") ? { messages: { matches: [] } } : { items: [] };
    } });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      const sources = prompt.endsWith("notes") ? [] : prompt.endsWith("Gmail") ? work : [{ app: "googlecalendar", accountId: "acct-a1" }];
      expect((await api(box, "PATCH", path(watch!.id), { prompt, sources })).status).toBe(200);
      await tomorrow(box, watch!.id);
      expect(calls).toEqual(prompt.endsWith("notes") ? [] : [prompt.endsWith("Gmail") ? "GMAIL_FETCH_EMAILS" : "GOOGLECALENDAR_EVENTS_LIST"]);
    } finally { await close(box); }
  }, 90000);

  it("uses only the account picked for the next brief", async () => {
    const calls: string[] = [];
    const box = await boot(undefined, clock, { services, answer(tool, _args, account) {
      calls.push(tool + "/" + account);
      return { messages: [{ messageId: "work", subject: "Workshop" }] };
    } });
    try {
      const id = await install(box);
      expect((await api(box, "PATCH", path(id), { sources: work })).status).toBe(200);
      const owner = await chief(box);
      const { buildMorningBrief } = await import("./morning-brief.ts");
      await buildMorningBrief({ dir: box.fixture.info.dataDir, botId: owner.id, botName: owner.name,
        text: "", topics: [], web: false, signal: new AbortController().signal,
        interview: { sources: { mail: ["alpha"] } }, records: [{ id: "first", title: "Registration", source: "Notes" }] });
      const next = await tomorrow(box, id);
      expect(calls).toEqual(["GMAIL_FETCH_EMAILS/acct-a1"]);
      expect(next.output).toContain("Workshop");
    } finally { await close(box); }
  }, 90000);

  async function selected(box: Box) {
    await finishFirstRun(box);
    const added = await api(box, "POST", "/api/routines", { readyMade: "morning-brief", sources: work });
    return added.body.routine.id as string;
  }
  async function preview(box: Box, id: string, notes?: string) {
    const { briefRoot } = await import("./morning-brief.ts");
    const { createRequire } = await import("node:module");
    const { JSDOM } = createRequire(import.meta.url)("jsdom");
    const owner = await chief(box);
    const start = await api(box, "POST", path(id) + "/run", { notes });
    const read = async () => (await api(box, "GET", "/api/routines")).body.runs.find((r: any) => r.id === start.body.run.id);
    await expect.poll(async () => (await read()).status, { timeout: 60000 }).toMatch(/^(failed|completed)$/);
    const html = readFileSync(join(briefRoot(box.fixture.info.dataDir, owner.id), (await read()).paperId + ".html"), "utf8");
    const page = new JSDOM(html, { runScripts: "dangerously", url: "https://paper.invalid/" }).window;
    onTestFinished(() => page.close());
    return (choice: string, index = 0) => {
      const doc = page.document;
      const field = doc.querySelectorAll("fieldset")[index];
      if (choice === "note") {
        field.querySelector("textarea").value = "Carry card " + index;
        field.querySelector("textarea").dispatchEvent(new page.Event("input", { bubbles: true }));
      } else field.querySelector('[value="' + choice + '"]').click();
      doc.querySelector("#copy").click();
      const text = doc.querySelector("#out").value;
      return api(box, "POST", "/api/bots/" + owner.id + "/messages", { text, threadId: owner.threadId });
    };
  }
  it("card scope ignores a negated comma list in a changed automatic watch", async () => {
    const calls: string[] = [];
    const box = await boot(undefined, clock, { services, answer(tool) {
      calls.push(tool);
      return tool.startsWith("SLACK") ? { messages: { matches: [{ ts: "1", text: "Private chat" }] } } : { items: [] };
    } });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      const prompt = "Just read my notes. Do not read Gmail, Calendar or Slack.";
      expect((await api(box, "PATCH", path(watch!.id), { prompt })).status).toBe(200);
      await tomorrow(box, watch!.id);
      expect(calls).toEqual([]);
    } finally { await close(box); }
  }, 90000);

  it("card scope never substitutes personal Gmail for disconnected work in Handle it", async () => {
    const accounts: string[] = [];
    const box = await boot(undefined, clock, { services: gmail, answer(_tool, _args, account) {
      accounts.push(account);
      return { messages: [{ threadId: "order", messageId: "one", subject: "Work order" }] };
    } });
    try {
      const id = await selected(box);
      const paste = await preview(box, id);
      box.services = { gmail: { ...gmail.gmail, accounts: [{ id: "personal", alias: "alpha", status: "ACTIVE" }] } };
      const result = await paste("with_bot");
      const next = await tomorrow(box, id);
      expect(accounts).toEqual(["acct-a1"]);
      expect(result.body.report).toMatch(/Gmail.*not connected/i);
      expect(result.body.report).not.toContain("How many pots?");
      expect(next.error).toMatch(/Gmail.*not connected/i);
    } finally { await close(box); }
  }, 90000);

  it.each(["automatic", "edited", "partial"])("card scope finishes empty Gmail in code, %s", async mode => {
    const calls: string[] = [];
    const box = await boot(undefined, clock, { services: mode === "partial" ? { ...gmail, googlecalendar: gmail.gmail } : gmail, answer(tool) {
      calls.push(tool);
      return tool.startsWith("GMAIL") ? { messages: [] } : {};
    } });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      await choose(box, watch!.id, mode === "partial" ? [...work, { app: "googlecalendar", accountId: "acct-a1" }] : work, mode === "edited" ? "Just read Gmail" : undefined);
      const next = await tomorrow(box, watch!.id);
      expect({ output: next.output, outcome: next.outcome, model: existsSync(box.fixture.fixtureDumpPath) }).toEqual({
        output: "Nothing new in Gmail" + (mode === "partial" ? ". Google Calendar could not be read. Check the connection and bot access." : ""),
        outcome: "nothing-new", model: false,
      });
      expect(calls).toEqual(mode === "partial" ? ["GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_EVENTS_LIST"] : ["GMAIL_FETCH_EMAILS"]);
      const cards = async () => (await chief(box)).messages.filter((m: any) => m.routineRun?.runId === next.id);
      await expect.poll(cards).toMatchObject([{ text: next.output, routineRun: { outcome: "nothing-new", summary: next.output } }]);
    } finally { await close(box); }
  }, 90000);

  it("card scope shows a new message in a handled thread the next day", async () => {
    let messageId = "one";
    const box = await boot(undefined, clock, { services: gmail, answer(tool) {
      const row = { threadId: "order", messageId, subject: "Work order" };
      return tool === "GMAIL_FETCH_EMAILS" ? { messages: [row] } : row;
    } });
    try {
      const id = await selected(box);
      const paste = await preview(box, id);
      expect((await paste("with_bot")).body.report).toContain("How many pots?");
      messageId = "two";
      const next = await tomorrow(box, id);
      expect(next.output).toContain("1. Work order");
      expect((await dayWatches(box))[0]?.sources).toEqual(work);
    } finally { await close(box); }
  }, 90000);

  it("card scope accepts a preview answer without rewriting the existing open draft", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: [
      { threadId: "order", messageId: "one", subject: "Work order" },
    ] }) });
    try {
      const id = await selected(box);
      await api(box, "PATCH", path(id), { enabled: true });
      await api(box, "POST", path(id) + "/run");
      await finished(box, id, true);
      const { BriefTracker } = await import("./brief-tracker.ts");
      const owner = await chief(box);
      const tracker = new BriefTracker(box.fixture.info.dataDir, owner.id);
      try {
        const before = tracker.open();
        expect(JSON.parse(before[0]!.card).draft).toBe("How many pots?");
        await api(box, "PATCH", path(id), { enabled: false });
        box.answer = tool => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : { threadId: "order", messageId: "one", subject: "Work order" };
        const paste = await preview(box, id, "Trial note");
        expect.soft(tracker.open()).toEqual(before);
        const answer = await paste("done");
        expect(answer.status).toBe(200);
        expect(tracker.open()).toEqual(before);
      } finally { tracker.close(); }
      expect((await tomorrow(box, id)).output).toContain("Work order");
    } finally { await close(box); }
  }, 90000);

  it("card scope copies one preview decision without carrying the untouched private note", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: [
      { threadId: "order", messageId: "one", subject: "Work order" },
    ] }) });
    try {
      const id = await selected(box);
      const paste = await preview(box, id, "Private trial appointment");
      const answer = await paste("done", 1);
      expect(answer.status).toBe(200);
      const next = await tomorrow(box, id);
      expect.soft(next.output).not.toContain("Private trial appointment");
      expect(next.output).toBe("Nothing new in Gmail");
      expect(answer.body.report).toBe("2. Done");
    } finally { await close(box); }
  }, 90000);

  it("daily repair keeps a 1.0.27 watch on its original runner until the owner selects sources", async () => {
    const calls: string[] = [];
    const box = await boot(undefined, clock, { services: gmail, answer(tool) {
      calls.push(tool);
      return { messages: [] };
    } });
    try {
      await finishFirstRun(box);
      // The 1.0.27 setup marker points to an ordinary scheduled routine.
      const watch = (await api(box, "POST", "/api/routines", { name: NAME, botId: (await chief(box)).id,
        enabled: true, prompt: "Check my day", schedule: { type: "daily", time: "07:00", weekdays: [0,1,2,3,4,5,6] } })).body.routine;
      const dir = box.fixture.info.dataDir;
      await box.fixture.stop();
      const file = join(dir, "setup.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), briefRoutineId: watch.id }));
      writeFileSync(join(dir, "tomorrow"), "yes");
      await box.fixture.restart(process.cwd());
      const next = await finished(box, watch!.id, false);
      expect(next).toMatchObject({ status: "completed", output: "Please provide notes." });
      expect(next.readyMade).toBeUndefined();
      expect(calls).toEqual([]);
      expect(await dayWatches(box)).toMatchObject([{ id: watch!.id, prompt: watch!.prompt, schedule: watch!.schedule, enabled: true }]);
      expect((await api(box, "PATCH", path(watch!.id), { sources: work })).status).toBe(200);
      await api(box, "POST", path(watch!.id) + "/run");
      expect(await finished(box, watch!.id, true)).toMatchObject({ outcome: "nothing-new", output: "Nothing new in Gmail" });
      expect(calls).toEqual(["GMAIL_FETCH_EMAILS"]);
    } finally { await close(box); }
  }, 90000);

  it.each(["edited", "end-of-day"])("daily repair ends unreadable %s checks before the model", async kind => {
    const box = await boot(undefined, clock);
    try {
      await finishFirstRun(box);
      const added = await api(box, "POST", "/api/routines", { readyMade: kind === "edited" ? "morning-brief" : kind,
        sources: work, answers: kind === "edited" ? {} : { time: "07:15", weekends: "Yes" } });
      const id = added.body.routine.id;
      if (kind === "edited") await api(box, "PATCH", path(id), { prompt: "Check for replies" });
      const next = await tomorrow(box, id);
      expect({ outcome: next.outcome, error: next.error, model: existsSync(box.fixture.fixtureDumpPath) })
        .toEqual({ outcome: "could-not", error: expect.stringMatching(/Gmail.*not connected/i), model: false });
    } finally { await close(box); }
  }, 90000);

  const letters = [
    { threadId: "order", messageId: "first", subject: "Glaze" },
    { threadId: "another", messageId: "second", subject: "Clay" },
  ];
  it.each(["preview", "daily"])("daily repair accepts split %s answers after restart and skips just the repeated card", async mode => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: letters }) });
    try {
      const id = await selected(box);
      if (mode === "daily") await api(box, "PATCH", path(id), { enabled: true });
      const paste = await preview(box, id);
      const first = await paste("done");
      expect(first.status).toBe(200);
      expect.soft(first.body.report).toBe("1. Done");
      await box.fixture.restart();
      const mixed = await paste("dropped", 1);
      expect.soft(mixed.body.report).toBe("1. Already answered. Skipped.\n2. Dropped");
      const again = await paste("dropped", 1);
      expect.soft(again.status).toBe(409);
      expect.soft(again.body.report).toBe("1. Already answered. Skipped.\n2. Already answered. Skipped.");
      const next = await tomorrow(box, id);
      expect(next.output).toBe("Nothing new in Gmail");
    } finally { await close(box); }
  }, 90000);

  it("daily repair leaves the daily paper actionable after an unanswered preview", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: [letters[0]] }) });
    try {
      const id = await selected(box);
      await api(box, "PATCH", path(id), { enabled: true });
      const daily = await preview(box, id);
      await api(box, "PATCH", path(id), { enabled: false });
      await preview(box, id, "Preview only");
      expect((await daily("done")).body.report).toBe("1. Done");
      expect((await tomorrow(box, id)).output).toBe("Nothing new in Gmail");
    } finally { await close(box); }
  }, 90000);

  it("daily repair keeps two new messages in one handled thread on separate cards", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: (tool) =>
      tool === "GMAIL_FETCH_EMAILS" ? { messages: [letters[0]] } : letters[0] });
    try {
      const id = await selected(box);
      const paste = await preview(box, id);
      expect((await paste("with_bot")).body.report).toContain("How many pots?");
      box.answer = () => ({ messages: ["second", "third"].map(messageId => ({ ...letters[0], messageId })) });
      const next = await tomorrow(box, id);
      expect(next.output).toContain("1. Glaze\n2. Glaze");
    } finally { await close(box); }
  }, 90000);

  it("daily repair rechecks the exact older message without a new inbox search", async () => {
    const reads: unknown[] = [];
    const message = { ...letters[0], messageTimestamp: "2020-04-01T10:00:00Z" };
    const box = await boot(undefined, clock, { services: gmail, answer(tool, args, account) {
      reads.push([tool, args, account]);
      return tool === "GMAIL_FETCH_EMAILS" ? { messages: reads.length === 1 ? [message] : [] } : message;
    } });
    try {
      const id = await selected(box);
      const paste = await preview(box, id);
      const reply = await paste("with_bot");
      expect.soft(reads.slice(1)).toEqual([["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: "first" }, "acct-a1"]]);
      expect(reply.body.report).toContain("How many pots?");
      expect((await tomorrow(box, id)).output).toBe("Nothing new in Gmail");
    } finally { await close(box); }
  }, 90000);

  it.each(["Nothing new.", "Prepare for the workshop."])("daily repair writes End of day coverage despite the model saying %s", async reply => {
    const box = await boot(undefined, clock.replace("Please provide notes.", reply), {
      services: { googlecalendar: gmail.gmail }, answer: () => ({ items: [{ id: "workshop", summary: "Workshop", start: { date: "2026-12-29" } }] }),
    });
    try {
      await finishFirstRun(box);
      const added = await api(box, "POST", "/api/routines", { readyMade: "end-of-day", answers: { time: "07:15", weekends: "Yes" },
        sources: [...work, { app: "googlecalendar", accountId: "acct-a1" }] });
      const next = await tomorrow(box, added.body.routine.id);
      expect(next.output).toContain("Gmail was not read. Account not connected.");
      expect(next.output).toContain("Google Calendar");
      if (reply === "Nothing new.") {
        expect(next.output).not.toContain("Nothing new today");
        expect(next.output).toContain("Workshop");
      } else expect(next.output).toContain(reply);
      const card = async () => (await chief(box)).messages.find((m: any) => m.routineRun?.runId === next.id);
      await expect.poll(async () => (await card())?.routineRun?.summary).toContain("Gmail was not read");
    } finally { await close(box); }
  }, 90000);

  const script = (turns: string[]) => clock + `
    process.env.FAKE_CLAUDE_SCRIPT_STATE = process.env.MURAGE_DATA_DIR + "/turns";
    process.env.FAKE_CLAUDE_SCRIPT = ${JSON.stringify(JSON.stringify(turns.map(t => t ? [["text", t]] : [])))};
  `;
  const utc = `process.env.TZ = "UTC";\n`;
  it.each(["Nothing new.", ""])("server facts deliver the entire inbox despite %j and skip repeats tomorrow", async reply => {
    const messages = Array.from({ length: 22 }, (_, i) => ({ messageId: "id-" + i, subject: "Parcel " + i + " " + "x".repeat(110),
      sender: "Studio " + i, messageTimestamp: "2026-12-28T10:00:00Z" }));
    const box = await boot(undefined, utc + script([reply, reply]), { services: gmail, answer: () => ({ messages }) });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      await choose(box, watch!.id);
      await api(box, "POST", path(watch!.id) + "/run");
      const first = await finished(box, watch!.id, true);
      const thread = await api(box, "GET", "/api/threads/" + first.threadId + "/messages?limit=200");
      const text = thread.body.messages.filter((m: any) => m.role === "bot").map((m: any) => m.text).join("\n");
      const next = await tomorrow(box, watch!.id);
      expect({ outcome: first.outcome, text, next: next.output, turns: readFileSync(join(box.fixture.info.dataDir, "turns"), "utf8") })
        .toEqual({ outcome: "done", text: expect.stringMatching(/Also new[\s\S]*Studio 21.*Parcel 21.*10:00/), next: "Nothing new in Gmail", turns: "1" });
      for (const m of messages) expect(text).toContain(m.subject);
    } finally { await close(box); }
  }, 90000);

  it.each(["Nothing new.", ""])("server facts require requested plan and draft text despite %j", async reply => {
    const offer = 'Review.\n```desk\n[{"id":"tea","title":"Order tea"}]\n```';
    const box = await boot(undefined, script([reply, offer, reply]), { services: gmail, answer: () => ({ messages: letters }) });
    try {
      await finishFirstRun(box);
      const brain = (await api(box, "POST", "/api/routines", { readyMade: "brain-dump" })).body.routine.id;
      await api(box, "POST", path(brain) + "/run", { notes: "Plan the team picnic" });
      const plan = await finished(box, brain, true);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      await choose(box, watch!.id);
      await api(box, "POST", path(watch!.id) + "/run");
      await finished(box, watch!.id, true);
      let tea = "";
      const desk = async (action: string) => (await api(box, "POST", path(watch!.id) + "/desk",
        { action, choices: [{ id: tea, choice: "draft" }] })).body.items[0];
      tea = (await desk("read")).id;
      await desk("save");
      const draft = await desk("go");
      await expect.poll(async () => (await desk("read")).state, { timeout: 30000 }).toMatch(/done|failed/);
      const receipt = (await api(box, "GET", "/api/routines")).body.runs.find((r: any) => r.id === draft.runId);
      const failed = expect.objectContaining({ outcome: "could-not", status: "failed", error: expect.stringMatching(/nothing came back.*run again/i) });
      expect([plan, receipt, (await desk("read")).state]).toEqual([failed, failed, "failed"]);
    } finally { await close(box); }
  }, 90000);

  it("server facts count whole words in sender, title and body without matching Gmail or carried cards", async () => {
    const messages = [
      { messageId: "a", subject: "Rail tickets", sender: "Mail room" },
      { messageId: "b", subject: "About Ai!" }, { messageId: "c", subject: "Plan", sender: "AI lab" },
      { messageId: "d", subject: "Budget", messageText: "Review (ai)." }, { messageId: "e", subject: "Chair" },
      { messageId: "f", subject: "Tailor", sender: "Studio", messageTimestamp: "2026-12-28T10:00:00Z" },
    ];
    const box = await boot(undefined, utc + clock, { services: gmail, answer: () => ({ messages }) });
    try {
      await finishFirstRun(box);
      const id = (await api(box, "POST", "/api/routines", { readyMade: "morning-brief", sources: work, answers: { omit: "AI" } })).body.routine.id;
      await api(box, "PATCH", path(id), { enabled: true });
      await api(box, "POST", path(id) + "/run");
      const first = await finished(box, id, true);
      const { briefRoot } = await import("./morning-brief.ts");
      const next = await tomorrow(box, id);
      const html = first.paperId && readFileSync(join(briefRoot(box.fixture.info.dataDir, (await chief(box)).id), first.paperId + ".html"), "utf8");
      expect({ html, next: next.output }).toMatchObject({ html: expect.stringMatching(/3 left out by your words[\s\S]*Rail tickets[\s\S]*Chair[\s\S]*Also new[\s\S]*Studio.*Tailor.*10:00/), next: expect.stringContaining("Rail tickets") });
      expect(html).not.toMatch(/About Ai|Budget|>Plan</);
      expect(next.output).not.toContain("Tailor");
    } finally { await close(box); }
  }, 90000);

  it("server facts keep account names, drafts and delivered positions separate", async () => {
    const both = { gmail: { ...gmail.gmail, accounts: [...gmail.gmail.accounts, { id: "other", alias: "studio", status: "ACTIVE" }] } };
    const queries: string[] = [];
    const box = await boot(undefined, clock, { services: both, answer(tool, args, account) {
      const row = { messageId: "same", subject: account === "other" ? "Pottery" : "Glaze" };
      if (tool !== "GMAIL_FETCH_EMAILS") return row;
      queries.push(account + " " + args.query);
      return { messages: [row] };
    } });
    try {
      await finishFirstRun(box);
      const id = (await api(box, "POST", "/api/routines", { readyMade: "morning-brief", sources: [...work, { app: "gmail", accountId: "other" }] })).body.routine.id;
      await api(box, "PATCH", path(id), { enabled: true });
      box.services = gmail;
      await api(box, "POST", path(id) + "/run");
      const first = await finished(box, id, true);
      const { briefRoot } = await import("./morning-brief.ts");
      const html = readFileSync(join(briefRoot(box.fixture.info.dataDir, (await chief(box)).id), first.paperId + ".html"), "utf8");
      box.services = both;
      const next = await tomorrow(box, id);
      expect({ coverage: first.output, html, next: next.output }).toMatchObject({
        coverage: expect.stringMatching(/studio.*not connected[\s\S]*Read Gmail.*alpha/), html: expect.stringContaining("How many pots?"), next: expect.stringContaining("Pottery"),
      });
      expect(queries).toHaveLength(3);
      expect(queries[1]).toContain("after:" + Math.floor(first.startedAt / 1000));
      expect(queries[2]).not.toContain("after:" + Math.floor(first.startedAt / 1000));
    } finally { await close(box); }
  }, 90000);

  it("server facts copy just one carry note at a time", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: letters }) });
    try {
      const id = await selected(box);
      await api(box, "PATCH", path(id), { enabled: true });
      const paste = await preview(box, id);
      const first = await paste("note");
      await box.fixture.restart();
      const second = await paste("note", 1);
      expect([first.body.report, second.status, second.body.report]).toEqual(["1. Carried over", 200, "1. Already answered. Skipped.\n2. Carried over"]);
      const next = await tomorrow(box, id);
      expect(next.output).toContain("Glaze");
      expect(next.output).toContain("Clay");
    } finally { await close(box); }
  }, 90000);

  it("server facts use the current selection on a queued legacy watch", async () => {
    const calls: string[] = [];
    const box = await boot(undefined, clock + `
      process.env.FAKE_CLAUDE_SCRIPT = JSON.stringify([[["gate",process.env.MURAGE_DATA_DIR+"/release"],["text","Old run"]]]);
    `, { services, answer(tool) { calls.push(tool); return { messages: [] }; } });
    try {
      await finishFirstRun(box);
      const watch = (await api(box, "POST", "/api/routines", { name: NAME, botId: (await chief(box)).id, enabled: true,
        prompt: "Check my day", schedule: { type: "daily", time: "07:00", weekdays: [0,1,2,3,4,5,6] } })).body.routine;
      const dir = box.fixture.info.dataDir;
      await box.fixture.stop();
      const file = join(dir, "setup.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), briefRoutineId: watch.id }));
      writeFileSync(join(dir, "tomorrow"), "yes");
      await box.fixture.restart(process.cwd());
      await expect.poll(() => existsSync(box.fixture.fixtureDumpPath), { timeout: 30000 }).toBe(true);
      const queued = await api(box, "POST", path(watch.id) + "/run");
      expect(queued.body.run.status).toBe("queued");
      expect((await api(box, "PATCH", path(watch.id), { sources: work })).status).toBe(200);
      writeFileSync(join(dir, "release"), "yes");
      const next = await finished(box, watch.id, true);
      expect([next.outcome, next.output, calls]).toEqual(["nothing-new", "Nothing new in Gmail", ["GMAIL_FETCH_EMAILS"]]);
    } finally { await close(box); }
  }, 90000);

  it("server facts preserve the last delivered position through failure and a preview", async () => {
    const queries: string[] = [];
    let subject = "First";
    const box = await boot(undefined, script(["Summary", "Summary", "Summary"]), { services: gmail, answer(_tool, args) {
      queries.push(args.query);
      return subject ? { messages: [{ messageId: subject, subject }] } : {};
    } });
    try {
      await finishFirstRun(box);
      await readConnected(box);
      await turnOnWatch(box);
      const [watch] = await dayWatches(box);
      await choose(box, watch!.id);
      const run = async (notes?: string) => {
        const started = await api(box, "POST", path(watch!.id) + "/run", { notes });
        const read = async () => (await api(box, "GET", "/api/routines")).body.runs.find((r: any) => r.id === started.body.run.id);
        await expect.poll(async () => (await read()).status, { timeout: 60000 }).toMatch(/^(failed|completed)$/);
        return read();
      };
      const first = await run();
      subject = "";
      const bad = await run();
      subject = "Second";
      const trial = await run("Trial");
      const next = await tomorrow(box, watch!.id);
      expect([bad.outcome, trial.output, next.output, queries.slice(1)]).toEqual(["could-not", expect.stringContaining(subject),
        expect.stringContaining(subject), Array(3).fill("in:inbox after:" + Math.floor(first.startedAt / 1000))]);
    } finally { await close(box); }
  }, 90000);

  it("server facts show only the requested plan text and keep the preview private", async () => {
    const box = await boot(undefined, script([JSON.stringify({ plan: "Book the room." })]));
    try {
      await finishFirstRun(box);
      const id = (await api(box, "POST", "/api/routines", { readyMade: "brain-dump" })).body.routine.id;
      await api(box, "POST", path(id) + "/run", { notes: "Plan the team picnic" });
      const plan = await finished(box, id, true);
      expect(plan).toMatchObject({ outcome: "done", output: "Book the room." });
      expect(JSON.stringify(plan)).not.toContain("team picnic");
    } finally { await close(box); }
  }, 90000);

  it("server facts do not spend a second edit on delivered headlines and carried decisions", async () => {
    const source = clock.replace("results: []", 'results: [{title:"New classes", link:"/government/news/classes", public_timestamp:new Date(Date.now()-60000).toISOString()}]') +
      'process.env.FAKE_CLAUDE_ONE_SHOT_SEEN = process.env.MURAGE_DATA_DIR + "/edits";';
    const box = await boot(undefined, source, { services: gmail, answer: () => ({ messages: letters }) });
    try {
      const id = await install(box, "weaving");
      await api(box, "PATCH", path(id), { enabled: true });
      await api(box, "POST", path(id) + "/run");
      const first = await finished(box, id, true);
      expect(first.output).toContain("New classes");
      const next = await tomorrow(box, id);
      const edits = readFileSync(join(box.fixture.info.dataDir, "edits"), "utf8").trim().split("\n");
      expect({ edits: edits.length, outcome: next.outcome, output: next.output })
        .toEqual({ edits: 1, outcome: "nothing-new", output: expect.stringContaining("Glaze") });
      expect(next.output).not.toContain("New classes");
      expect(next.paperId).toBeTruthy();
    } finally { await close(box); }
  }, 90000);

  it("server facts show every unselected paper record with a silent editor", async () => {
    const source = clock + 'process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = "Nothing new.";';
    const box = await boot(undefined, source, { services: gmail, answer: () => ({ messages: letters }) });
    try {
      const id = await selected(box);
      await api(box, "PATCH", path(id), { enabled: true });
      await api(box, "POST", path(id) + "/run");
      const first = await finished(box, id, true);
      const { briefRoot } = await import("./morning-brief.ts");
      const page = readFileSync(join(briefRoot(box.fixture.info.dataDir, (await chief(box)).id), first.paperId + ".html"), "utf8");
      const next = await tomorrow(box, id);
      expect([first.outcome, page, next.outcome, next.output])
        .toEqual(["done", expect.stringMatching(/Also new[\s\S]*Glaze[\s\S]*Clay/), "nothing-new", "Nothing new in Gmail"]);
    } finally { await close(box); }
  }, 90000);

  it("daily repair makes the morning trial limit visible before accepting text", async () => {
    const box = await boot(undefined, clock, { services: gmail, answer: () => ({ messages: letters }) });
    try {
      const id = await selected(box);
      const start = await api(box, "POST", path(id) + "/run", { notes: "a".repeat(1001) });
      expect(start).toMatchObject({ status: 400, body: { error: "Use up to 1,000 characters of text." } });
      expect(existsSync(box.fixture.fixtureDumpPath)).toBe(false);
      expect((await tomorrow(box, id)).output).toContain("Glaze");
    } finally { await close(box); }
  }, 90000);
});
