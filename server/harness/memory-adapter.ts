import { createHash, randomUUID } from "node:crypto";
import { memoryRequestPrefix } from "../../shared/memory.ts";
import { buildFluxMemoryEnvelope, fluxEnvelopeApplies, recordFluxMemoryReport } from "../flux-memory-envelope.ts";
import { fluxMemoryContextForTurn, fluxMemoryDecision, fluxMemorySettings } from "../flux-memory-headers.ts";
import type { BoundedMemoryBundle } from "../memory/bundle.ts";
import type { ProviderAdapter, ProviderInstance, SendTurnInput } from "../contracts.ts";

/** One delivery contract for every registered adapter. This is a user-message
 * reference prefix; it never changes the system prompt or grants authority. */
export function onlyChatHistory(input: SendTurnInput) {
  // The checkpoint is this chat’s own history. Pins, identity and recall from elsewhere always take precedence.
  const local = input.memoryContext as BoundedMemoryBundle | undefined;
  return local?.recordVersions.length && local.evidence && !local.pinned.length && !local.identity.length
    && !local.droppedPins?.length && local.evidence.every(row => row.kind === "source" && !row.pinned
    && row.evidence.length && row.evidence.every(source => source.sourceId.startsWith(`message:${input.threadId}:`)));
}

export function decorateMemoryInstance(live: ProviderInstance): ProviderInstance {
  const original = live.adapter;
  const sessions = new Map<string, { sessionId: string; fingerprint?: string }>();
  const pending = new Map<string, string>();
  const unsubscribe = original.onEvent(event => {
    if (event.type === "turn.completed") pending.delete(event.threadId);
    if (event.type === "session.exited") {
      sessions.delete(event.threadId); pending.delete(event.threadId);
    } else if (event.type === "session.started") {
      if (!event.sessionId) { sessions.delete(event.threadId); pending.delete(event.threadId); return; }
      const previous = sessions.get(event.threadId);
      sessions.set(event.threadId, {
        sessionId: event.sessionId,
        fingerprint: pending.get(event.threadId) ?? (previous?.sessionId === event.sessionId ? previous.fingerprint : undefined),
      });
      pending.delete(event.threadId);
    }
  });
  const sendTurn = async (input: SendTurnInput) => {
    // sourceContext is host-only provenance. The rest copy preserves its exact
    // object identity through memory decoration; onEvent below binds and forwards
    // the original callback, including its second SourceContext argument.
    const { memoryContext: bundled, ...turn } = input;
    // An engine command reaches the engine as the command alone, so it
    // carries no reference, and counts as an unbundled turn below: the next
    // ordinary turn delivers the bundle again.
    const local = bundled;
    const chatOnly = onlyChatHistory(input);
    const envelope = (!local?.recordVersions.length || chatOnly) && original.capabilities.fluxEnvelope === true && input.fluxReadSpaces?.length && fluxMemorySettings().spaces && fluxEnvelopeApplies(input, { driverCarries: true })
      && fluxMemoryDecision(fluxMemoryContextForTurn(input)).inject === "on"
      ? buildFluxMemoryEnvelope(randomUUID()) : undefined;
    // the read spaces ride on the turn only together with the envelope: a header-only engine never sends a read header
    if (!envelope) delete turn.fluxReadSpaces;
    if (envelope) {
      turn.fluxMemory = envelope;
      const bundleId = bundled?.bundleId;
      turn.onFluxMemory = report => {
        recordFluxMemoryReport(input.threadId, report, bundleId);
        input.onFluxMemory?.(report);
      };
    }
    const memoryContext = input.engineCommand ? undefined : bundled;
    if (input.integrations?.memory) {
      const { memory, ...integrations } = input.integrations;
      if (Object.hasOwn(integrations.custom ?? {}, "murage-memory")) throw new Error("MEMORY_MCP_NAME_COLLISION");
      if (original.capabilities.memoryMcp === true) {
        turn.integrations = { ...integrations, memory };
      } else turn.integrations = integrations;
    }
    let fingerprint: string | undefined;
    if (memoryContext && !(envelope && chatOnly)) {
      fingerprint = createHash("sha256").update(JSON.stringify([
        memoryContext.text, memoryContext.policyRevision, memoryContext.deletionEpoch,
        memoryContext.recordVersions, memoryContext.sourceVersions, input.model ?? null,
      ])).digest("hex");
      const confirmed = sessions.get(input.threadId);
      const sameSession = input.resumeCursor === undefined || input.resumeCursor === confirmed?.sessionId;
      const alreadyDelivered = original.hasSession(input.threadId) && sameSession && confirmed?.fingerprint === fingerprint;
      if (!alreadyDelivered) {
        const prefix = memoryRequestPrefix(memoryContext.text);
        turn.text = prefix + input.text;
        if (input.roomResumeText !== undefined) turn.roomResumeText = prefix + input.roomResumeText;
      }
      pending.set(input.threadId, fingerprint);
    } else {
      // A later bundle must be delivered again after an unbundled turn.
      sessions.delete(input.threadId); pending.delete(input.threadId);
    }
    try {
      const result = await original.sendTurn(turn);
      if (fingerprint && sessions.has(input.threadId)) sessions.get(input.threadId)!.fingerprint = fingerprint;
      return result;
    } catch (error) {
      sessions.delete(input.threadId); pending.delete(input.threadId);
      throw error;
    }
  };
  const adapter = new Proxy(original, {
    get(target, property) {
      if (property === "sendTurn") return sendTurn;
      if (property === "capabilities") return {
        ...target.capabilities, memoryDelivery: "prefixed-reference", memoryMcp: target.capabilities.memoryMcp === true,
      };
      if (property === "stopAll") return async () => {
        sessions.clear(); pending.clear(); await target.stopAll();
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ProviderAdapter;
  let disposed = false;
  return new Proxy(live, {
    get(target, property) {
      if (property === "adapter") return adapter;
      if (property === "dispose") return async () => {
        if (!disposed) { disposed = true; unsubscribe(); sessions.clear(); pending.clear(); }
        await target.dispose();
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
