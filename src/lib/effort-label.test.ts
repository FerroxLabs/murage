// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One set of Effort words (1.0.28): a bot's settings and the setting for new bots say Low, Normal, High, as the picker's foot does.
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { initialState } from "../state/store";
import { ModelPart } from "../components/bot-pages/BotModelPage";
import { NewBotEffortRow } from "../components/settings/rows/BotRows";

const bot = { id: "bot", name: "Sable", threadId: "t", busy: false, tasks: [], modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } };
const engine = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", enabled: true, cli: "fixture", snapshot: { state: "available", authenticated: true, billing: "subscription" }, capabilities: { effortLevels: ["low", "high"] }, models: { default: "", options: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }] } };
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("../state/store")>(), state = { ...real.initialState, bots: [], instances: [] };
  return { ...real, useStore: () => ({ state, dispatch() {}, refreshInstances: async () => {} }), useStoreIfAny: () => ({ state }) };
});
const words = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g"))].map((match) => match[1]!).filter(Boolean);

it("a bot's settings and the setting for new bots offer Low, Normal, High in that order", () => {
  expect(initialState.instances).toEqual([]);
  const settings = renderToStaticMarkup(h(ModelPart, { ctx: { bot, section: "model", desktop: false, state: initialState, dispatch() {}, patch() {}, engine } as never }));
  expect(words(settings.slice(settings.indexOf('id="bot-setting-effort"')), "option")).toEqual(["Low", "Normal", "High"]);
  expect(words(renderToStaticMarkup(h(NewBotEffortRow)), "option").slice(0, 2)).toEqual(["Low", "Normal"]);
});
