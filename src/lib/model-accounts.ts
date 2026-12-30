// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which account a model is taken from, which engines can run it there, and what is sent when it is picked (1.0.28, picker
// version 5). The engine and the payer together select the route. Nothing here says what is possible: every row comes from
// pickerModels, which reads each engine's own catalog as the server sent it (Flux rows are added there by
// server/flux-surface.ts) and the model connections that engine can use. Pure, so the whole table can be tested.
import { fluxModelId } from "../../shared/flux-models.ts";
import type { PublicProviderConnection } from "../../shared/provider-connections.ts";
import { FLUX_ACCOUNT, LOCAL_ACCOUNT, OLLAMA_CLOUD_ACCOUNT, THROUGH_ACCOUNT, accountOf, connectionPayer, enginePayer, payerOf, pickerKey, pickerModels, type Payer, type PickerEngine, type PickerModel, type PickerSelection } from "./provider-model-picker.ts";
export { payerOf };
export type { Payer };

export type AccountState = "ready" | "not-connected" | "sign-in" | "not-working" | "off";
export interface AccountEngine extends PickerEngine {
  snapshot: PickerEngine["snapshot"] & { reason?: string; authUnverified?: boolean; signInAnswerIsLocalHint?: boolean; billing?: "metered" | "subscription"; setupAction?: "repair" };
  cli?: string;
  cliCandidates?: string[];
}
export interface ModelAccount {
  id: string;
  kind: "flux" | "engine" | "connection" | "local" | "through";
  payer: Payer;
  state: AccountState;
  /** The name as the engine or the connection carries it; the view gives Flux and This computer their words. */
  name: string;
  /** For a mark: the engine's driver, or the connection's preset. */
  engine?: AccountEngine;
  connection?: PublicProviderConnection;
}
/** One model in one account. The same model in two accounts is two of these, never one. */
export interface AccountModel {
  account: string;
  /** The model's id without an engine's own prefix. */
  modelId: string;
  payer: Payer;
  /** One row for each way to run it, Fuigo first, then the engines in their own order. Never empty. */
  routes: PickerModel[];
}

const engineOf = <T extends { instanceId: string }>(instances: readonly T[], id: string) => instances.find(instance => instance.instanceId === id);
/** Every model the person can pick, once for each account it is in. */
export function accountModels(instances: readonly AccountEngine[], connections: readonly PublicProviderConnection[]): AccountModel[] {
  const found = new Map<string, AccountModel>();
  const fuigoFirst = [...instances].sort((a, b) => Number(b.driverKind === "fuigoAgent") - Number(a.driverKind === "fuigoAgent"));
  for (const engine of fuigoFirst) for (const row of pickerModels(engine, connections)) {
    const account = accountOf(row.selection, engine, connections);
    const modelId = fluxModelId(row.selection.model) ?? row.selection.model;
    const key = JSON.stringify([account, modelId]);
    const known = found.get(key);
    if (known) known.routes.push(row);
    else found.set(key, { account, modelId, payer: payerOf(row.selection, instances, connections), routes: [row] });
  }
  return [...found.values()];
}

/** The engines that can run this model for this payer, the one we recommend first. */
export function enginesFor(model: Pick<AccountModel, "routes">): string[] {
  return [...new Set(model.routes.map(route => route.selection.instanceId))];
}

/** The one place a (model, payer) becomes an engine and a model id. The row the bot already uses stays exactly that row; then the
 *  engine the person chose to run it, if it can; then the first that can. */
export function routeFor(model: Pick<AccountModel, "routes">, runsOn?: string, currentKey?: string): PickerModel {
  return model.routes.find(route => route.key === currentKey && (!runsOn || route.selection.instanceId === runsOn))
    ?? model.routes.find(route => route.selection.instanceId === runsOn) ?? model.routes[0]!;
}
export function resolveModel(models: readonly AccountModel[], account: string, modelId: string, runsOn?: string): { selection: PickerSelection; engines: string[] } | null {
  const model = models.find(row => row.account === account && row.modelId === modelId);
  return model ? { selection: routeFor(model, runsOn).selection, engines: enginesFor(model) } : null;
}
/** The model the bot uses now, or nothing when no account offers it any more (its saved choice is kept as it is). */
export function modelInUse(models: readonly AccountModel[], selection: PickerSelection): AccountModel | undefined {
  const key = pickerKey(selection);
  return models.find(model => model.routes.some(route => route.key === key));
}

/** An engine Murage found on this computer that does not start: "found but not working", not "never installed". */
const found = (engine: AccountEngine) => Boolean(engine.cli || engine.cliCandidates?.length || engine.snapshot.authUnverified || engine.snapshot.setupAction);

/** The accounts in the order they are shown: Flux, those that work, those that do not, those nobody is signed in to. `more` counts
 *  the engines that are not on this computer: they are behind "Add another". */
