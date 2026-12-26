// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The line under Today's Tell box once the server acknowledged a send (Today slice 1.0.18): "Sent to {chief}." and
// "Open the chat". Empty until then. Its own file so the test renders it without the Composer's module tree.
import { ArrowRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/Button";

/** Where the last acknowledged Tell box send went. */
export interface TellReceipt { chiefId: string; threadId: string }
/** "Sent to {chief}." shows only while that send's Chief and conversation are still the box's destination. */
export function tellReceiptShows(receipt: TellReceipt | null, chiefId: string, threadId: string): boolean {
  return receipt !== null && receipt.chiefId === chiefId && receipt.threadId === threadId && threadId !== "";
}

export function TellSentLine({ sent, chiefName, onOpen }: { sent: boolean; chiefName: string; onOpen: () => void }) {
  return (
    <p role="status" className="t-sent empty:hidden">
      {sent ? (
        <>
          <span>{t("ux.l2a.today.tell.sent", { chief: chiefName })}</span>
          <Button kind="quiet" after={ArrowRight} onClick={onOpen}>{t("ux.l2a.today.tell.open")}</Button>
        </>
      ) : null}
    </p>
  );
}
