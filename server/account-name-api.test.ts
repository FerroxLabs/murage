// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "./store.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { mountStoppedLine } from "./drivers/stop-copy.ts";

const typed = "Fixture notebook", old = "Earlier notebook";
const phone = "c".repeat(64);
const routineLocales = ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"];
const routineNextStep = "Open the run to see what happened, or run it again from Routines.";
const mountStops = [
  { kind: "app", code: "MCP_TRANSPORT_CLOSED", label: "Claude" },
  { kind: "memory", code: "memory-fence:retained-budget", label: "Claude" },
  { kind: "sealed", code: "mount-relay-sealed", label: "This engine" },
] as const;
let fixture: VerificationServer, desktop: Record<string, string>;
let rows: { room: string; thread: string; notice: string; runtime: string; headlineId: string; offerId: string;
  routineErrors: Record<string, string>; incidentThread: string; incidentRows: { chipId: string; promptId: string; chip: string; prompt: string }[] };
beforeAll(async () => {
  // Exercise the real notice used by the channel adapters and seed a pre-rename activity in both kinds of thread.
  const seed = `
    {
      const bot = store.createBot({ name: "Notes" }, { seedMessages: false });
      const room = store.createGroup("Board", [bot.id]);
      const engine = { instanceId: "verification", driverKind: "claudeAgent", model: "sonnet", capabilityHash: "h", displayName: ${JSON.stringify(old)} };
      const line = plainLimitLine(${JSON.stringify(old)}, 0, null);
      for (const thread of [room.threadId, bot.threadId]) store.appendMessage(thread, murageLine({
        role: "bot", kind: "activity", text: line, tool: { name: line, ok: false }, engine,
      }));
      const { mountStoppedLine, mountStoppedDetails } = await import("./drivers/stop-copy.ts");
      for (const stop of ${JSON.stringify(mountStops)}) {
        const reason = mountStoppedLine(${JSON.stringify(old)}, stop);
        for (const thread of [room.threadId, bot.threadId]) store.appendMessage(thread, murageLine({
          role: "bot", kind: "activity",
          ...(stop.kind !== "sealed" && { engine }),
          tool: { name: "error: " + reason, ok: false, errorDetails: reason + "\\n" + mountStoppedDetails(${JSON.stringify(old)}, stop) },
        }));
      }
      for (const locale of ["de", "pt-br"]) {
        setChannelReplyLanguage(() => locale);
        for (const localized of [routineLimitLine(${JSON.stringify(old)}, 1700000000000), routineLimitFailedLine(${JSON.stringify(old)})]) {
          store.appendMessage(room.threadId, murageLine({ role: "bot", kind: "activity", text: localized, tool: { name: localized, ok: false }, engine }));
        }
      }
      const { engineClosedLine } = await import("./drivers/stop-copy.ts");
      const routineErrors = {};
      const incidentThread = store.createTask(bot.id, TEAM_INCIDENTS_THREAD_TITLE, false).threadId;
      const incidentRows = [];
      function storeLegacyIncident(detail, expectedDetail, automated) {
        const incident = { bot: { id: bot.id, name: bot.name }, threadId: null, title: "Morning run",
          room: "Notes room", lastRequest: "Collect the notes.", lastReply: "The notes are still saved.", detail };
        const expected = { ...incident, detail: expectedDetail };
        const count = { count: 2, muted: false };
        const chip = store.appendMessage(incidentThread, murageLine({
          role: "bot", kind: "activity", tool: { name: teamIncidentChip(incident), ok: false },
        }));
        const prompt = store.appendMessage(incidentThread, {
          role: "user", kind: "text", text: teamIncidentText(incident, count), ...(automated && { automated: true }),
        });
        incidentRows.push({ chipId: chip.id, promptId: prompt.id, chip: teamIncidentChip(expected), prompt: teamIncidentText(expected, count) });
      }
      function storeLegacyRoutine(runId, error, expected) {
        const run = { id: runId, routineId: "fixture-routine", routineName: "Daily notes", status: "failed",
          threadId: bot.threadId, error, output: "The notes are still saved." };
        const card = { ...routineRunCard(run), nextStep: routineNextStep(run) };
        for (const thread of [room.threadId, bot.threadId]) store.appendMessage(thread, {
          role: "bot", kind: "routine.run", text: routineRunFallbackText(card), routineRun: card,
        });
        routineErrors[runId] = expected;
      }
      for (const locale of ${JSON.stringify(routineLocales)}) {
        setChannelReplyLanguage(() => locale);
        const label = locale === "en" ? ${JSON.stringify(old + "\nSecond line")} : ${JSON.stringify(old)};
        storeLegacyRoutine("fixture-limit-" + locale, routineLimitFailedLine(label), routineLimitFailedLine("This engine"));
        storeLegacyIncident("Daily notes: " + routineLimitFailedLine(label), "Daily notes: " + routineLimitFailedLine("This engine"), locale === "en");
      }
      setChannelReplyLanguage(() => "pt-br");
      const longLabel = "Earlier notebook: " + "archive ".repeat(7).trim();
      const longDetail = "Daily " + "notes ".repeat(12) + ": " + routineLimitFailedLine(longLabel);
      storeLegacyIncident(longDetail, longDetail.slice(0, 239).trimEnd().replace(longLabel, "This engine") + "…", false);
      storeLegacyIncident("Daily notes: The assigned bot was deleted", "Daily notes: The assigned bot was deleted", false);
      store.appendMessage(incidentThread, {
        role: "user", kind: "text", origin: "desktop",
        text: incidentRows[0].prompt.replace("This engine", ${JSON.stringify(old)}),
      });
      storeLegacyRoutine("fixture-engine-closed", engineClosedLine(${JSON.stringify(old)}, 1, null, "Engine process exited."),
        engineClosedLine("This engine", 1, null, "Engine process exited."));
      for (const stop of ${JSON.stringify(mountStops)})
        storeLegacyRoutine("fixture-mount-" + stop.kind, mountStoppedLine(${JSON.stringify(old)}, stop), mountStoppedLine("This engine", stop));
      storeLegacyRoutine("fixture-unrelated-error", "The assigned bot was deleted", "The assigned bot was deleted");
      setChannelReplyLanguage(() => cfg.language);
      const card = limitOfferCard({ requestId: "fixture-offer", engine: "Codex", until: 0, sourceMessageId: "fixture-source",
        from: { instanceId: "other", model: "fixture" }, resetsAt: null, choices: [{ engine: ${JSON.stringify(old)},
          selection: { instanceId: "verification", model: "sonnet" }, billing: "own-subscription" }] });
      const { appendFixtureMessage } = await import("./testing/approval-card.ts");
      appendFixtureMessage(store, bot.threadId, { role: "bot", kind: "options", card });
      const headline = store.appendMessage(bot.threadId, murageLine({
        role: "bot", kind: "activity", engine, tool: { name: "Engine status\\n" + line, ok: false },
      }));
      const offer = appendFixtureMessage(store, bot.threadId, {
        role: "bot", kind: "options", engine, card: { ...card, requestId: "fixture-archive-offer", title: "Engine status\\n" + line },
      });
      const notice = channelLimitNotice({ status: "queued", limitWait: { engineKey: "engine:verification" } });
      putLimitLine(bot.threadId, undefined, plainLimitLine(engineLabelOf({ instanceId: "verification", model: "sonnet" }), 0, null));
      (await import("node:fs")).writeFileSync(process.env.MURAGE_DATA_DIR + "/fixture.json", JSON.stringify({
        room: room.threadId, thread: bot.threadId, notice, runtime: registry.get("verification").displayName,
        headlineId: headline.id, offerId: offer.id, routineErrors, incidentThread, incidentRows,
      }));
    }`;
  fixture = await launchVerificationServer({}, undefined, { env: { MURAGE_COMPANION_TOKEN: phone }, instrumentationSource: `
    const fs = await import("node:fs"), file = process.env.MURAGE_DATA_DIR + "/config.json";
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.verification.displayName = ${JSON.stringify(typed)};
    fs.writeFileSync(file, JSON.stringify(cfg));
    (await import("node:module")).registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      return url.endsWith("/server/index.ts") ? { ...loaded, source: String(loaded.source) + "\\n" + ${JSON.stringify(seed)} } : loaded;
    }});
  ` });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  rows = JSON.parse(readFileSync(join(fixture.info.dataDir, "fixture.json"), "utf8"));
}, 60_000);
afterAll(async () => { await fixture?.close(); });

