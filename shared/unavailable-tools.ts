// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The drivers persist mountsUnusedLine in English, including on earlier releases. */
export function unavailableTools(tool?: { notice?: boolean; name?: string }): string | undefined {
  return tool?.notice ? /^Murage couldn't use the (.+) for this reply\.$/.exec(tool.name ?? "")?.[1] : undefined;
}
