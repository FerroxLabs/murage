// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which of Fuigo's sign-ins a picked model really runs on. The name alone does not say: an owner's own gateway may offer `chatgpt/<model>`,
// and a sign-in's model may be pinned under any name. The entry in their config.toml decides; only without one does Fuigo's own row, by name.
import { join } from "node:path";
import { fuigoSignInOf, isFuigoSignIn, type FuigoSignIn } from "../shared/fuigo-sign-in.ts";
import { readText } from "./drivers/isolation-cache.ts";
import { readTomlFuigoModelAccount } from "./engine-setup-readers/toml.ts";

export function fuigoSignInFor(model: string | null | undefined, fuigoHome: string): FuigoSignIn | null {
  if (!model) return null;
  let account: ReturnType<typeof readTomlFuigoModelAccount>;
  try { account = readTomlFuigoModelAccount(readText(join(fuigoHome, "config.toml")), model); } catch { account = undefined; } // none, or one Fuigo cannot read either
  if (account === "own") return null;
  if (account) return isFuigoSignIn(account.subscription) ? account.subscription : null;
  return fuigoSignInOf(model);
}