async function get(path: string, headers: Record<string, string>) {
  const response = await fetch(fixture.info.url + "/api/" + path, { headers });
  expect(response.status).toBe(200);
  return response.text();
}
function neutral(text: string) {
  expect.soft(text).not.toContain(typed);
  expect.soft(text).not.toContain(old);
  expect(text).toContain("Claude");
}

it.each(["desktop", "paired phone", "transcript door"])("H169 live instance lookup on %s", async viewer => {
  const auth: Record<string, string> = viewer === "desktop" ? desktop : viewer === "paired phone" ? { "x-murage-companion": "1", "x-murage-companion-token": phone } : { "x-murage-door-token": phone };
  const { instances } = JSON.parse(await get("instances", auth));
  const engine = instances.find((item: { instanceId: string }) => item.instanceId === "verification");
  expect(engine.displayName).toBe(viewer === "transcript door" ? "Claude" : typed);
});
it("H169 Claude receives only the engine name for generated errors", () => expect(rows.runtime).toBe("Claude"));
it("H169 channel send uses the engine name", () => neutral(rows.notice));
it("H169 room history projects a legacy activity", async () => neutral(await get(`threads/${rows.room}/messages`, desktop)));
it("H169 shared transcript door projects a legacy activity", async () => neutral(await get(`threads/${rows.thread}/messages`, { "x-murage-door-token": phone })));
it.each(["markdown", "json"])("H169 %s export is neutral even for the owner", async format =>
  neutral(await get(`threads/${rows.thread}/export?format=${format}`, desktop)));

