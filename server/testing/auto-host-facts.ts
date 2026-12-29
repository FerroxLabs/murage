// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Test-only (arb-rung3a A1/A3, q1025-rung3): the facts that decide whether a turn may mount this computer, written by a load hook on
// server/index.ts just after `autoHostOwnerTurn` is computed, so a fence row can assert which path its turn took as setup.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "auto-host-facts.log";
const ANCHOR = "const autoHostScreenPossible = ";

/** JavaScript for a load hook that holds the module text in `source`: prepends the import and one append before ANCHOR (the line after
 *  `autoHostOwnerTurn`, so mutants of that line keep the anchor). Throws when the anchor moved. */
export const autoHostFactsHookSource = `
if(!source.includes(${JSON.stringify(ANCHOR)}))throw Error('auto host facts anchor missing');
source="import {appendFileSync as fixtureFactsAppend} from 'node:fs';"+String.fromCharCode(10)+source.replace(${JSON.stringify(ANCHOR)},"fixtureFactsAppend(process.env.MURAGE_DATA_DIR+'/${FILE}',JSON.stringify({botId:bot.id,threadId,humanIsOwner,directOwnerAudience,fullAccessOrigin,computer:bot.computer??null,wants:wants??null})+String.fromCharCode(10));"+${JSON.stringify(ANCHOR)});
`;

export type AutoHostFacts = { botId: string; threadId: string; humanIsOwner: boolean; directOwnerAudience: boolean; fullAccessOrigin: string; computer: string | null; wants: string | null };

/** The latest facts line of this bot's turn (in this thread, when given), if the turn reached the mount decision. */
export function autoHostFacts(dataDir: string, botId: string, threadId?: string): AutoHostFacts | undefined {
  const file = join(dataDir, FILE);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as AutoHostFacts)
    .findLast((facts) => facts.botId === botId && (threadId === undefined || facts.threadId === threadId));
}

// Confirm the destination without answering the separate one-time consent card.
export function computerFixtureFields(patch: Record<string, unknown>) {
  if ((patch.computer !== null && patch.computer !== "local") || patch.autoApprove === false || patch.acknowledgeLocalAuto !== undefined) return patch;
  return { acknowledgeLocalAuto: true, hostComputerConsent: "ask", ...patch };
}
