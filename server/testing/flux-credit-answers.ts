// SPDX-License-Identifier: AGPL-3.0-or-later
import { leaves } from "./busyloop-rows.ts";

const message = (id: string) => (leaves.get(id)!.body as { error: { message: string } }).error.message;
export const creditAnswers = [
  { name: "live check", reason: "unresolved", message: message("D16d.chat") },
  { name: "live spent", reason: "credit", message: message("16.chat") },
  { name: "temporary", reason: "unresolved", message: "Something's wrong on our side. Try again in a few minutes." },
  { name: "paused", reason: "creditReview", message: "Your account is paused. Write to support@fluxrouter.ai and we'll look into it." },
  { name: "new spent", reason: "credit", message: "The balance is empty.", code: "credit_exhausted" },
  { name: "new check", reason: "unresolved", message: "Please wait.", code: "credit_unresolved" },
].map(({ name, reason, message, code }) => ({
  name, reason, message, code,
  body: { error: { type: "insufficient_quota", message, code } },
  chat: { error: { type: "insufficient_quota", message, code: "402", provider_specific_fields: { code } } },
}));
