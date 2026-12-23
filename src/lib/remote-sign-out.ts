import { clearKeptSendsForSignOut } from "./drafts";
import { callNative, nativeHas } from "./native-shell";
import { PAIR_AGAIN_PATH } from "./session-check";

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
let revokingDevice = false;
let cleanupAccount: { account: string; legacyAccount?: string } | undefined;

/** A session check must let the manual sign-out finish its local cleanup first. */
export function manualSignOutPending(): boolean {
  return revokingDevice || cleanupAccount !== undefined;
}

async function finishLocalSignOut(): Promise<RemoteSignOutResult> {
  if (cleanupAccount && !(await clearKeptSendsForSignOut(cleanupAccount.account, cleanupAccount.legacyAccount).catch(() => false))) {
    return { ok: false, error: signOutRetry };
  }
  cleanupAccount = undefined;
  return { ok: true };
}

export async function signOutThisDevice(fetchImpl: typeof fetch = fetch, account?: string, legacyAccount?: string): Promise<RemoteSignOutResult> {
  if (cleanupAccount) return finishLocalSignOut();
  let res: Response;
  revokingDevice = account !== undefined;
  try {
    res = await fetchImpl("/session/device", { method: "DELETE", credentials: "same-origin" });
  } catch {
    return { ok: false, error: "Couldn't reach your computer. Check the connection and try again." };
  } finally {
    revokingDevice = false;
  }
  if (res.ok || res.status === 401) {
    cleanupAccount = account !== undefined ? { account, legacyAccount } : undefined;
    return finishLocalSignOut();
  }
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return { ok: false, error: typeof body.error === "string" ? body.error : signOutRetry };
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
