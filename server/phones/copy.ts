// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every word the phone tools say to a bot or to the owner, in one place (plan S20, global constraint on copy). rpc.ts, jobs.ts and the turn
// instructions read from here; nothing else spells these lines. No em dash, none of the banned words (copy.test.ts holds the line).
import { z } from "zod";
import { PHONE_COPY } from "../../shared/phone-copy.ts";
export { PHONE_COPY };

export type PhoneRpcCopy = Pick<typeof PHONE_COPY, "refused" | "invalidArgs">;

export function invalidArgsDetail(schema: z.ZodType, error: z.ZodError): string {
  if (!(schema instanceof z.ZodObject)) return "";
  // Only print names from this schema. Issue text and unrecognized keys can contain private input.
  const fields = Object.keys(schema.shape).filter(field => error.issues.some(issue => issue.path[0] === field));
  if (error.issues.some(issue => issue.code === "unrecognized_keys")) fields.push("unknown field");
  return fields.length ? ` (${fields.join(", ")})` : "";
}

/**
 * The lines added to a turn's instructions. A bot with no phone grant gets nothing. A grant on a turn that holds the phone tools gets the
 * instruction lines; a grant on any other turn (no authority: a queued line, a room, a routine, a shared line) gets the withheld note; a `via` turn gets the one that names Ask again.

 * Only an owner audience is ever told about the owner's phone: a guest's turn gets nothing.
 */
export function phoneInstructionLines(input: { ownerAudience: boolean; marked: boolean; handedOver: boolean; privateChat: boolean; hasGrant: boolean; offered: boolean; authority: boolean; mounted: boolean; via?: boolean }): string[] {
  if (!input.hasGrant || !input.offered) return [];
  // A share or ask-intent turn never holds the phone tools, whatever is mounted. It came from the owner's own phone, so it is told why.
  if (input.via) return [PHONE_COPY.withheldVia];
  if (!input.ownerAudience) return [];
  if (input.mounted) return [input.marked ? PHONE_COPY.instructionMarked : PHONE_COPY.instructionUnmarked, ...PHONE_COPY.instructions];
  if (input.authority) return [];
  return [input.handedOver ? PHONE_COPY.withheldHandedOver : input.privateChat ? PHONE_COPY.withheld : PHONE_COPY.withheldNotPrivate];
}
