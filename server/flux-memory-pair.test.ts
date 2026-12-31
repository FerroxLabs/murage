// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { fluxPairAnswer, type FluxPair, type FluxPairAnswer, type FluxPairReads } from "./flux-memory-pair.ts";

type State = { messages: Record<string, { role: "user" | "bot"; turnId?: string; mine?: boolean }>; branch: Record<string, boolean | undefined>;
  forgotten: string[]; hidden: string[] | undefined; place: Record<string, string>; own: boolean };
const pair: FluxPair = { botId: "bot", threadId: "source", messageId: "question", turnId: "turn", withReply: true };
const fresh = (): State => ({
  messages: { question: { role: "user", mine: true }, first: { role: "bot", turnId: "turn" }, second: { role: "bot", turnId: "turn" } },
  branch: { question: true, first: true, second: true }, forgotten: [], hidden: [], place: { source: "home", request: "home", team: "team:a", otherTeam: "team:b" }, own: true,
});
const reads = (s: State): FluxPairReads => ({
  ownChat: (bot, thread) => s.own && bot === "bot" && thread === "source",
  samePlace: (_bot, a, b) => s.place[a] === s.place[b],
  message: (_thread, id) => s.messages[id] && { id, ...s.messages[id] } as never,
  owners: message => (message as unknown as { mine?: boolean }).mine === true,
  replies: (_thread, turn) => Object.entries(s.messages).filter(([, m]) => m.role === "bot" && m.turnId === turn).map(([id]) => ({ id })),
  onBranch: () => id => s.branch[id],
  forgotten: (_thread, owner, replies) => [owner, ...replies.map(r => r.id)].some(id => s.forgotten.includes(id)),
  hidden: id => s.hidden?.includes(id),
});

const rows: Array<[string, (s: State) => { pair?: Partial<FluxPair>; request?: string } | void, FluxPairAnswer]> = [
  ["both halves are there, home asks home", () => {}, "allowed"],
  ["a team's work asks the same team's work", s => { s.place.source = "team:a"; return { request: "team" }; }, "allowed"],
  ["the question is forgotten", s => { s.forgotten = ["question"]; }, "gone"],
  ["the reply is forgotten", s => { s.forgotten = ["first"]; }, "gone"],
  ["a later part of the reply is forgotten", s => { s.forgotten = ["second"]; }, "gone"],
  ["the question is edited away", s => { s.branch.question = false; }, "gone"],
  ["the reply was answered anew", s => { s.branch.second = false; }, "gone"],
  ["the question is deleted", s => { delete s.messages.question; }, "gone"],
  ["the reply is deleted", s => { delete s.messages.first; delete s.messages.second; }, "gone"],
  ["the question went with a forgotten note", s => { s.hidden = ["question"]; }, "gone"],
  ["the reply went with a forgotten note", s => { s.hidden = ["second"]; }, "gone"],
  ["a forgotten line, while hidden lines cannot be read", s => { s.hidden = undefined; s.forgotten = ["first"]; }, "gone"],
  ["a team's work asks for a home pair", () => ({ request: "team" }), "refused"],
  ["home asks for a team's pair", s => { s.place.source = "team:a"; }, "refused"],
  ["one team asks for another team's pair", s => { s.place.source = "team:a"; return { request: "otherTeam" }; }, "refused"],
  ["the chat is not the bot's own", s => { s.own = false; }, "refused"],
  ["the message is not the owner's", s => { s.messages.question!.mine = false; }, "refused"],
  ["hidden lines cannot be read", s => { s.hidden = undefined; }, "refused"],
  ["a line's branch is not known yet", s => { s.branch.second = undefined; }, "refused"],
  ["the receipt names no turn", () => ({ pair: { turnId: "" } }), "refused"],
  ["the receipt names no message", () => ({ pair: { messageId: "" } }), "refused"],
  ["the request names no chat", () => ({ request: "" }), "refused"],
];
it.each(rows)("a saved pair: %s", (_name, change, answer) => {
  const state = fresh(), over = change(state) ?? {};
  expect(fluxPairAnswer({ ...pair, ...over.pair }, over.request ?? "request", reads(state))).toBe(answer);
});
// a save of the owner's words alone: nothing that happens to the reply takes them back, everything that happens to the words does
it.each(rows.filter(([name]) => /reply|question|a line's branch/.test(name)))("a save without a reply: %s", (name, change, answer) => {
  const state = fresh(), over = change(state) ?? {};
  expect(fluxPairAnswer({ ...pair, withReply: undefined, ...over.pair }, "request", reads(state))).toBe(/reply|a line's branch/.test(name) ? "allowed" : answer);
});
it("a saved pair waits while local memory is checking", () => {
  expect(fluxPairAnswer(pair, "request", { ...reads(fresh()), forgotten: () => undefined })).toBe("refused");
});
it("a saved pair is refused when a read fails", () => {
  expect(fluxPairAnswer(pair, "request", { ...reads(fresh()), forgotten: () => { throw new Error("busy"); } })).toBe("refused");
});