it.each(["owner JSON export", "room transcript", "door transcript"])("H169 repeated legacy mount-stop details in %s", async surface => {
  const thread = surface === "room transcript" ? rows.room : rows.thread;
  const path = surface === "owner JSON export" ? "export?format=json" : "messages";
  const headers = surface === "door transcript" ? { "x-murage-door-token": phone } : desktop;
  const { messages } = JSON.parse(await get(`threads/${thread}/${path}`, headers)) as { messages: Message[] };
  for (const stop of mountStops) {
    const reason = mountStoppedLine(stop.label, stop);
    const tool = messages.find(row => row.tool?.errorDetails?.endsWith("Cause code: " + stop.code))?.tool;
    expect.soft(tool?.errorDetails, stop.kind).toBe(`${reason}\n${reason}\nCause code: ${stop.code}`);
    expect.soft(tool?.name, stop.kind).toBe("error: " + reason);
  }
});

it.each(["activity headline", "limit-card title"])("H169 later line of a legacy %s in owner JSON export", async field => {
  const { messages } = JSON.parse(await get(`threads/${rows.thread}/export?format=json`, desktop)) as { messages: Message[] };
  const label = field === "activity headline"
    ? messages.find(row => row.id === rows.headlineId)?.tool?.name
    : messages.find(row => row.id === rows.offerId)?.card?.title;
  expect(label).toBe("Engine status\nClaude is at its limit.");
});

it("H169 Markdown exports the mount-stop headline without technical details", async () => {
  const markdown = await get(`threads/${rows.thread}/export?format=markdown`, desktop);
  for (const stop of mountStops) {
    expect(markdown).toContain("> error: " + mountStoppedLine(stop.label, stop));
    expect(markdown).not.toContain("Cause code: " + stop.code);
  }
});

it.each(["transcript", "markdown", "json"])("H169 translated limit history is neutral in %s", async surface => {
  const path = `threads/${rows.room}/${surface === "transcript" ? "messages" : `export?format=${surface}`}`;
  const displayed = await get(path, desktop);
  for (const copy of ["hat sein Limit erreicht", "ist weiterhin am Limit", "atingiu o limite", "continua no limite"]) {
    expect(displayed).not.toContain(old + " " + copy);
    expect(displayed).toContain("Claude " + copy);
  }
});

