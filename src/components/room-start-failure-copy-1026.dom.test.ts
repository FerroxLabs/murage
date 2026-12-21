// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Copy shown for persisted start failures in a room transcript, with tool calls off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale } from "@/lib/i18n";
import { Transcript } from "./GroupView";
import { murageStartFailureLine } from "../../shared/murage-start-failure";
const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [], bots: [], focusMessage: null } as any, dispatch: vi.fn(), api: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
const member: any = { id: "member", name: "Nova", threadId: "member-thread", modelSelection: { instanceId: "fixture", model: "fixture" } };
const group: any = { id: "room", name: "Fenced", threadId: "room-thread", memberIds: [member.id], messages: [] };
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); await setLocale("en"); });

it.each([
  ["de", "wipe-invalid-turn", "Murage konnte diese Antwort nicht beginnen, weil der Löschschutz nicht eingerichtet werden konnte."],
  ["de", "instance_not_attached", "Murage konnte diese Antwort nicht beginnen, weil die KI-Engine beim Vorbereiten deiner Nachricht neu geladen wurde."],
  ["de", "invalid_attachment", "Murage konnte diese Antwort nicht beginnen, weil die KI-Engine beim Vorbereiten deiner Nachricht gewechselt hat."],
  ["de", "provider_route_changed", "Murage konnte diese Antwort nicht beginnen, weil der KI-Dienst für diesen Bot beim Vorbereiten deiner Nachricht gewechselt hat."],
  ["de", "provider_stop_unconfirmed", "Murage konnte diese Antwort nicht beginnen, weil die Engine den Stopp der vorherigen Antwort noch nicht bestätigt hatte."],
  ["de", "decision-dispatch-without-provenance", "Murage konnte diese Antwort nicht beginnen, weil nicht mehr klar war, welche Nachricht sie ausgelöst hat."],
  ["de", "browser_turn_cancelled", "Murage konnte diese Antwort nicht beginnen, weil die dafür nötige Browseraufgabe abgebrochen wurde."],
  ["de", "memory_not_ready", "Murage konnte diese Antwort nicht beginnen, weil das Gedächtnis dieses Gesprächs nicht rechtzeitig bereit war."],
  ["de", undefined, "Murage konnte diese Antwort nicht beginnen."],
  ["de", "pin_refused", "Murage konnte diese Antwort nicht starten. Sende die Nachricht noch einmal."],
  ["en", "memory_not_ready", "Murage couldn't start this reply because this conversation's memory was not ready in time."],
  ["es", "memory_not_ready", "Murage no pudo empezar esta respuesta porque la memoria de esta conversación no estuvo lista a tiempo."],
  ["fr", "memory_not_ready", "Murage n’a pas pu commencer cette réponse parce que la mémoire de cette conversation n’était pas prête à temps."],
  ["hi", "memory_not_ready", "Murage यह जवाब शुरू नहीं कर सका क्योंकि इस बातचीत की मेमोरी समय पर तैयार नहीं हुई।"],
  ["ja", "memory_not_ready", "この会話のメモリが間に合わなかったため、Murageはこの返信を開始できませんでした。"],
  ["pt-br", "memory_not_ready", "O Murage não conseguiu iniciar esta resposta porque a memória desta conversa não ficou pronta a tempo."],
  ["zh", "memory_not_ready", "由于此对话的记忆未能及时准备好，Murage 无法开始这次回复。"],
] as const)("room renders a saved start failure in %s (%s)", async (language, code, sentence) => {
  await setLocale(language);
  const messages = [
    { id: "owner", role: "user", kind: "text", text: "Owner message", at: 1 },
    { id: "failed", role: "bot", kind: "activity", actorKind: "murage", murageLine: true, at: 2,
      tool: { name: code === "pin_refused" ? "Murage couldn't start this reply. Send it again." : murageStartFailureLine(code), ok: false, errorDetails: code } },
  ];
  mount(h(Transcript, { group, members: [member], messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  expect(document.querySelector('[data-testid="murage-row"] p')?.textContent).toBe(sentence);
});

it.skipIf(process.platform === "win32")("a booted room's saved failure renders in the viewer's language", async () => {
  const builtIn = JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href);
  const fake = JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href);
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { BUILT_IN_DRIVERS } = await import(${builtIn});
    const { makeLateTerminalDriver } = await import(${fake});
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const driver = makeLateTerminalDriver();
    const create = driver.create.bind(driver);
    driver.create = async input => {
      const instance = await create(input);
      instance.adapter.sendTurn = async () => { throw new Error("instance_not_attached"); };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const file = join(process.env.MURAGE_DATA_DIR, "config.json");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    cfg.instances.failingRoomFixture = { driver: "fakeLateTerminal" };
    writeFileSync(file, JSON.stringify(cfg));
  ` }).catch((error: Error) => {
    const log = /see (\S+)$/.exec(error.message)?.[1];
    throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-2000) : ""}`);
  });
  try {
    const { secret } = await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    const request = async (path: string, data?: unknown) => {
      const response = await fetch(`${server.info.url}${path}`, {
        method: data ? "POST" : "GET",
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
        body: data ? JSON.stringify(data) : undefined,
      });
      return { status: response.status, body: await response.json() as any };
    };
    const bot = (await request("/api/bots", { name: "Room fixture", modelSelection: { instanceId: "failingRoomFixture", model: "late-1" } })).body.bot;
    const { group: liveGroup } = (await request("/api/groups", { name: "Fixture room", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
    expect((await request(`/api/groups/${liveGroup.id}/messages`, { text: "Owner message" })).status).toBe(202);
    let messages: any[] = [];
    await expect.poll(async () => {
      messages = (await request(`/api/threads/${liveGroup.threadId}/messages?limit=50`)).body.messages;
      return messages.some(message => message.tool?.ok === false && message.tool.errorDetails === "instance_not_attached");
    }, { timeout: 30_000 }).toBe(true);
    await setLocale("de");
    mount(h(Transcript, { group: liveGroup, members: [bot], messages, transcript: messages, onReply: vi.fn(),
      scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
    await settle();
    expect(document.querySelector('[data-testid="murage-row"] p')?.textContent).toBe(
      "Murage konnte diese Antwort nicht beginnen, weil die KI-Engine beim Vorbereiten deiner Nachricht neu geladen wurde.",
    );
  } finally {
    await server.close();
  }
}, 90_000);