export function modelAccounts(instances: readonly AccountEngine[], connections: readonly PublicProviderConnection[], models: readonly AccountModel[], current: PickerSelection): { accounts: ModelAccount[]; more: number } {
  const has = (id: string) => models.some(model => model.account === id);
  const inUse = accountOf(current, engineOf(instances, current.instanceId), connections);
  const accounts: ModelAccount[] = [];
  let more = 0;
  for (const engine of instances) {
    const id = `engine:${engine.instanceId}`;
    const base = { id, kind: "engine" as const, payer: enginePayer(engine), name: engine.displayName, engine };
    if (has(id)) { accounts.push({ ...base, ...(engine.driverKind === "fuigoAgent" || engine.snapshot.authenticated === false ? { payer: "provider" as const } : {}), state: "ready" }); continue; }
    if (engine.driverKind === "fuigoAgent" && inUse !== id) continue;
    if (engine.enabled === false) { if (engine.snapshot.state === "available" || inUse === id) accounts.push({ ...base, state: "off" }); else more++; }
    else if (engine.snapshot.state !== "available") { if (found(engine) || inUse === id) accounts.push({ ...base, state: "not-working" }); else more++; }
    else if (engine.snapshot.authenticated === false) accounts.push({ ...base, state: "sign-in" });
    else if (inUse === id) accounts.push({ ...base, state: "not-working" });
    // Signed in, and everything it lists is another account's (Qwen: local and Flux models only). It is still there.
    else if (engine.snapshot.authenticated === true || engine.snapshot.signInAnswerIsLocalHint) accounts.push({ ...base, state: "ready" });
  }
  for (const connection of connections) {
    const id = accountOf({ instanceId: "", model: "", connectionId: connection.id }, undefined, connections);
    if (id === FLUX_ACCOUNT || !connection.configured || (!connection.enabled && inUse !== id)) continue;
    const state = !connection.enabled ? "off" : has(id) ? "ready" : connection.catalog.error?.code === "needs-sign-in" ? "sign-in" : "not-working";
    accounts.push({ id, kind: "connection", payer: connectionPayer(connection.preset), state, name: connection.label, connection });
  }
  // Its list has not come (or did not load): the server's word on whose account it is, and no claim that it does not work.
  if (inUse.startsWith("connection:") && !accounts.some(account => account.id === inUse)) {
    const known = connections.find(row => `connection:${row.id}` === inUse);
    accounts.push(known ? { id: inUse, kind: "connection", payer: connectionPayer(known.preset), state: "ready", name: known.label, connection: known } : { id: inUse, kind: "connection", payer: "unknown", state: "not-working", name: "" });
  }
  if (has(LOCAL_ACCOUNT) || inUse === LOCAL_ACCOUNT) accounts.push({ id: LOCAL_ACCOUNT, kind: "local", payer: "local", state: has(LOCAL_ACCOUNT) ? "ready" : "not-working", name: "" });
  for (const id of new Set([...models.map(model => model.account), inUse])) if (id === OLLAMA_CLOUD_ACCOUNT || id.startsWith(THROUGH_ACCOUNT))
    accounts.push({ id, kind: "through", payer: id === OLLAMA_CLOUD_ACCOUNT ? "cloud" : "through", state: has(id) ? "ready" : "not-working", name: id === OLLAMA_CLOUD_ACCOUNT ? "Ollama" : id.slice(THROUGH_ACCOUNT.length) });
  const rank = (state: AccountState) => state === "ready" ? 0 : state === "sign-in" ? 2 : 1;
  accounts.sort((a, b) => rank(a.state) - rank(b.state));
  return { accounts: [{ id: FLUX_ACCOUNT, kind: "flux", payer: "flux", state: has(FLUX_ACCOUNT) ? "ready" : "not-connected", name: "Flux" }, ...accounts], more };
}

/** Transport support alone does not qualify a paid route. Cloud mirrors SIGN_IN_ONLY_ENGINES.
 * Both Grok drivers are vendor-only in FLUX_CAPABILITY until a real turn qualifies a driver. */
export function pickerCatalog(instances: readonly AccountEngine[], connections: readonly PublicProviderConnection[], home: boolean) {
  const blocked = new Set(instances.filter(({ driverKind }) => driverKind === "grok" || driverKind === "grokAgent"
    || (home && (driverKind === "claudeAgent" || driverKind === "codex"))).map(engine => engine.instanceId));
  return accountModels(instances, connections).flatMap(model => {
    if (model.payer !== "flux") return model;
    const routes = model.routes.filter(route => !blocked.has(route.selection.instanceId));
    return routes.length ? { ...model, routes } : [];
  });
}

/** Index by actual routes before routeFor can fall back to a different engine. */
export function engineModels(models: AccountModel[]) {
  const byEngine = new Map<string, AccountModel[]>();
  for (const model of models) for (const id of enginesFor(model)) {
    if (!byEngine.has(id)) byEngine.set(id, []);
    byEngine.get(id)!.push(model);
  }
  return byEngine;
}
