// SIGNED OUT, SAID ONCE, WITH THE WAY BACK.
//
// Reached only after the door itself answered GET /session with 401
// (src/lib/session-check.ts), never on an API 401 alone. Before this, a phone
// whose session had been revoked or had expired kept its last screen, kept
// reconnecting every ten seconds, and never said why nothing arrived.
//
// Inside the phone app the store has already asked native to re-pair; this
// card is what shows underneath while it does, and the fallback if it cannot.
import { useEffect, useState } from "react";
import { LogIn } from "lucide-react";

import { persistPendingDrafts } from "@/lib/drafts";
import { callNative, nativeHas } from "@/lib/native-shell";
import { afterSignOut, finishLocalSignOut, manualSignOutPending } from "@/lib/remote-sign-out";
import { PAIR_AGAIN_PATH } from "@/lib/session-check";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

/** Leaves for pairing once this device is done here: a sign-out made on it has removed what it kept, any other has saved the draft (a device
 * that can't save at all still leaves: it could never pair again). Answers what to say when the first can't be done. */
export async function pairAgain(): Promise<string | undefined> {
  if (manualSignOutPending()) {
    const cleaned = await finishLocalSignOut();
    if (!cleaned.ok) return cleaned.error;
    await afterSignOut();
    return;
  }
  await persistPendingDrafts().catch(() => { /* a device that can't save still leaves for pairing (see above) */ });
  if (nativeHas("rePair")) {
    try {
      await callNative("rePair");
      return;
    } catch {
      /* fall through to the door's own code page */
    }
  }
  globalThis.location.assign(PAIR_AGAIN_PATH);
}

export function SignedOutCard() {
  const [error, setError] = useState<string>();
  // the cleanup of a sign-out made here runs behind this card
  useEffect(() => { void finishLocalSignOut().then((cleaned) => { if (!cleaned.ok) setError(cleaned.error); }); }, []);
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-app/95 p-4"
      style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 1rem)" }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="signed-out-title"
        aria-describedby="signed-out-body"
        className={`${BOX_FRAME} max-h-full w-full max-w-[420px] rounded-2xl border border-hairline/60 bg-panel`}
      >
        <BoxHead className="px-6 pt-6">
        <h2 id="signed-out-title" className="text-[16px] font-medium text-ink">
          Signed out. Pair again
        </h2>
        </BoxHead>
        <BoxBody className="px-6 pt-1">
        <p id="signed-out-body" className="text-[13px] leading-relaxed text-ink-secondary">
          This device is no longer signed in to your Murage. Your conversations are still on your computer.
          Pair again with the code Murage shows on your computer.
        </p>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
        </BoxBody>
        <BoxFoot className="px-6 pb-6 pt-4">
        <button
          type="button"
          autoFocus
          onClick={() => void pairAgain().then(setError)}
          className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-[14px] font-medium text-white focus-visible:ring-2 focus-visible:ring-accent/70"
        >
          <LogIn size={16} aria-hidden="true" />
          Pair again
        </button>
        </BoxFoot>
      </div>
    </div>
  );
}
