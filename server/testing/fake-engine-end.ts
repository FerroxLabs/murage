// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared by the fake ACP and Claude engines (dependency-free, both run as a bare `node` subprocess). With FAKE_ENGINE_END_DIR set, every
// prompt is added to <dir>/prompts.jsonl as {pid, text}, and a prompt whose last line holds
// `__fixture_end_<how>_<id>__` (how: text | tool | card) shows its first text (then a running tool, or an open card) and stays open until
// <dir>/<id> exists. That file holds the ending: a signal name (the process ends itself with it, no result and no last words),
// "exit <code>" (what a launcher in between makes of a signal), or "finish" (a normal reply).
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRequested } from "./fixture-request.ts";

export interface EngineEndPlay { text: (text: string) => void; tool: () => void; card: () => void; finish: () => void }

/** True when the prompt asked for one of these endings and is being played. */
export function playEngineEnd(prompt: string, play: EngineEndPlay): boolean {
  const dir = process.env.FAKE_ENGINE_END_DIR;
  if (!dir) return false;
  appendFileSync(join(dir, "prompts.jsonl"), `${JSON.stringify({ pid: process.pid, text: prompt })}\n`);
  if (!fixtureRequested(prompt, "__fixture_end_")) return false;
  const [, how, id] = [...prompt.matchAll(/__fixture_end_(text|tool|card)_([a-z0-9-]+)__/g)].at(-1) ?? [];
  if (!how || !id) return false;
  play.text(`Shown so far ${id}.`);
  if (how === "tool") play.tool();
  if (how === "card") play.card();
  const timer = setInterval(() => {
    let ending: string;
    try { ending = readFileSync(join(dir, id), "utf8").trim(); } catch { return; }
    if (!ending) return;
    clearInterval(timer);
    if (ending === "finish") play.finish();
    else if (ending.startsWith("exit ")) process.exit(Number(ending.slice(5)));
    else process.kill(process.pid, ending as NodeJS.Signals);
  }, 20);
  return true;
}
