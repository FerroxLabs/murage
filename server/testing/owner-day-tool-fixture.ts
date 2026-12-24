// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

export const yesterdayTopicOf = (prompt: string) => /What did I tell you yesterday about ([a-z ]+)\?/i.exec(prompt)?.[1];

export function yesterdaySearchInput(tools: Array<{ name: string; inputSchema?: { properties?: { since?: { description?: string } } } }>, query: string, searchAt: number) {
  const tool = tools.find(entry => entry.name === "thread_search");
  if (!tool) throw new Error("thread_search was not listed");
  const help = tool.inputSchema?.properties?.since?.description ?? "";
  // Follow the advertised calendar. When it promises UTC, express that day as absolute ISO instants.
  if (help.includes("plain words resolved by Murage on the owner's calendar") && !help.includes("resolved by Murage in UTC")) {
    return { query, since: "yesterday", until: "yesterday" };
  }
  const day = 86_400_000, utcDay = Math.floor(searchAt / day) * day;
  return { query, since: new Date(utcDay - day).toISOString(), until: new Date(utcDay - 1).toISOString() };
}

export const yesterdayAnswer = (text: string) => JSON.parse(text).hits.map((hit: { snippet: string }) => hit.snippet).join("\n") || "I found no labels.";
