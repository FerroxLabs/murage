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

export function isPlacedLocalDelete(hit: StopHit | null): boolean {
  // The reader supplies a canonical absolute scope only when all targets are placed.
  return hit?.kind === "delete" && hit.unread !== true && hit.place?.startsWith("/") === true;
}

export function isPrivateRead(fileRead: boolean, command: string | undefined, hooks: ReadOnlyHooks | undefined): boolean {
  return fileRead || (command !== undefined && readOnlyShape(command, hooks));
}

export type ProviderApprovalEdge =
  | { kind: "refuse"; message: string }
  | { kind: "card"; verdict: AutoVerdict };

export function providerApprovalEdge(
  actor: Registration["actor"],
  level: Registration["level"],
  stops: readonly StopHit[],
  outsideRead: boolean,
): ProviderApprovalEdge | undefined {
  const steer = turnSteer(actor);
  // Sean 11-12: money is an edge only when outside content pushed it; the owner's own clean turn keeps its level.
  const outside = steer === "edge" || outsideRead;
  if (outside && stops.some(stop => stop.kind === "pay")) {
    return { kind: "refuse", message: "I couldn't verify owner authority for this payment. Nothing was paid." };
  }
  if (level !== "unlimited") return;
  if (outside && stops.some(stop => stop.kind === "message")) {
    return { kind: "refuse", message: "This action would send to a new recipient or publish outside this chat. Nothing was sent." };
  }
  const consent = steer === "edge" ? stops.find(stop => stop.kind === "delete" && !stop.unread && stop.place !== undefined) : undefined;
  if (consent) return { kind: "card", verdict: { approve: null, source: "stop-line", rule: consent.kind, note: consent.what } };
}