it.each(["owner JSON export", "room JSON export", "room transcript", "door transcript"])("H169 legacy failed routine cards in %s", async surface => {
  const thread = surface.startsWith("room") ? rows.room : rows.thread;
  const path = surface.endsWith("export") ? "export?format=json" : "messages";
  const headers = surface === "door transcript" ? { "x-murage-door-token": phone } : desktop;
  const { messages } = JSON.parse(await get(`threads/${thread}/${path}`, headers)) as { messages: Message[] };
  for (const [runId, error] of Object.entries(rows.routineErrors)) {
    const row = messages.find(message => message.routineRun?.runId === runId);
    expect.soft(row?.routineRun?.error, runId).toBe(error);
    expect.soft(row?.routineRun, runId).toMatchObject({
      runId, routineId: "fixture-routine", routineName: "Daily notes", status: "failed",
      summary: "The notes are still saved.", nextStep: routineNextStep,
    });
  }
});

it.each(["JSON export", "Markdown export", "door transcript"])("H169 legacy Team incident chip in %s", async surface => {
  const markdown = surface === "Markdown export";
  const door = surface === "door transcript";
  const path = door ? "messages" : `export?format=${markdown ? "markdown" : "json"}`;
  const output = await get(`threads/${rows.incidentThread}/${path}`, door ? { "x-murage-door-token": phone } : desktop);
  const messages = markdown ? [] : (JSON.parse(output).messages as Message[]);
  for (const incident of rows.incidentRows) {
    if (markdown) expect.soft(output).toContain("> " + incident.chip);
    else expect.soft(messages.find(row => row.id === incident.chipId)?.tool?.name).toBe(incident.chip);
  }
});

it.each(["json", "markdown"])("H169 legacy Team incident generated prompt in %s export", async format => {
  const output = await get(`threads/${rows.incidentThread}/export?format=${format}`, desktop);
  const messages = format === "json" ? (JSON.parse(output).messages as Message[]) : [];
  for (const incident of rows.incidentRows) {
    if (format === "markdown") expect.soft(output).toContain(incident.prompt);
    else expect.soft(messages.find(row => row.id === incident.promptId)?.text).toBe(incident.prompt);
  }
  const typed = rows.incidentRows[0].prompt.replace("This engine", old);
  if (format === "markdown") expect(output).toContain(typed);
  else expect(messages.find(row => row.origin === "desktop")?.text).toBe(typed);
});

it("H169 legacy Team incident private diagnosis stays out of door search", async () => {
  const search = async (q: string, headers: Record<string, string>) => {
    const output = await get(`search?threadId=${rows.incidentThread}&q=${encodeURIComponent(q)}`, headers);
    return (JSON.parse(output).hits as { messageId: string }[]).map(hit => hit.messageId);
  };
  const door = { "x-murage-door-token": phone };
  const privatePrompts = rows.incidentRows.slice(0, -1).map(incident => incident.promptId);
  expect(await search(old, desktop)).toEqual(expect.arrayContaining(privatePrompts));
  expect((await search(old, door)).filter(id => privatePrompts.includes(id))).toEqual([]);
  expect(await search("The assigned bot was deleted", door)).toContain(rows.incidentRows.at(-1)?.promptId);
});

it("H169 private and door limit offers expose the appropriate wire choices", async () => {
  const findOffer = async (headers: Record<string, string>) => {
    const { messages } = JSON.parse(await get(`threads/${rows.thread}/messages`, headers)) as { messages: Message[] };
    const offer = messages.find(message => message.card?.tool === "murage_limit_offer");
    expect(offer).toBeDefined();
    return offer!;
  };
  const privateOffer = await findOffer(desktop);
  const doorOffer = await findOffer({ "x-murage-door-token": phone });
  expect(privateOffer.card?.limitOffer?.choices[0]?.selection).toEqual({ instanceId: "verification" });
  expect(doorOffer.card?.limitOffer?.choices[0]?.selection).toBeUndefined();
  expect(doorOffer.card?.options).toContain("Account 1 (your plan)");
  expect(doorOffer.card?.options.join(" ")).not.toContain(old);
});
