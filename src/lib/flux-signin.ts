// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE BROWSER SIGN-IN TO FLUX ROUTER, AS THE WINDOW STARTS IT.
//
// The flow itself (the browser, the code, the key, the keychain) runs in the
// main process: electron/flux-desktop-signin.mjs behind `flux-signin:start`.
// No key ever reaches this side.
//
// The first run's card is a message in a transcript that unmounts whenever it
// scrolls away or the person opens another chat, and a sign-in takes minutes.
// So the open sign-in is held here and not in the card: it finishes the step
// with the card gone, and a card that comes back finds it.
import type { FluxConnectionStatus } from "../../shared/flux-connection";
import { FLUX_SIGNIN_KEY_REFUSED, proveFluxKey, readFluxStatus, type FluxKeyProof } from "./flux-key-paste";

type Request = (path: string, init?: RequestInit) => Promise<any>;
export type FluxSigninResult = { ok: true; status?: Pick<FluxConnectionStatus, "configured"> & { revision?: string } } | { ok: false; code?: string; message: string };
export interface FluxSigninBridge {
  start(input: { action: "connect" | "replace"; revision: string }): Promise<FluxSigninResult>;
  cancel(): Promise<void>;
}

/** The desktop's sign-in, or null in a browser, on a phone and on a Cloud home. */
export function fluxSigninBridge(): FluxSigninBridge | null {
  return (globalThis as { muragebox?: { fluxSignin?: FluxSigninBridge } }).muragebox?.fluxSignin ?? null;
}

/** Start it against the connection as it is saved now, so it replaces a saved key. */
export async function startFluxSignin(bridge: Pick<FluxSigninBridge, "start">, request: Request, stopped = () => false): Promise<FluxSigninResult> {
  const status = await readFluxStatus(request);
  if (stopped()) return { ok: false, code: "cancelled", message: "Sign-in was cancelled. Nothing was changed." };
  return bridge.start({ action: status.configured ? "replace" : "connect", revision: status.revision });
}

/** `cause` is the desktop's own sentence, or what was thrown. */
export type FluxSigninOutcome = { ok: true; revision?: string; proof: Exclude<FluxKeyProof, "rejected"> } | { ok: false; code: string; cause: unknown; revision?: string };

let open: Promise<FluxSigninOutcome> | null = null;
let stopped = false;
let unsaved: unknown = null;
let refused = false;

/** The desktop's sentence about a key Flux made and this computer could not save, until the next sign-in. A card that was
 *  closed when it happened says it when it opens, because nothing else will tell the person that key exists. */
export const unsavedFluxKey = (): unknown => unsaved;

/** The key of the last sign-in is saved, and Flux Router does not accept it yet. Another sign-in would make a second key
 *  on the person's account, so the next try asks about the saved one (`recheckFluxSignin`). */
export const refusedFluxSignin = (): boolean => refused;

/** The first run's sign-in that is still open, if there is one. */
export const openFluxSignin = (): Promise<FluxSigninOutcome> | null => open;

/** End it. The desktop may not have been asked yet, so this side remembers it too. */
export async function cancelFluxSignin(bridge: Pick<FluxSigninBridge, "cancel"> | null): Promise<void> {
  stopped = true;
  await bridge?.cancel();
}

/** Sign in, prove the key that arrived, and answer the step. Resolves for every ending; never rejects. */
export function signInAndProveFlux(deps: {
  bridge: FluxSigninBridge;
  request: Request;
  refresh: () => Promise<unknown>;
  answer: (proof: Exclude<FluxKeyProof, "rejected">) => Promise<void>;
}): Promise<FluxSigninOutcome> {
  if (open) return open;
  stopped = false;
  unsaved = null;
  refused = false;
  open = run(deps).finally(() => { open = null; });
  return open;
}

/** Always a sign-in of its own: a job cannot adopt another card's browser session, and it replaces a saved key only at the
 *  `revision` its card showed. */
export async function signInForJob(bridge: FluxSigninBridge, request: Request, refresh: () => Promise<unknown>, revision?: string): Promise<FluxSigninOutcome> {
  const cancelled = {ok:false, code:"cancelled", message:"", cause:null} as const;
  if (open) return cancelled;
  return signInAndProveFlux({
    bridge: {...bridge, start: async change =>
      (revision === undefined ? change.action === "connect" : change.revision === revision) ? bridge.start(change) : cancelled},
    request, refresh, answer: async () => {},
  });
}

/** Ask Flux Router again about the key the last sign-in saved. No browser opens and no key is made. A trip that brings no
 *  answer leaves the refusal standing, and "no-key" means the key was removed meanwhile: only then is a sign-in the next step. */
export async function recheckFluxSignin(deps: Omit<Parameters<typeof signInAndProveFlux>[0], "bridge">): Promise<FluxSigninOutcome> {
  const saved = await readFluxStatus(deps.request).catch(() => null);
  if (saved && !saved.configured) {
    refused = false;
    return { ok: false, code: "no-key", cause: null };
  }
  return prove(deps, true);
}

async function run({ bridge, request, refresh, answer }: Parameters<typeof signInAndProveFlux>[0]): Promise<FluxSigninOutcome> {
  let result: FluxSigninResult;
  try {
    result = await startFluxSignin(bridge, request, () => stopped);
  } catch (cause) {
    return { ok: false, code: "", cause };
  }
  if (!result.ok && result.code === "unsaved") unsaved = result.message;
  if (!result.ok) return { ok: false, code: result.code ?? "", cause: result.message };
  const outcome = await prove({ request, refresh, answer });
  return result.status?.revision ? { ...outcome, revision: result.status.revision } : outcome;
}

async function prove({ request, refresh, answer }: Parameters<typeof recheckFluxSignin>[0], again = false): Promise<FluxSigninOutcome> {
  let proof = await proveFluxKey(request);
  if (again && proof === "unproved") proof = "rejected";
  refused = proof === "rejected";
  // The key is saved from here on, and a saved key is what finishes the step on the server. A failed refresh or a
  // failed answer costs the window a re-read, never the connection.
  await refresh().catch(() => { /* the next focus or reload reads it again */ });
  if (proof === "rejected") return { ok: false, code: "key-refused", cause: FLUX_SIGNIN_KEY_REFUSED };
  await answer(proof).catch(() => { /* the setup poll finds the step done */ });
  return { ok: true, proof };
}
