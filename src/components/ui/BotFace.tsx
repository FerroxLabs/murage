// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// BotFace: a bot's own picture in one of four sizes: 20 in a menu or a short list, 28 in a row or a head, 36 in the sidebar,
// 48 on a page of its own. It stands still. Its name is beside it nearly always, so it is silent unless `spoken`.
import { BotAvatar, type BotAvatarProps } from "@/components/Avatar";
import "./look.css";
import "./look-more.css";

export type FaceSize = 20 | 28 | 36 | 48;
type Bot = BotAvatarProps["bot"];

export function BotFace({ bot, size = 28, spoken }: { bot: Bot; size?: FaceSize; spoken?: boolean }) {
  return <span aria-hidden={spoken ? undefined : "true"} className="lk-face" style={{ width: size, height: size }}><BotAvatar bot={bot} size={size} state="happy" animated={false} trackPointer={false} /></span>;
}

/** Up to `max` faces, one over the edge of the next: a team, a channel, "5 bots". */
export function BotFaces({ bots, size = 20, max = 5 }: { bots: readonly Bot[]; size?: FaceSize; max?: number }) {
  return <span aria-hidden="true" className="lk-faces">{bots.slice(0, max).map((bot, at) => <BotFace key={at} bot={bot} size={size} />)}</span>;
}
