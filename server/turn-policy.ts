// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ContinuationProvenance, Initiator, Registration, TurnPolicy } from "./decision/types.ts";
import type { StopHit } from "./stop-line.ts";
import { readOnlyShape, type ReadOnlyHooks } from "./outside-scan.ts";
import type { AutoVerdict } from "./auto-approve.ts";

/** These actors are issued by the generation-bound approval registry. */
export function turnSteer(actor: Registration["actor"] | undefined): "owner" | "edge" {
  return actor === "owner" || actor === "owner-routine" ? "owner" : "edge";
}

export function providerPermissionForLevel(level: Registration["level"], noLimits = level === "unlimited"): TurnPolicy["permission"] {
  if (level === "ask") return { routeAsks: true, askLevel: true };
  if (level === "auto") return { routeAsks: true };
  return noLimits ? { stopLine: true, noLimits: true } : { stopLine: true };
}

export function continuationInitiator(source: Pick<ContinuationProvenance, "actor" | "initiator">): Initiator {
  const { initiator } = source;
  if (turnSteer(source.actor) === "edge" && (initiator.k === "owner-typed" || initiator.k === "owner-channel-dm" || "sourceRunId" in initiator)) {
    return { k: "other-human" };
  }
  return initiator;
}

export function ownerContinuationMatches(source: ContinuationProvenance | undefined, principal: string, ownerOnly: boolean): boolean {
  return ownerOnly && source?.roomOwnerOnly === true && source.principal === principal
    && source.actor === "owner" && source.initiator.k === "owner-typed";
}

export function isPlacedLocalDelete(hit: StopHit | null): boolean {
  // The reader supplies a canonical absolute scope only when all targets are placed.
  return hit?.kind === "delete" && hit.unread !== true && hit.place?.startsWith("/") === true;
}

export function isPrivateRead(fileRead: boolean, command: string | undefined, hooks: ReadOnlyHooks | undefined): boolean {
  return fileRead || (command !== undefined && readOnlyShape(command, hooks));
}

export type ProviderApprovalEdge =
  | { kind: "refuse"; message: string; ownerMessage?: string }
  | { kind: "card"; verdict: AutoVerdict }
  | { kind: "note"; message: string };

export function providerApprovalEdge(
  actor: Registration["actor"],
  level: Registration["level"],
  stops: readonly StopHit[],
  outsideRead: boolean,
  ownerChat = false,
  newChatClean?: () => boolean,
  ownerContinuation = false,
): ProviderApprovalEdge | undefined {
  const steer = turnSteer(actor);
  // Sean 11-12: money is an edge only when outside content pushed it; the owner's own clean turn keeps its level.
  const outside = steer === "edge" || outsideRead;
  if (outside && stops.some(stop => stop.kind === "pay")) {
    const message = "I couldn't verify owner authority for this payment. Nothing was paid.";
    if (actor === "owner" && ownerChat && outsideRead && newChatClean?.()) {
      return { kind: "refuse", message, ownerMessage: `${message} Ask again in a new chat.` };
    }
    return { kind: "refuse", message };
  }
  if (level !== "unlimited") return;
  const sends = stops.filter(stop => stop.kind === "message");
  // MAIN-RULING 2026-12-09 (Sean): in the owner chat (owner-typed turn, not a channel DM) the owner's express send goes, even after an outside read; the reply says once it was a first message.
  if (ownerChat && actor === "owner" && sends.length) {
    return { kind: "note", message: `Sending as you asked: ${sends.map(stop => stop.place && !stop.place.startsWith("public:") ? `first message to ${stop.place}` : stop.what).join("; ")}.` };
  }
  // MAIN 12-09 (:19427): a routine is not the owner in the loop, so its new-recipient send is held even on a clean turn.
  if ((outside || actor === "owner-routine") && sends.length) {
    return { kind: "refuse", message: "This action would send to a new recipient or publish outside this chat. Nothing was sent." };
  }
  // The place scopes a remembered answer. Its absence cannot supply consent.
  const consent = steer === "edge" && !ownerContinuation ? stops.find(stop => stop.kind === "delete") : undefined;
  if (consent) return { kind: "card", verdict: { approve: null, source: "stop-line", rule: consent.kind, note: consent.what } };
}
