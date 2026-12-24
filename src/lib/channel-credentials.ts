// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where the Slack and Discord cards save their tokens (DESIGN-CHANTOKEN-1216 2A-2D, the paired-window half).
// Owners: the Channels renderer (this file and the two cards) owns the cards; Desktop Cloud Home (electron/cloud-home-*.mjs) owns
// the paired window's proxy and its native confirmation; the Cloud home server owns authorization and encrypted storage.
//
//   cloud    The paired Cloud window (murage-home:), older homes without status.cloud included: one PATCH /api/config to the home
//            through the pinned proxy, which asks the owner to confirm and retries the same bytes once. Never this computer.
//   desktop  This computer's own window with the credential bridge (window.muragebox.setCredential), as before.
//   none     Nothing to save to: a Cloud browser (status.cloud; its owner path is the browser-owner prerequisite, built on the
//            Cloud line), or a desktop window without the bridge. A Cloud answer never falls back to the bridge.
import { isCloudOrigin } from "./cloud-workspace";

/** Approved word for word (MAIN-RULING 18:15Z); the storage line is the existing Cloud swap of the card's storage line. */
export const CHANNEL_CLOUD_COPY = Object.freeze({
  credentialStorage: "Stored encrypted on your Cloud home. Saved keys are never shown here; leave a saved key blank to keep it.",
  confirmationRequired: "Confirm this change to save your credentials.",
  credentialsUnconfirmed: "We couldn't check whether your credentials were saved. Refresh status before trying again.",
  credentialsRejected: "We couldn't save your credentials. Check the tokens and try again.",
  cancelled: "Cancelled. Nothing was changed.",
});

/** WhatsApp's approved Cloud words (wakey line b3e4158103f / 3f15a7f27d7, byte for byte): English constants like the sentences above,
 * until the copy lane adds them to every locale pack (copy-final section 3 needs all eight). */
export const WHATSAPP_CLOUD_COPY = Object.freeze({
  how: "Murage links to WhatsApp the way WhatsApp Web does, from your Cloud home, using your own number. Your bot can then reply to you, and to the contacts you choose, inside WhatsApp.",
  local: "The WhatsApp session and its linking key stay on your Cloud home and are left out of its backups, so after a restore or a reset you link again. Messages and audio use the model and transcription services you configure. Replies go only to chats that message first; there is no broadcasting.",
  phoneCleanup: "If your phone still lists the old link, remove it there.",
  unlinkConfirm: "Unlink this number? The saved link is removed from your Cloud home and the bot stops replying on WhatsApp.",
  unreadable: "The saved WhatsApp link cannot be opened on your Cloud home. Relink to continue.",
  /** The last two sentences of `local` and of en.json whatsapp.risk.local, byte for byte (MAIN-RULING 2026-12-17T00:15Z): true on
   *  every home, so a home that sends no `cloud` flag keeps them. */
  localGeneric: "Messages and audio use the model and transcription services you configure. Replies go only to chats that message first; there is no broadcasting.",
});

export type CredentialDestination = "cloud" | "desktop" | "none";

/** True when the card speaks about a Cloud home: the paired window by its origin, or a home that says so in its status. */
export function cloudCredentialCopy(status: { cloud?: boolean } | null, cloudWindow: boolean = isCloudOrigin()): boolean {
  return cloudWindow || status?.cloud === true;
}

export function credentialDestination(status: { cloud?: boolean } | null, cloudWindow: boolean = isCloudOrigin(),
  bridge: unknown = typeof window === "undefined" ? undefined : window.muragebox?.setCredential): CredentialDestination {
  if (cloudWindow) return "cloud";
  if (status?.cloud === true) return "none";
  return typeof bridge === "function" ? "desktop" : "none";
}

/** The token fields of one save: trimmed, a blank one left out (an empty string would erase the saved token). null when none. */
export function credentialPatch<K extends string>(values: Record<K, string>): Partial<Record<K, string>> | null {
  const patch: Partial<Record<K, string>> = {};
  for (const key of Object.keys(values) as K[]) { const value = values[key].trim(); if (value) patch[key] = value; }
  return Object.keys(patch).length ? patch : null;
}

/**
 * One Cloud save of a card's typed tokens. While the card is locked, or every field is blank, nothing happens: the fields keep what
 * was typed, nothing is sent and no sentence shows (the card's own lines say why Save is off). Otherwise the fields clear as ONE
 * request goes, and a failure becomes its fixed sentence. False when nothing was sent.
 */
export async function saveCloudCredentials<K extends string>(values: Record<K, string>, locked: boolean, clearFields: () => void,
  send: (patch: Partial<Record<K, string>>) => Promise<unknown>): Promise<boolean> {
  const patch = credentialPatch(values);
  if (locked || !patch) return false;
  clearFields();
  try { await send(patch); } catch (failure) { throw cloudSaveFailure(failure); }
  return true;
}

/** A Cloud save that did not end in a confirmed answer. Its message is one fixed sentence: nothing from the home or the token. */
export class CloudCredentialSaveError extends Error {
  constructor(readonly kind: "cancelled" | "rejected" | "unconfirmed") {
    super(kind === "cancelled" ? CHANNEL_CLOUD_COPY.cancelled : kind === "rejected" ? CHANNEL_CLOUD_COPY.credentialsRejected : CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
    this.name = "CloudCredentialSaveError";
  }
}

/**
 * What a failed Cloud save means. The home's own 403 "step-up required" reaches the card only when the owner said no (or main
 * refused, code step-up-refused): nothing was written. A 401 is the window's session, not the tokens: unconfirmed, so the owner
 * refreshes status once signed in again. Any other refusal (4xx) was answered before anything was stored. Everything else (no
 * answer, 502 unreachable, 503, a 5xx) may have landed after the home stored the token: unconfirmed, never replayed.
 */
export function cloudSaveFailure(error: unknown): CloudCredentialSaveError {
  const status = (error as { status?: unknown } | null)?.status;
  const body = (error as { body?: { error?: unknown; code?: unknown } } | null)?.body;
  if (status === 403 && (body?.error === "step-up required" || body?.code === "step-up-refused")) return new CloudCredentialSaveError("cancelled");
  if (status === 401) return new CloudCredentialSaveError("unconfirmed");
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) return new CloudCredentialSaveError("rejected");
  return new CloudCredentialSaveError("unconfirmed");
}
