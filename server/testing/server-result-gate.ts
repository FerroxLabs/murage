// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The result gate as the server wires it (index.ts resultEgressDeps), from the same callbacks, for the Forget-fence witnesses
// (fencegate1-gate-forget-1026.test.ts, fenceg3-wake-read-1026.test.ts). Owners: this helper = MC63 (cl-fencegate1); every callback = its own
// module's owner. OPEN NO-OWNER: none.
// Only the peer edge's authorization and the unshared-work proof are let through (neither is under test). That Forget record is read from the tree
// when it has one (result-egress.ts forgetRecordRead); a tree without it has none to supply, so the gate runs as it did there.
import { doorEgress } from "../bot-read.ts";
import { database } from "../database.ts";
import { requestSourceThread } from "../execution-audience.ts";
import type { StoredAnswerDeps } from "../handoff-replay.ts";
import { LineageAllowance } from "../memory/lineage-allowance.ts";
import { capturedMessageVerdict, copyOriginVerdict, messageMadeWithMemory, messageSourceForgotten } from "../memory/replay-lineage.ts";
import { partitionSourcesVerdict } from "../partition-sources.ts";
import * as egress from "../result-egress.ts";
import { roomRequest } from "../room-requests.ts";
import type { Store } from "../store.ts";

type ForgetRead = (db: typeof database) => (threadId: string, messageId: string) => boolean;
export function serverResultGate(store: Pick<Store, "messageById">): StoredAnswerDeps {
  const forgetRead = (egress as { forgetRecordRead?: ForgetRead }).forgetRecordRead;
  return {
    message: (threadId, id) => store.messageById(threadId, id),
    request: id => roomRequest(database(), id),
    requestSourceThread: id => requestSourceThread(id) ?? undefined,
    authorize: () => ({ ok: true }),
    copyOriginWithheld: copy => copyOriginVerdict(LineageAllowance.tool(), copy),
    capturedMessageWithheld: (threadId, id) => capturedMessageVerdict(LineageAllowance.tool(), threadId, id),
    messageSourceForgotten, messageMadeWithMemory,
    partitionAllowed: (botId, threadId, ids) => partitionSourcesVerdict(database(), botId, threadId, ids),
    ownUnsharedWork: () => ({ reader: "owner" }),
    withheldLine: "[withheld]",
    linesShown: egress.writetimeLinesShown(database),
    doorShown: doorEgress(database),
    ...(forgetRead ? { recordedByForget: forgetRead(database) } : {}),
  } as StoredAnswerDeps;
}
