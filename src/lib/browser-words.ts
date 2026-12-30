// The fallback is ready before the lazy view renders, including when a translation is missing.
import { en } from "@/locales";
import browser from "@/locales/en.json?browser-words";

Object.assign(en, browser);
export { t } from "./i18n";
