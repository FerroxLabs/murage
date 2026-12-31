// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

export const OUTLOOK_APPROVAL = "Your work account needs administrator approval to connect Outlook.";

export function needsOutlookApproval(slug: string | undefined, reason?: string): boolean {
  if (slug !== "outlook" || !reason) return false;
  const message = reason.trim().replace(/[_-]/g, " ");
  return /\bAADSTS90094\b/i.test(message)
    || /^(?:access denied[: ]+)?(?:need(?:s)? admin(?:istrator)? (?:approval|consent)|admin(?:istrator)? (?:approval|consent) (?:is )?required|requires admin(?:istrator)? (?:approval|consent))\b/i.test(message)
    || /\b(?:needs|requires) permission to access resources in your organization that only an admin can grant\b/i.test(message);
}

/** What the Connected apps panel says when checking connection status fails.
 * The service's own text (or a bare "HTTP 503") is for the log, not for a
 * person (0.1.60 audit C3). */
export function connectionStatusFailureSentence(status: number): string {
  if (!status) return "Murage couldn't reach the connected apps service. Check your connection and refresh.";
  if (status === 401 || status === 403) return "Connected apps didn't accept this computer's sign-in, so their status couldn't be checked. Check your connection in Settings, then try again.";
  if (status === 429) return "Connected apps are getting too many requests right now. Wait a minute, then refresh.";
  if (status >= 500 || status === 408) return "Connected apps aren't answering right now, so their status couldn't be checked. Try again in a few minutes.";
  return "Connected apps' status couldn't be checked. Try again in a few minutes.";
}

export function disconnectFailureSentence(status: number): string {
  if (status === 401 || status === 403) return "Couldn't disconnect this account. Check your sign-in in Settings, then try again.";
  if (status === 404) return "Couldn't find this account to disconnect it. Refresh connections to check the list.";
  if (status === 429) return "Too many requests to disconnect this account. Wait a few minutes, then refresh connections.";
  return "Murage couldn't confirm the disconnect. Check your connection and refresh the list before trying again.";
}
