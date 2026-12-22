// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `/delete` typed in a bot's message box. The composer only asks; the sidebar owns the delete confirmation, so the slash
// command and the row menu go through the same code (and the same confirm).
import type { BotSlashCommand } from "./composer-commands";

const EVENT = "murage:bot-command";

export interface BotCommandRequest {
  command: BotSlashCommand;
  botId: string;
}

export function requestBotCommand(request: BotCommandRequest): void {
  window.dispatchEvent(new CustomEvent<BotCommandRequest>(EVENT, { detail: request }));
}

export function onBotCommand(handler: (request: BotCommandRequest) => void): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<BotCommandRequest>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
