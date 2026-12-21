import { useEffect, useState } from "react";

import { afterSignOut, manualSignOutPending, signOutThisDevice } from "../lib/remote-sign-out";
import { keptOwnerAccount, useHasKeptSends } from "../lib/drafts";
import { t } from "../lib/i18n";
import { useStoreIfAny } from "../state/store";
import { doorSessionConfirmed } from "../lib/session-check";
import { Card } from "./SettingsPrimitives";

/** Shown only once the door's `GET /session` has answered for this device.
 * A plain browser at the harness's own port is `desktop === false` too, but
 * has no door and no device to sign out; there the button could only fail
 * with "no such route" (final review M9). */
export function RemoteSignOut() {
  const [paired, setPaired] = useState(false);
  useEffect(() => {
    let live = true;
    void doorSessionConfirmed().then((confirmed) => {
      if (live) setPaired(confirmed);
    });
    return () => {
      live = false;
    };
  }, []);
  return paired || manualSignOutPending() ? <RemoteSignOutCard /> : null;
}

/** The one piece of device management that belongs on the device: removing
 * itself. Everything else about paired devices lives on the computer.
 *
 * Two taps, because the way back is a QR code on a computer that may be at
 * home. */
export function RemoteSignOutCard() {
  const store = useStoreIfAny();
  const profile = store?.state.config?.profile;
  const account = keptOwnerAccount(profile);
  const hasKeptSends = useHasKeptSends(account, profile?.email);
  const DRAFT_SIGN_OUT_WARNING = t("settings.remoteSignOut.drafts");
  const [confirming, setConfirming] = useState(manualSignOutPending);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async () => {
    setBusy(true);
    setError(null);
    const result = await signOutThisDevice(fetch, account ?? "", profile?.email);
    if (result.ok) {
      await afterSignOut();
      return;
    }
    setBusy(false);
    setError(result.error);
  };

  return (
    <Card
      title="This device"
      subtitle="Removes this device from your computer. To use Murage here again, scan the code in Settings → Phone and other devices on the computer."
    >
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          {(profile?.subject || hasKeptSends) && <p className="basis-full text-[13px] text-ink-secondary">{DRAFT_SIGN_OUT_WARNING}</p>}
          <button
            type="button"
            disabled={busy || (store != null && !store.state.config)}
            onClick={() => void signOut()}
            className="min-h-11 rounded-lg bg-danger px-4 text-[13px] font-medium text-white disabled:opacity-40"
          >
            {busy ? "Signing out…" : "Sign out"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(false)}
            className="min-h-11 rounded-lg px-4 text-[13px] text-ink-secondary hover:bg-control disabled:opacity-40"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="min-h-11 rounded-lg border border-hairline/60 px-4 text-[13px] text-danger hover:bg-control"
        >
          Sign out this device
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-danger">
          {error}
        </p>
      )}
    </Card>
  );
}
