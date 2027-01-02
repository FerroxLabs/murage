// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the connected-apps panel says about the catalog, as pure functions:
// the live count ("2,000+ apps"), why it is showing featured apps only, and
// a card for every connection whether or not the loaded list carries it.
// server/app-catalog.ts holds the catalog itself.

import "@/lib/face-g6a-words";
import { t } from "./i18n";
import { catalogIdentity, collapseCatalogCards, type CatalogCardIdentity } from "../../shared/catalog-card-identity.ts";
import type { LocaleKey } from "../locales";

export type SignIn = "managed" | "own" | "none";

export interface AppCard extends CatalogCardIdentity {
  slug: string;
  label: string;
  blurb: string;
  /** The full description when `blurb` was cut at a word; shown on hover. */
  blurbFull?: string;
  logo: string | null;
  noAuth?: boolean;
  domain: string | null;
  signIn?: SignIn;
  /** Display names of the groups the app belongs to (Communication, Developer tools). Absent when the service did not say. */
  categories?: string[];
}

export type CatalogFallbackReason =
  | "no-backend" | "timeout" | "network" | "http" | "auth" | "rate-limited"
  | "bad-response" | "incomplete" | "identity" | "cancelled" | "loading";

/** The whole catalog's size as people read it, rounded down so it stays
 * true for a while: 2,034 is "2,000+ apps". Null until the service said. */
export function appCountLabel(total: number | null | undefined): string | null {
  const parts = appCountParts(total);
  return parts ? t(`plugins.appCount.${parts.form}` as LocaleKey, { count: parts.count }) : null;
}

/** The count and which plural form of the sentence it takes: one app, a few apps, or a rounded "1,600+". The words
 * themselves live in the language packs (plugins.appCount.*, plugins.browseAll.*), so "1 apps" cannot happen. */
export function appCountParts(total: number | null | undefined): { form: "one" | "other" | "plus"; count: string } | null {
  if (typeof total !== "number" || !Number.isFinite(total) || total < 1) return null;
  if (total < 100) { const count = Math.floor(total); return { form: count === 1 ? "one" : "other", count: String(count) }; }
  return { form: "plus", count: (Math.floor(total / 100) * 100).toLocaleString("en-US") };
}

/** The panel's one-line claim: the live count once the catalog has said it,
 * the standing claim before then. */
export function appsClaimFor(total: number | null | undefined, standing: string): string {
  const count = appCountLabel(total);
  return count ? `${count}, including Gmail, Slack, Notion and GitHub` : standing;
}

const REASON_TEXT: Record<Exclude<CatalogFallbackReason, "loading">, LocaleKey> = {
  "no-backend": "ux.face-g6a.apps.note.needsKey",
  timeout: "ux.face-g6a.apps.note.timeout",
  cancelled: "ux.face-g6a.apps.note.cancelled",
  network: "ux.face-g6a.apps.note.network",
  http: "ux.face-g6a.apps.note.http",
  auth: "ux.face-g6a.apps.note.auth",
  "rate-limited": "ux.face-g6a.apps.note.busy",
  "bad-response": "ux.face-g6a.apps.note.badResponse",
  incomplete: "ux.face-g6a.apps.note.incomplete",
  identity: "ux.face-g6a.apps.note.identity",
};

export interface CatalogNotice {
  tone: "warning" | "muted";
  title: string;
  text?: string;
  retry: boolean;
}

