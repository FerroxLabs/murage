// SPDX-License-Identifier: AGPL-3.0-or-later
import { onTestFinished, vi } from "vitest";
import * as policy from "../../shared/connector-safe-reads.ts";

// Exercise the original probe contracts only in tests that explicitly need them.
export function useLegacyConnectorProbes() {
  const probes = vi.spyOn(policy, "CONNECTOR_SAFE_READS", "get").mockReturnValue({
    gmail: { tool: "GMAIL_GET_PROFILE", args: { user_id: "me" } },
    googlecalendar: { tool: "GOOGLECALENDAR_LIST_CALENDARS", args: { max_results: 1 } },
    slack: { tool: "SLACK_TEST_AUTH", args: {} },
    buffer: { tool: "BUFFER_GET_ACCOUNT_CONTEXT", args: {} },
  });
  onTestFinished(() => probes.mockRestore());
}
