// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reads what lib/settings-accounts.ts needs, for the owner's desktop app only (the callers' gate): the saved connections,
// the Flux connection and the local model servers. Read again when Models settings says a connection changed.
import { useEffect, useMemo, useState } from "react";
import { LOCAL_MODELS_CHANGED_EVENT } from "@/lib/local-models-view";
import { creditFromHealth } from "@/lib/flux-credit";
import { accountsSettled, settingsAccounts, type SettingsAccount } from "@/lib/settings-accounts";
import { browsableBots } from "@/lib/settings-shell-bots";
import { useEngineHealthAnswer } from "@/components/today/use-engine-health";
import { api, useStore } from "@/state/store";
import type { FluxConnectionStatus } from "../../../shared/flux-connection";
import { LOCAL_MODELS_ROUTES, type LocalModelsListResponse, type LocalServerView } from "../../../shared/local-models";
import type { PublicProviderConnection } from "../../../shared/provider-connections";
import { routeConnectionFor, useModelsKeyConnections } from "../use-models-key";

type Read<T> = T | null | undefined;

/** `known`: every read answered. `settled`: and nothing about the accounts the bots use is open.
 *  `on` false asks nothing: a Cloud window, where the accounts are not this window's to read or sign in to. */
export function useAccounts(on = true): { fluxStatus: Read<FluxConnectionStatus>; setFlux: (status: FluxConnectionStatus) => void; accounts: SettingsAccount[]; connections: Read<PublicProviderConnection[]>; loading: boolean; known: boolean; settled: boolean } {
  const { state } = useStore();
  const credit = creditFromHealth(useEngineHealthAnswer());
  const keyed = useModelsKeyConnections(on ? state.instances : []);
  const [connections, setConnections] = useState<Read<PublicProviderConnection[]>>(undefined);
  const [flux, setFlux] = useState<Read<FluxConnectionStatus>>(undefined);
  const [servers, setServers] = useState<Read<LocalServerView[]>>(undefined);
  useEffect(() => {
    if (!on) return;
    let live = true, asked = 0, serverRead = 0;
    const readServers = (event?: Event) => {
      const mine = ++serverRead;
      setServers(undefined);
      const accept = (servers: LocalServerView[] | null) => { if (live && mine === serverRead) setServers(servers); };
      const reading: Promise<LocalModelsListResponse> = event instanceof CustomEvent && event.detail instanceof Promise
        ? event.detail : api(LOCAL_MODELS_ROUTES.list);
      void reading.then(
        (body: LocalModelsListResponse) => accept(Array.isArray(body?.servers) ? body.servers : null),
        () => accept(null),
      );
    };
    const read = () => {
      const mine = ++asked;
      // Only the newest question may answer: a slow first read never draws over a change.
      const into = <T,>(set: (value: T | null) => void, pick: (body: never) => T | null) => [
        (body: unknown) => { if (live && mine === asked) set(body && typeof body === "object" ? pick(body as never) : null); },
        () => { if (live && mine === asked) set(null); },
      ] as const;
      void api("/api/provider-connections").then(...into(setConnections, (body: { connections?: PublicProviderConnection[] }) => Array.isArray(body.connections) ? body.connections : null));
      void api("/api/flux-connection").then(...into(setFlux, (body: FluxConnectionStatus) => typeof body.configured === "boolean" ? body : null));
      readServers();
    };
    read();
    window.addEventListener("murage:provider-connections-changed", read);
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, readServers);
    return () => {
      live = false;
      window.removeEventListener("murage:provider-connections-changed", read);
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, readServers);
    };
  }, [on]);
  const accounts = useMemo(
    () => settingsAccounts({ instances: state.instances, connections, flux, servers, credit, routeConnection: (instance) => routeConnectionFor(instance, keyed), bots: browsableBots(state.bots) }),
    [state.instances, state.bots, connections, flux, servers, credit?.state, credit?.asOf, keyed],
  );
  const known = Boolean(connections && flux && servers);
  return { fluxStatus: flux, setFlux, accounts, connections, loading: connections === undefined || flux === undefined || servers === undefined, known, settled: known && accountsSettled(accounts, browsableBots(state.bots), connections!) };
}
