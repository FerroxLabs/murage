import { useState } from "react";
import { ShieldCheck, ShieldOff } from "lucide-react";
import type { FolderTrustNotice } from "../../shared/folder-trust";
import { t } from "@/lib/i18n";
import { isPhoneClient } from "@/lib/phone-client";
import { api } from "@/state/store";
import { CHIP } from "@/lib/transcript-chrome";

/** A turn that ran with its folder's own files held back — the person said
 * "Don't trust", or nobody has decided yet and the engine asked on its own —
 * and which sources were left out; or a folder trusted after the engine had
 * already started, whose instructions apply in a new conversation. Neutral,
 * like StoppedRow: not a tool run (so it stays visible with Settings → Tool
 * calls off) and not an error (FUIGOTRUST1).
 *
 * A withheld notice with a bot and conversation carries "Trust this folder":
 * it records the decision for this conversation's own folder, the way the
 * trust card does, so the next turn applies the folder's files. A phone
 * never carries it: folder decisions are made on the computer (S7). */
export function FolderTrustRow({ kind, sources, forgetKey, botId, threadId, phone = isPhoneClient() }: { kind: FolderTrustNotice["kind"]; sources: string; forgetKey?: string; botId?: string; threadId?: string; phone?: boolean }) {
  const withheld = kind === "withheld";
  // S5a: a decline Murage passed to Fuigo for this folder. Its sentence names the way back itself.
  // A stored no in Fuigo's own store needs no way back here: it is his own answer, kept in his Fuigo.
  const passed = kind === "process" ? t("folderTrust.processLabel") : kind === "level" ? t("folderTrust.levelLabel", { sources }) : kind === "passed" ? t("folderTrust.passedLabel", { key: forgetKey ?? "" }) : kind === "storedNo" ? t("folderTrust.storedNoLabel") : null;
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const canTrust = withheld && !phone && Boolean(botId && threadId);
  const trusted = canTrust && state === "done";
  const trust = async () => {
    setState("busy");
    try {
      await api("/api/folder-trust", { method: "POST", body: JSON.stringify({ bot: botId, thread: threadId }) });
      setState("done");
    } catch {
      setState("error");
    }
  };
  return (
    <div className="flex justify-start">
      <div
        role="status"
        data-testid="folder-trust-row"
        data-folder-trust={kind}
        title={trusted ? undefined : kind === "process" ? t("folderTrust.processDescription") : passed ?? (withheld ? t("folderTrust.withheldDescription") : kind === "chosen" ? t("folderTrust.chosenDescription") : t("folderTrust.lateDescription"))}
        className={`${CHIP} text-ink-secondary`}
      >
        <span className="shrink-0" aria-hidden="true">
          {trusted || (!withheld && (!passed || kind === "process")) ? <ShieldCheck size={12} className="opacity-70" /> : <ShieldOff size={12} className="opacity-70" />}
        </span>
        {/* One flow of words, never a second box beside it: a long shrink-0 text took the row's width and left the label one letter wide. */}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {trusted ? <span data-testid="folder-trust-row-done">{t("folderTrust.trustedNextTurn")}</span> : <>
            {passed ?? (withheld ? t("folderTrust.withheldLabel", { sources }) : kind === "chosen" ? t("folderTrust.chosenLabel", { sources }) : t("folderTrust.lateLabel", { sources }))}
            {kind === "process" && <> {t("folderTrust.processDescription")}</>}
            {forgetKey && !passed ? ` ${t("folderTrust.forgetToAsk", { key: forgetKey })}` : ""}
            {canTrust && <> <button
              type="button"
              data-testid="folder-trust-row-trust"
              onClick={() => void trust()}
              disabled={state === "busy"}
              className="rounded-md px-1.5 text-left text-ink underline-offset-2 hover:underline disabled:opacity-50"
            >
              {t("folderTrust.trust")}
            </button></>}
            {canTrust && state === "error" && <> <span className="text-danger" data-testid="folder-trust-row-error">{t("folderTrust.trustError")}</span></>}
          </>}
        </span>
      </div>
    </div>
  );
}
