import { BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "./ui/BoxShell";
import { Lead } from "./ui/Row";
import "./ui/look-more.css";
import { Button } from "./ui/Button";
import { t } from "@/lib/i18n";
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
  const title = t(nativeHas("rePair") || (typeof matchMedia === "function" && matchMedia("(max-width: 519px)").matches)
    ? "ux.face-g6c.err.signedOut.phone" : "ux.face-g6c.err.signedOut.browser");
  return <div className="fixed inset-0 z-[60] flex bg-app/95 p-4" style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 1rem)", paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 1rem)" }}>
    <div className="lk-error my-auto max-h-full w-full" data-standalone="">
      <Lead icon={LogIn} />
      <div role="alertdialog" aria-modal="true" aria-label={title} aria-describedby="signed-out-body"
        className={`lk-error-main ${BOX_FRAME}`}>
        <BoxHead><h3 dir="auto">{title}</h3></BoxHead>
        <BoxBody id="signed-out-body" className="lk-error-text" dir="auto">
          {t("ux.face-g6c.err.signedOut.text")}
          {error && <p role="alert" className="lk-meta">{error}</p>}
        </BoxBody>
        <BoxFoot className="lk-error-actions justify-start">
          <Button kind="primary" autoFocus onClick={() => void pairAgain().then(setError)}>{t("ux.face-g6c.err.pair")}</Button>
        </BoxFoot>
      </div>
    </div>
  </div>;
}
