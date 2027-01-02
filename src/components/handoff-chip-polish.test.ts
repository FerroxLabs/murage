// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ActivityChip } from "./ChatView";

const { isPhoneClient } = vi.hoisted(() => ({ isPhoneClient: vi.fn() }));
vi.mock("@/lib/phone-client", async original => ({
  ...await original<typeof import("@/lib/phone-client")>(),
  isPhoneClient,
}));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreActions: () => ({ dispatch: vi.fn() }),
  useStoreSelector: () => ({ groupVisible: false }),
}));

it.each([true, false])("a failed hand-off is red in the open and blocked branches (blocked=%s)", blocked => {
  isPhoneClient.mockReturnValue(blocked);
  const render = (ok: boolean | undefined) => renderToStaticMarkup(createElement(ActivityChip, {
    botName: "Lead",
    message: {
      id: "handoff", at: 1, role: "bot", kind: "activity",
      tool: { name: "Partner could not finish", ok },
      comm: { groupId: "room", withBotId: "peer", withName: "Partner", withColor: "blue" },
    },
  }));
  const failed = render(false);
  expect(failed).toContain(blocked ? 'aria-disabled="true"' : "<button");
  expect(failed).toContain("text-danger");
  expect(render(true)).not.toContain("text-danger");
  expect(render(undefined)).not.toContain("text-danger");
});
