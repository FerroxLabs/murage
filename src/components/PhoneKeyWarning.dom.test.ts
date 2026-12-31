// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import PhoneCallsSettings from "./PhoneCallsSettings";

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [], config: {} } }),
  api: async (path: string) => {
    if (path === "/api/phone-calls/status") return { supported: true, keyPresent: true, active: null, olderScheduled: [] };
    throw new Error("offline");
  },
}));

const warnings = {
  en: "Removing the key won't stop calls. They may still ring and cost money. Cancel them first in Phone calls.",
  de: "Wenn du den Schlüssel entfernst, werden Anrufe nicht gestoppt. Es kann weiterhin klingeln und Kosten können entstehen. Sag die Anrufe zuerst unter „Telefonanrufe“ ab.",
  es: "Quitar la clave no detiene las llamadas. Pueden seguir sonando y generar gastos. Cancélalas primero en Llamadas telefónicas.",
  fr: "Retirer la clé n’arrête pas les appels. Ils peuvent encore sonner et vous être facturés. Annulez-les d’abord dans Appels téléphoniques.",
  hi: "कुंजी हटाने से कॉल नहीं रुकेंगी। फ़ोन अभी भी बज सकता है और पैसे लग सकते हैं। पहले फ़ोन कॉल में जाकर उन्हें रद्द करें।",
  ja: "キーを削除しても電話は止まりません。呼び出し音が鳴り、料金が発生することがあります。先に「電話」でキャンセルしてください。",
  "pt-br": "Remover a chave não interrompe as ligações. Elas ainda podem tocar e gerar cobranças. Cancele-as primeiro em Ligações telefônicas.",
  zh: "移除密钥不会停止通话。电话仍可能响起并产生费用。请先在“电话”中取消这些通话。",
};

it.each(Object.entries(warnings))("10 warns before one-click removal offline in %s", async (locale, warning) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const remove = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("muragebox", { phoneKey: { remove, save: vi.fn() } });
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await setLocale(locale);
    await act(async () => root.render(createElement(PhoneCallsSettings)));
    await act(async () => { await vi.dynamicImportSettled(); });
    const button = node.querySelector<HTMLButtonElement>('[data-testid="phone-key-saved"] + button')!;
    expect(button.parentElement?.textContent).toContain(warning);
    expect(remove).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
