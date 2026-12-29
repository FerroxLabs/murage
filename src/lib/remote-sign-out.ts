import { clearKeptSendsForSignOut } from "./drafts";
import { callNative, nativeHas } from "./native-shell";
import { endSession, PAIR_AGAIN_PATH, sessionSignedOut } from "./session-check";

/** "Sign out this device", from the device.
 *
 * Revokes the device on the computer (`DELETE /session/device`, answered by
 * the browser door), not only this browser's session: a phone that signs out
 * should stop counting toward the device cap and stop showing as paired.
 *
 * A 401 is success. It means this device is already not signed in, which is
 * the state the person asked for. */
export type RemoteSignOutResult = { ok: true } | { ok: false; error: string };

const signOutRetry = "Couldn't sign out. Try again.";
type Account = { account: string; legacyAccount?: string };
/** Whose sign-out is at the computer now. */
let revoking: Account | undefined;
let cleanupAccount: Account | undefined;

/** This device's own sign-out is under way, or its local cleanup still has to succeed: it goes on to pairing by itself. */
export function manualSignOutPending(): boolean {
  return revoking !== undefined || cleanupAccount !== undefined;
}

let cleaning: Promise<RemoteSignOutResult> | undefined;
/** Removes what this device kept for the account that signed out. Nothing to do is done; a second caller waits for the first. A session that
 * is over while the computer's answer is still out counts as that answer: it can be lost. */
export function finishLocalSignOut(): Promise<RemoteSignOutResult> {
  if (sessionSignedOut()) cleanupAccount ??= revoking;
  const owed = cleanupAccount;
  if (!owed) return Promise.resolve({ ok: true });
  return cleaning ??= clearKeptSendsForSignOut(owed.account, owed.legacyAccount).catch(() => false).then((cleared): RemoteSignOutResult => {
    cleaning = undefined;
    if (!cleared) return { ok: false, error: signOutRetry };
    cleanupAccount = undefined;
    return { ok: true };
  });
}

export async function signOutThisDevice(fetchImpl: typeof fetch = fetch, account?: string, legacyAccount?: string): Promise<RemoteSignOutResult> {
  if (cleanupAccount) return finishLocalSignOut();
  const mine = account !== undefined ? { account, legacyAccount } : undefined;
  let refused: string | undefined;
  revoking = mine;
  try {
    const res = await fetchImpl("/session/device", { method: "DELETE", credentials: "same-origin" });
    if (!res.ok && res.status !== 401) {
      const body = (await res.json().catch(() => ({}))) as { error?: unknown };
      refused = typeof body.error === "string" ? body.error : signOutRetry;
    }
  } catch {
    refused = "Couldn't reach your computer. Check the connection and try again.";
  }
  revoking = undefined;
  if (refused !== undefined && !sessionSignedOut()) return { ok: false, error: refused };
  cleanupAccount = mine;
  // the page closes before anything that can fail
  endSession();
  return finishLocalSignOut();
}

/** Where a signed-out device goes: the app's own re-pair screen when this
 * page is running inside the Murage app AND the hello()-negotiated bridge
 * actually lists `signOut` (an older app build may not), the door's own
 * sign-in page otherwise — also the fallback if the native call itself
 * rejects, since the device is signed out on the computer either way and the
 * person still needs somewhere to land. */
export async function afterSignOut(win: Window = window): Promise<void> {
  if (nativeHas("signOut")) {
    try {
      await callNative("signOut");
      return;
    } catch {
      // fall through to the browser's own sign-in page
    }
  }
  win.location.replace(PAIR_AGAIN_PATH);
}