export function catalogNotice(input: {
  source: "api" | "cache" | "curated" | undefined;
  reason?: CatalogFallbackReason;
  detail?: { loaded: number; total: number | null };
  savedAt?: number | null;
  unreachable?: boolean;
}): CatalogNotice | null {
  const { source, reason } = input;
  if (input.unreachable) return {
    tone: "warning", retry: true, title: t("ux.face-g6a.apps.note.unreachable"),
    text: source === "curated" && reason !== "loading" ? t("ux.face-g6a.apps.note.featuredAndTrying")
      : source === "cache" && reason ? `${t("ux.face-g6a.apps.note.savedList")}. ${t("ux.face-g6a.apps.note.keepsTrying")}`
      : t("ux.face-g6a.apps.note.keepsTrying"),
  };
  if (source === "api" || source === undefined || (source === "cache" && !reason)) return null;
  if (reason === "loading") return { tone: "muted", title: t("ux.face-g6a.apps.note.loading"), retry: false };
  let text = reason && Object.hasOwn(REASON_TEXT, reason) ? t(REASON_TEXT[reason]) : undefined;
  if (reason === "incomplete" && input.detail && input.detail.loaded > 0) {
    const loaded = input.detail.loaded.toLocaleString("en-US");
    text = input.detail.total
      ? t("ux.face-g6a.apps.note.partialTotal", { loaded, total: input.detail.total.toLocaleString("en-US") })
      : t("ux.face-g6a.apps.note.partial", { loaded });
  }
  return { tone: "warning", title: t(source === "cache" ? "ux.face-g6a.apps.note.savedList" : "ux.face-g6a.apps.note.featuredOnly"), text, retry: true };
}

/** A card for a slug nobody described: the panel's monogram fallback. */
export function monogramCard(slug: string): AppCard {
  const label = slug.replace(/[-_.]+/g, " ").trim().replace(/\b\w/g, (letter) => letter.toUpperCase()) || slug;
  return { slug, label, blurb: "", logo: null, domain: null };
}

interface InventoryState {
  connected: boolean;
  accounts?: ReadonlyArray<unknown>;
}

// The connection service's own plumbing, never an app of the person's.
const SERVICE_SLUG = /composio/i;

/** Whether an inventory entry is a connection the person should see. */
export function isConnection(slug: string, state: InventoryState | undefined): boolean {
  return !SERVICE_SLUG.test(slug) && Boolean(state && (state.connected || state.accounts?.length));
}

/**
 * Every connection, as cards: the Connected tab is built from the inventory,
 * never from whichever cards happen to be loaded. An app the loaded list
 * does not carry still gets its row, from the server's card for it or a
 * monogram (0.1.61: six of the owner's thirteen connections were hidden).
 */
export function connectedCards(
  status: Record<string, InventoryState>,
  known: ReadonlyArray<Record<string, AppCard> | ReadonlyArray<AppCard> | null | undefined>,
): AppCard[] {
  const index = new Map<string, AppCard>();
  for (const source of known) {
    if (!source) continue;
    const cards = Array.isArray(source) ? source : Object.values(source);
    for (const card of cards as AppCard[]) if (!index.has(card.slug)) index.set(card.slug, card);
  }
  return Object.entries(status)
    .filter(([slug, state]) => isConnection(slug, state))
    .map(([slug]) => index.get(slug) ?? monogramCard(slug))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Reconcile loaded cards with connected metadata, then apply the server's
 * full-description identity and deterministic preference in the renderer. */
export function collapseDuplicateCards<T extends Pick<AppCard, "slug" | "label" | "blurb"> & CatalogCardIdentity>(cards: readonly T[], connected: ReadonlySet<string> = new Set(), known: readonly T[] = []): T[] {
  const identities = new Set(cards.map(catalogIdentity));
  const slugs = new Set(cards.map(card => card.slug));
  const candidates = [...cards];
  for (const card of known) if (connected.has(card.slug) && !slugs.has(card.slug) && identities.has(catalogIdentity(card))) {
    candidates.push(card); slugs.add(card.slug);
  }
  return collapseCatalogCards(candidates, connected);
}

/** Cards that match what is typed, for lists already on screen. */
export function matchesSearch(card: AppCard, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || `${card.label} ${card.slug} ${card.blurbFull ?? card.blurb}`.toLowerCase().includes(q);
}

/** The long tail's line in the panel. */
export const NEEDS_OWN_SIGN_IN_SHORT = "Needs your own sign-in details";

// ── categories (item 152) ───────────────────────────────────────────────
// The catalog is large, so the panel can group it. These are pure helpers; the
// groups only appear when the service reports categories, and nothing here
// keeps a hand-written category list. The ranking and section ideas follow
// OpenMausBot's src/lib/app-catalog.ts (Apache-2.0), see NOTICE.

const categoryKey = (name: string): string => name.trim().toLowerCase();

export interface RankedCategories {
  /** The most used groups, as many as fit in a row of pills. */
  inline: string[];
  /** Everything else, under "More". */
  more: string[];
}

/** Groups ranked by how many apps they hold (ties alphabetical), the first
 *  `inline` as pills and the rest under More. An app counts once per group. */
export function rankCategories(apps: readonly Pick<AppCard, "categories">[], inline = 5): RankedCategories {
  const counts = new Map<string, { name: string; count: number }>();
  for (const app of apps) {
    const seen = new Set<string>();
    for (const name of app.categories ?? []) {
      const key = categoryKey(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { name: name.trim(), count: 1 });
    }
  }
  const ranked = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "en"))
    .map((entry) => entry.name);
  return { inline: ranked.slice(0, inline), more: ranked.slice(inline) };
}

