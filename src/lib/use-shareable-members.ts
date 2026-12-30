// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { api } from "@/state/store";

/** The room members the owner can add from a private chat here, as the server answers it. None until it answered; all of them
 * when it could not be asked, since Find then says what is wrong. */
export function useShareableMembers(groupId: string, threadId: string, memberIds: readonly string[], enabled: boolean): readonly string[] {
  const members = memberIds.join(" "), key = `${groupId} ${threadId} ${members}`;
  const [held, setHeld] = useState<{ key: string; botIds: readonly string[] }>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const keep = (botIds: readonly string[]) => { if (live) setHeld({ key, botIds }); };
    const all = () => keep(members.split(" "));
    api(`/api/groups/${encodeURIComponent(groupId)}/room-shares`).then((answer) => Array.isArray(answer?.botIds) ? keep(answer.botIds) : all(), all);
    return () => { live = false; };
  }, [enabled, groupId, key, members]);
  return enabled && held?.key === key ? held.botIds : [];
}
