// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// murage-releases#17 (MAIN-RULING 2026-12-02T09:45:03Z): an OpenAI-compatible engine's key can be a Models connection
// rather than its own. The route reads as ready on one, by the same rule the picker uses to list that connection's
// models under the engine (pickerModels: enabled, configured, a protocol the engine speaks). Read only for a
// network-only engine that has no key of its own, so every other engine row costs no request.
import { useEffect, useState } from "react";
import type { PublicProviderConnection } from "../../shared/provider-connections.ts";
import { providerEngineProtocol } from "../../shared/provider-engine.ts";
import { api } from "@/state/store";
import { isNetworkOnly, type RouteConnection, type RouteInstance } from "@/lib/route-state";

const wantsModelsKey = (instance: RouteInstance) => isNetworkOnly(instance) && instance.snapshot.state === "unavailable";

/** The Models connections, read only while one of `instances` is a network-only engine with no key of its own. */
export function useModelsKeyConnections(instances: readonly RouteInstance[]): readonly PublicProviderConnection[] {
  const wanted = instances.some(wantsModelsKey);
  const [connections, setConnections] = useState<readonly PublicProviderConnection[]>([]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const read = () => void api("/api/provider-connections").then(
      (snapshot: { connections?: PublicProviderConnection[] } | undefined) => { if (live) setConnections(snapshot?.connections ?? []); },
      () => {},
    );
    read();
    // Models settings says when a connection is added, changed or removed.
    window.addEventListener("murage:provider-connections-changed", read);
    return () => { live = false; window.removeEventListener("murage:provider-connections-changed", read); };
  }, [wanted]);
  return connections;
}

/** The connection a route line reads for `instance`: a Models key for a network-only engine with none of its own. */
export function routeConnectionFor(instance: RouteInstance, connections: readonly PublicProviderConnection[]): RouteConnection | null {
  if (!wantsModelsKey(instance)) return null;
  return connections.some((c) => c.enabled && c.configured && providerEngineProtocol(instance.driverKind, c.preset, c.protocol)) ? { kind: "key" } : null;
}