export function inCategory(app: Pick<AppCard, "categories">, category: string): boolean {
  const key = categoryKey(category);
  return key !== "" && (app.categories ?? []).some((name) => categoryKey(name) === key);
}

export interface CatalogSection {
  id: "connected" | "all" | `category:${string}`;
  /** Absent for the connected and everything sections, which the panel titles itself. */
  title?: string;
  apps: AppCard[];
}

/** Connected apps first, then a short preview of the busiest groups (apps you
 *  already connected are not repeated there), then everything. Empty sections
 *  are left out. With no categories at all this is connected + everything. */
export function catalogSections(
  apps: readonly AppCard[],
  connected: ReadonlySet<string>,
  options: { previews?: number; perPreview?: number } = {},
): CatalogSection[] {
  const previews = options.previews ?? 3;
  const perPreview = options.perPreview ?? 4;
  const sections: CatalogSection[] = [];
  const mine = apps.filter((app) => connected.has(app.slug));
  if (mine.length) sections.push({ id: "connected", apps: mine });
  const rest = apps.filter((app) => !connected.has(app.slug));
  for (const category of rankCategories(rest, previews).inline.slice(0, previews)) {
    const inside = rest.filter((app) => inCategory(app, category)).slice(0, perPreview);
    if (inside.length) sections.push({ id: `category:${category}`, title: category, apps: inside });
  }
  if (apps.length) sections.push({ id: "all", apps: [...apps] });
  return sections;
}

// The nine Settings groups include the built-in cards even before the service supplies categories.
const appGroups = {
  mail: "gmail googlecalendar outlook calendly cal",
  files: "googledrive googledocs googlesheets notion dropbox one_drive airtable box coda confluence googlephotos",
  chat: "slack microsoft_teams discord telegram whatsapp zoom googlemeet miro",
  sales: "hubspot salesforce pipedrive zoho attio apollo close zoominfo lemlist instantly pandadoc docusign",
  money: "stripe quickbooks xero freshbooks zoho_invoice zoho_books square paypal brex ramp harvest gusto bamboohr bexio servicem8",
  market: "mailchimp sendgrid klaviyo beehiiv linkedin twitter x youtube instagram facebook reddit tiktok canva figma googleads google_analytics semrush ahrefs webflow eventbrite brevo",
  work: "asana trello jira linear clickup monday todoist basecamp wrike smartsheet googletasks toodledo",
  build: "github gitlab bitbucket sentry supabase vercel posthog zapier",
  support: "intercom zendesk freshdesk twilio typeform shopify google_maps",
};
export const appCategories = Object.keys(appGroups) as (keyof typeof appGroups)[];
const groupBySlug = new Map(appCategories.flatMap(group => appGroups[group].split(" ").map(slug => [slug, group] as const)));
const groupNames = {
  mail: /mail|calendar|schedul/i, files: /file|storage|document|note|spreadsheet/i,
  chat: /chat|messag|communicat|meeting|conferenc/i, sales: /sales|crm|customer relationship/i,
  money: /financ|payment|accounting|money|billing/i, market: /marketing|social/i,
  work: /project|task|productivity/i, build: /build|develop|coding|devops/i,
  support: /support|shop|commerce|help.?desk/i,
};

export function groupedApp(card: AppCard): AppCard {
  const group = groupBySlug.get(card.slug);
  const categories = group ? [group] : appCategories.filter(key => card.categories?.some(name => groupNames[key].test(name)));
  return { ...card, categories };
}
