// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ApprovalAnswer } from "./types.ts";

export const approvalVisibility = new WeakMap<ApprovalAnswer, () => boolean>();
