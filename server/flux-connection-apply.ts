// The server half of a Flux key save (the `apply` hook of
// FluxConnectionTransaction). Every copy the server holds is rewritten here,
// synchronously, before the commit answer: config.json (a "" tombstone when
// the desktop store holds the key), the process env the server and its
// readers prefer over the file, and the in-memory config. The desktop store
// is written by Electron before commit (electron/flux-connection-control.mjs).
//
// Engine children already running keep the key they were spawned with: a turn
// in flight finishes on the old key, and every engine held warm between turns
// is retired (`retireEngines`), so the next request spawns on the new key. No
// restart is asked for (H76).
import { saveConfig, syncCredentialEnv, type AppConfig } from "./config.ts";
import { fluxKey } from "./flux-config.ts";
import { credentialEnv } from "./workspace-secrets.ts";
import type { FluxCredentialState } from "../electron/flux-credential-policy.mjs";

export interface FluxConnectionApplyDeps {
  config: () => AppConfig;
  cloudHome: boolean;
  persistCloudCredentialPatch: (patch: { modelProviders: { bank: string }; flux: { apiKey: string } }) => Promise<void>;
  dropFluxBrokerToken: () => void;
  providerConnectionsChanged: (previous: string | undefined, next: string) => Promise<void>;
  /** Close the engines that hold the key they were spawned with (idle now, busy at settle). */
  retireEngines: (previousWorkspaceKey: string | null) => void;
}

/** LINUX-NOKEYRING-ENV-KEY: the desktop found no unlocked keyring at launch, so no key can be saved and the Flux panel says why.
 * Only the desktop shell's own child reads it (a real utility parent port, and MURAGE_DESKTOP_PARENT), never a server-only start or a Cloud home, and only the one
 * known reason counts. A reason code, never a key. */
export function fluxSaveBlocked(env: NodeJS.ProcessEnv, cloudHome: boolean, desktopParentPort: boolean): { saveBlocked?: "keyring" } {
  return !cloudHome && desktopParentPort && env.MURAGE_DESKTOP_PARENT === "1" && env.MURAGE_SECRET_SAVE_REFUSED === "keyring" ? { saveBlocked: "keyring" } : {};
}

export function createFluxConnectionApply(deps: FluxConnectionApplyDeps) {
  const apply = async (state: FluxCredentialState, external: boolean, restore: boolean): Promise<void> => {
    const cfg = deps.config();
    const previous = cfg.modelProviders?.bank;
    const previousWorkspaceKey = fluxKey();
    const bank = state.bank ?? "[]", apiKey = state.workspaceKey ?? "", connectionAliases = state.aliases ?? [];
    const keyChanged = (cfg.flux?.apiKey ?? "") !== apiKey || previousWorkspaceKey !== (apiKey || null);
    if (keyChanged) deps.dropFluxBrokerToken();
    if (deps.cloudHome) await deps.persistCloudCredentialPatch({ modelProviders: { bank }, flux: { apiKey } });
    saveConfig({ modelProviders: { bank: deps.cloudHome || external ? "" : bank }, flux: { apiKey: deps.cloudHome ? "" : restore ? state.fileWorkspaceKey ?? "" : external ? "" : apiKey, connectionAliases } });
    syncCredentialEnv({ modelProviders: { bank }, flux: { apiKey } });
    credentialEnv.MURAGE_FLUX_CONNECTION_ALIASES = JSON.stringify(connectionAliases);
    if (restore && state.ambientWorkspaceKey) credentialEnv.MURAGE_FLUX_AMBIENT_KEY = state.ambientWorkspaceKey; else delete credentialEnv.MURAGE_FLUX_AMBIENT_KEY;
    // keep the rest of the section (flux.memory): a later switch save spreads it, so dropping it here erased saved switches on disk
    cfg.modelProviders = { bank }; cfg.flux = { ...cfg.flux, apiKey, connectionAliases };
    if (keyChanged || previous !== bank) deps.retireEngines(previousWorkspaceKey);
    await deps.providerConnectionsChanged(previous, bank);
  };
  return { apply };
}
