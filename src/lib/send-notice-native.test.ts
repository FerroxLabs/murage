import { afterEach, expect, it } from "vitest";
import { localeLoaders } from "@/locales";
import { setLocale } from "./i18n";
import { sendNoticeFromBody, sendNoticeLabel } from "./send-notice";
import { SEND_NOTICE_ENGLISH, sendNoticeActivityName } from "../../shared/send-notice.ts";

afterEach(() => { delete localeLoaders["zz-native-refusal"]; return setLocale("en"); });
it.each(["en", "zz-native-refusal"])("native refusal notices render a sentence in %s or fall back to English", async locale => {
  // A deliberately partial pack keeps fallback coverage after shipped packs catch up.
  if (locale === "zz-native-refusal") localeLoaders[locale] = async () => ({});
  await setLocale(locale);
  for (const code of ["toolTurnRefused", "stepTurnRefused"] as const) {
    expect(sendNoticeFromBody({ noticeCode: code })).toBe(SEND_NOTICE_ENGLISH[code]);
    expect(sendNoticeLabel(sendNoticeActivityName(code))).toBe(SEND_NOTICE_ENGLISH[code]);
  }
});

it("a send the server could not confirm, and one refused on a full disk, are told in the person's language", async () => {
  await setLocale("en");
  expect(sendNoticeFromBody({ code: "send_unconfirmed", error: "Raw server words" })).toBe("Your words are still here. Murage could not yet confirm whether your earlier message arrived. Press Send again in a moment.");
  expect(sendNoticeFromBody({ code: "DATABASE_BUSY", reason: "disk-floor", error: "Raw server words" })).toBe("Your disk is almost full. Free some space to make changes again.");
  await setLocale("de");
  expect(sendNoticeFromBody({ code: "send_unconfirmed", error: "Raw server words" })).toContain("konnte noch nicht bestätigen");
});
