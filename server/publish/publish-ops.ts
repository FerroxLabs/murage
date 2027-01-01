import { serviceQueue, serviceOwnerNoLimits, waitForProducerApproval, answerProducerRequestSync, producerBase, type ServiceAuthority } from "../narrow-denials.ts";
import { isAllowedAnswer, readApproval } from "../decision/index.ts";
import { SiteRegistry } from "./site-registry.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// publish_site / take_down_site: the owner-approved path from a bot's site
// folder to a public Netlify address. This is a Murage tool, so every engine
// reaches it the same way (the agents server), and the gate lives here:
//
//   * The shared decision boundary authorizes each operation. Below No limits,
//     publish and take-down retain the owner's approval card.
//   * Verified No limits bypasses stored site grants and private-name filters.
//     The upload uses the exact file snapshot passed to the decision boundary.
//   * The bearer token is fetched when needed and handed to the Netlify
//     adapter only. It is not stored here, logged, put in a card, a message
//     or a result.
import { randomUUID } from "node:crypto";
import type { Message, Store } from "../store.ts";
import type { PublishCardData, PublishProgress } from "../../shared/publish-card.ts";
import { type PublishedSite } from "../../shared/published-sites.ts";
import { PublishError } from "./errors.ts";
import { createSite, deleteDeploy, deleteSite, deployZip, findSiteByAddress, getDeploy, getSite, isPublicHttpsUrl, liveCheck, siteIsGone, withNothingLeft } from "./netlify.ts";
import { listSite, resolveSiteFolder } from "./site-files.ts";
import { zipStore } from "./zip.ts";
import { turnSources } from "../memory/lineage-write.ts";
import { murageLine } from "../murage-line.ts";

const ID = /^[A-Za-z0-9-]{1,64}$/;
/** The BASE site creation limit; No limits retains the complete site registry. */
const MAX_SITES_PER_BOT = 200;

export interface PublishActor { authority?: ServiceAuthority; botId: string; threadId: string; generation: string; signal: AbortSignal; assertActive: () => void;
  /** The provider turn running this generation, read from the turn's capability (never a request body). */
  turnId?: string }
export interface PublishResult {
  status: "live" | "taken-down";
  url: string; siteId: string; deployId?: string; fileCount?: number; totalBytes?: number; skipped?: string[];
  /** The progress the owner saw, in order. */
  phases: string[];
  summary: string;
}
// A publish card waits for the owner until answered or its turn ends: no expiry timer (cards-wait 1.0.8, GROK-STOPPED F1).
type Answer = "allow" | "deny" | "gone";

/** A Netlify address label: lowercase letters, digits and hyphens. */
export function siteSlug(name: string): string {
  return String(name ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/g, "");
}

/** Something the live page must contain: the <title>, else the start of the file. */
export function expectedFingerprint(index: Buffer): string {
  const html = index.toString("utf8");
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();
  if (title) return title.slice(0, 120);
  return html.trim().slice(0, 64);
}

const kb = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
const plural = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
const NOT_YOURS = "That site is not one this bot published or was given, so I did not change it. Only the sites I put online can be updated or taken down from here.";
const ENDED = "This turn ended before the site finished going up.";
/** Errors the owner should see even when no approval card was raised. */
const SHOWN_WITHOUT_APPROVAL = new Set(["rate-limited", "host-down", "too-large", "too-many-files", "name-taken", "not-live"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NETLIFY_LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BAD_SITE = "Paste the site's Netlify address (such as my-shop.netlify.app) or just its name.";
const CONNECT_TEXT = "Netlify is off. Turn it on in Settings > Connections > Connected tools.";

/** What an owner pasted to name a site they already have on Netlify: its id, its
 * address (any page of it) or just its name. Nothing else is looked up. */
export function parseSiteReference(input: unknown): { id: string } | { address: string } {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw || raw.length > 300) throw new PublishError("bad-name", BAD_SITE);
  if (UUID.test(raw)) return { id: raw.toLowerCase() };
  let host = raw.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:/.test(host) && !/^https?:\/\//.test(host)) throw new PublishError("bad-name", BAD_SITE);
  if (/^https?:\/\//.test(host) || host.includes(".") || host.includes("/")) {
    try { host = new URL(/^https?:\/\//.test(host) ? host : `https://${host}`).hostname; } catch { throw new PublishError("bad-name", BAD_SITE); }
    const match = /^([a-z0-9][a-z0-9-]{0,62})\.netlify\.app$/.exec(host);
    if (!match) throw new PublishError("bad-name", BAD_SITE);
    return { address: host };
  }
  if (!NETLIFY_LABEL.test(host)) throw new PublishError("bad-name", BAD_SITE);
  return { address: `${host}.netlify.app` };
}

/** Only the computer running Murage can say yes to putting something public, or (on a Cloud home) the owner's browser with a fresh
 *  emailed code for exactly this card ("proven"). Any door may say no. */
export function publishAnswerAllowed(requestId: string, behavior: string, surface: "desktop" | "elsewhere" | "proven"): boolean {
  return !requestId.startsWith("publish-") || behavior !== "allow" || surface === "desktop" || surface === "proven";
}


export class PublishOperations {
  private readonly busy = new Map<string, number>();
  /** New sites being published now: they are on record already, but the owner's list does not say yet that they did not finish. */
  private readonly goingUp = new Set<string>();
  private readonly registry: SiteRegistry;
  private readonly options: {
    store: Store; waiting: (threadId: string, waiting: boolean, requestId: string, messageId?: string, botId?: string, generation?: string) => void;
    /** The current Netlify bearer, or nothing when the owner has not connected. */
    token: () => string | undefined;
    /** The bot's own files folder (a site folder must be inside it). */
    workspaceFor: (botId: string, threadId: string) => string | undefined;
    speaker?: (threadId: string, botId: string) => Message["from"] | undefined;
    fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  };
  constructor(options: PublishOperations["options"]) { this.options = options; this.registry = new SiteRegistry(options.store); }

  private token(): string {
    const token = this.options.token();
    if (!token) throw new PublishError("reconnect", CONNECT_TEXT);
    return token;
  }

  // ---- site records: bot -> the sites it may change ----
  /** The sites this bot may update or take down. */
  sitesFor(botId: string): PublishedSite[] { return this.registry.forOwner(botId).filter(site => !this.goingUp.has(site.siteId.toLowerCase())); }
  private saveSite(botId: string, site: PublishedSite, includeAll?: boolean) {
    this.registry.save(botId, site, includeAll);
  }
  /** Take the site down and off every bot's list. "No such site" from Netlify proves nothing when another Netlify account is
   * connected than the one the site is in, so then its address must be empty as well. */
  private async removeSite(token: string, site: { siteId: string; url: string }) {
    const fetchImpl = this.options.fetchImpl;
    if (!await deleteSite({ token, siteId: site.siteId, fetchImpl }) && !await siteIsGone({ url: site.url, fetchImpl })) {
      throw new PublishError("not-found", `The Netlify account that is connected now does not have this site, and ${site.url} is not confirmed as gone. Connect the account that made it, then try again. If you just removed it, try again in a minute.`);
    }
    this.registry.remove(site.siteId);
  }
  private owned(botId: string, siteId: string, sites = this.registry.forTurn(botId, false)): PublishedSite {
    const site = sites.find(item => item.siteId === siteId);
    if (!site) throw new PublishError("not-yours", NOT_YOURS);
    return site;
  }

  /** The owner hands an existing Netlify site to a bot, so it can update it. They name it by its
   * address or its name; Murage looks it up with their own Netlify connection. */
  async assignSite(botId: string, reference: string): Promise<PublishedSite> {
    const target = parseSiteReference(reference);
    if (!this.options.store.bot(botId)) throw new PublishError("not-found", "There is no such bot.");
    const token = this.token(), fetchImpl = this.options.fetchImpl;
    const found = "id" in target ? await getSite({ token, siteId: target.id, fetchImpl }) : await findSiteByAddress({ token, address: target.address, fetchImpl });
    const label = new URL(found.url).hostname.split(".")[0] || "site";
    const previous = this.sitesFor(botId).find(item => item.siteId === found.siteId);
    if (!previous && this.sitesFor(botId).length >= MAX_SITES_PER_BOT) throw new PublishError("bad-name", "This bot already keeps as many sites as it can. Take one down first, then try again.");
    const site: PublishedSite = { siteId: found.siteId, name: previous?.name ?? label, url: found.url, lastPublishedAt: previous?.lastPublishedAt ?? 0, lastFileCount: previous?.lastFileCount ?? 0, origin: previous?.origin ?? "assigned" };
    this.saveSite(botId, site);
    return site;
  }

  /** The owner takes one of this bot's sites down from its settings. The owner's own click is the approval. */
  async ownerTakeDown(botId: string, siteId: string): Promise<void> {
    if (this.busy.has(botId)) throw new PublishError("cancelled", "This bot is publishing right now. Try again when it finishes.");
    const site = this.owned(botId, siteId, this.sitesFor(botId));
    await this.removeSite(this.token(), site);
  }

  async publish(actor: PublishActor, input: { folder?: string; name?: string; siteId?: string }): Promise<PublishResult> {
    input={...input};
    return this.exclusive(actor, () => this.shownFailures(actor, async (mark) => {
      const noLimits = serviceOwnerNoLimits(actor.authority);
      const token = this.token(), fetchImpl = this.options.fetchImpl;
      const workspace = this.options.workspaceFor(actor.botId, actor.threadId);
      if (!workspace) throw new PublishError("no-folder", "This bot has no files folder to publish from.");
      const slug = siteSlug(input.name ?? "");
      // A name was given, and nothing of it fits a web address: that is a name to replace, never "no name" (which means the bot's only site).
      // With a site id the name decides nothing.
      if (!slug && !input.siteId && input.name?.trim()) throw new PublishError("bad-name", "A web address can only use the letters a to z, numbers and hyphens. Give the site a name like that, such as \"my-shop\".");
      const mine = this.registry.forTurn(actor.botId, noLimits);
      // "Update my site": the same name, or no name at all when the bot has one site, goes to that site.
      let siteId = input.siteId !== undefined && input.siteId !== "" ? input.siteId : undefined;
      if (siteId === undefined) siteId = (slug ? mine.find(item => siteSlug(item.name) === slug) : mine.length === 1 ? mine[0] : undefined)?.siteId;
      if (siteId === undefined && !slug) throw new PublishError("bad-name", mine.length > 1 ? `Which site? This bot has ${mine.map(item => item.name).join(", ")}. Pass the site name.` : "Give the site a name made of letters or numbers, such as \"my-shop\".");
      const update = siteId !== undefined;
      if (!noLimits && !update && mine.length >= MAX_SITES_PER_BOT) throw new PublishError("bad-name", "This bot already keeps as many sites as it can. Take one down first, then try again.");
      if (update && !ID.test(siteId!)) throw new PublishError("bad-id", "That site id does not look right. Use the id I gave you when the site was published.");
      const record = update ? (noLimits ? mine.find(site => site.siteId === siteId) : this.owned(actor.botId, siteId!)) : undefined;
      if (siteId && this.goingUp.has(siteId.toLowerCase())) throw new PublishError("cancelled", "Wait for this site to finish uploading before publishing it again.");
      const dir = resolveSiteFolder(workspace, input.folder ?? "site", noLimits);
      const listing = listSite(dir, undefined, noLimits);
      const target = update ? await getSite({ token, siteId: siteId!, fetchImpl }) : { siteId: undefined, url: `https://${slug}.netlify.app` };
      const data: PublishCardData = { action: update ? "update" : "publish", host: "netlify", url: target.url, ...(update ? { siteId: target.siteId } : { siteName: slug }),
        files: listing.files.map(file => ({ path: file.rel, size: file.size })), totalBytes: listing.bytes, ...(listing.skipped.length ? { skipped: listing.skipped } : {}) };
      const lines = listing.files.map(file => `${file.rel}  (${kb(file.size)})`);
      const { answer, messageId } = await this.approve(actor, {
        title: update ? "Update your live site?" : "Publish this site?",
        subtitle: `${plural(listing.files.length)}, ${kb(listing.bytes)}. ${update ? "It replaces the live site at" : "It will be live at"} ${target.url}. Anyone with the link can see this.`,
        held: lines.join("\n") + (listing.skipped.length ? `\n\nLeft out (private): ${listing.skipped.join(", ")}` : ""),
        data, pushBody: "Publish this site?",
      });
      mark.messageId = messageId;
      this.settled(answer, "publish");
      mark.approved = true;
      actor.assertActive();
      // What goes up is exactly what was approved: the snapshot taken when the list was built.
      const fresh = listing;
      const phases: string[] = [];
      let url = target.url, currentSite = target.siteId, createdSite: string | undefined;
      const phase = (name: string, progress: PublishProgress) => { phases.push(name); this.progress(actor, messageId, progress); };
      const zip = zipStore(fresh.files);
      const index = fresh.files.find(file => file.rel === "index.html")!;
      const marker = expectedFingerprint(index.data);
      const live = this.token();
      phase(`Uploading ${plural(fresh.files.length)}`, { step: "uploading", fileCount: fresh.files.length });
      // A site made for this publish is removed if the publish fails. If Netlify will not remove it,
      // it goes in the bot's list marked as needing attention, with a Take down button there.
      let orphaned: string | undefined;
      const unfinished = () => this.saveSite(actor.botId, { siteId: currentSite!, name: slug, url, lastPublishedAt: 0, lastFileCount: 0, origin: "created", needsAttention: true }, noLimits);
      const rollback = async () => {
        if (!createdSite) return;
        let removed = false;
        try { removed = await deleteSite({ token: this.options.token() ?? live, siteId: createdSite, fetchImpl }); }
        catch { /* an unconfirmed removal needs the same attention as a missing site */ }
        if (removed) {
          try { this.registry.remove(createdSite); } catch { /* it stays listed; Take down there clears it */ }
        } else {
          orphaned = "It is listed under Sites this bot published in the bot's settings, where the owner can take it down.";
          try { unfinished(); } catch { orphaned = "Take it down on Netlify."; }
        }
      };
      const stillWanted = () => { if (actor.signal.aborted) throw new PublishError("cancelled", `${ENDED} Nothing is left online from this attempt.`); actor.assertActive(); };
      const ended = () => { try { stillWanted(); return false; } catch { return true; } };
      let deployId: string | undefined, uploading = false;
      try {
        stillWanted();
        if (!currentSite) {
          const site = await createSite({ token: live, name: slug, fetchImpl });
          createdSite = currentSite = site.siteId;
          url = site.url;
          // On record before anything can be public: if Murage closes during the upload, the owner still finds the site and can take it down.
          this.goingUp.add(createdSite.toLowerCase());
          unfinished();
        }
        stillWanted();
        uploading = true;
        const deploy = await deployZip({ token: live, siteId: currentSite, zip, fetchImpl });
        deployId = deploy.deployId;
        const opens = isPublicHttpsUrl(deploy.url);
        if (opens) url = deploy.url;
        stillWanted();
        if (!opens) throw new PublishError("not-live", createdSite
          ? "Netlify gave an address I will not open. Nothing was published."
          : `The new version was uploaded, but Netlify gave an address I will not open. Open ${url} to check.`);
        phase("Checking it loads", { step: "checking", fileCount: fresh.files.length });
        const check = await liveCheck({ url, expect: marker, fetchImpl, signal: actor.signal, ...(this.options.sleep ? { sleep: this.options.sleep } : {}) });
        stillWanted();
        if (!check.live) throw new PublishError("not-live", createdSite
          ? `It did not go live: ${check.reason}. Nothing was published.`
          : `The new version was uploaded, but ${check.reason} when I checked ${url}. Open the address to see, and ask me to try again.`);
        // A site the owner removed while this ran is not brought back.
        if (!serviceOwnerNoLimits(actor.authority) && record && !this.registry.forTurn(actor.botId, false).some(item => item.siteId === record.siteId)) throw new PublishError("not-yours", NOT_YOURS);
        this.saveSite(actor.botId, { siteId: currentSite!, name: record?.name ?? (slug || new URL(url).hostname.split(".")[0] || "site"), url, lastPublishedAt: Date.now(), lastFileCount: fresh.files.length, origin: record?.origin ?? (update ? "assigned" : "created") }, noLimits);
      } catch (error) {
        await rollback();
        const known = error instanceof PublishError ? error : undefined;
        // The one rule: nothing changed only if no upload was sent, Netlify refused it, or the new site is removed again.
        const sent = deployId !== undefined || (uploading && (!known || known.unconfirmed));
        // An update that did not load already says that the new version was uploaded.
        // The new site is gone again, so an upload nobody confirmed left nothing behind.
        if (createdSite && !orphaned && known?.unconfirmed) throw withNothingLeft(known);
        if (createdSite ? !orphaned : !sent || known?.code === "not-live") throw error;
        mark.tell = true;
        const stopped = ended(), code = stopped ? "cancelled" : known?.code ?? "host-down";
        if (createdSite) {
          if (!sent) throw new PublishError(known?.code ?? "cancelled", `${known && known.code !== "cancelled" ? known.message : ENDED} The new site ${url} was made on Netlify and could not be removed yet. ${orphaned}`);
          throw new PublishError(code, `${stopped ? ENDED : deployId ? "This did not finish." : "Netlify did not confirm the upload."} The site may be online at ${url}, and it could not be removed yet. ${orphaned}`);
        }
        const now = deployId && await getSite({ token: this.options.token() ?? live, siteId: currentSite!, fetchImpl }).catch(() => undefined);
        if (now && now.publishedDeployId === deployId) throw new PublishError(code, `${stopped ? "This turn ended after the new version was uploaded." : "This did not finish after the new version was uploaded."} It is live at ${url}.`);
        throw new PublishError(code, `${stopped ? "This turn ended after the upload to Netlify had started" : deployId ? "This did not finish after the upload to Netlify" : "Netlify did not confirm the upload"}, so the new version may still go live. Open ${url} to check.`);
      } finally { if (createdSite) this.goingUp.delete(createdSite.toLowerCase()); }
      phase(`Live at ${url}`, { step: "live", fileCount: fresh.files.length, ...(url !== target.url ? { url } : {}) });
      return { status: "live", url, siteId: currentSite!, deployId, fileCount: fresh.files.length, totalBytes: fresh.bytes, ...(fresh.skipped.length ? { skipped: fresh.skipped } : {}), phases,
        summary: `Your site is live at ${url}. Anyone with the link can see it.` } satisfies PublishResult;
    }));
  }

  async takeDown(actor: PublishActor, input: { siteId: string; deployId?: string }): Promise<PublishResult> {
    input={...input};
    return this.exclusive(actor, () => this.shownFailures(actor, async (mark) => {
      const noLimits = serviceOwnerNoLimits(actor.authority);
      const token = this.token(), fetchImpl = this.options.fetchImpl;
      if (typeof input.siteId !== "string" || !ID.test(input.siteId)) throw new PublishError("bad-id", "That site id does not look right. Use the id I gave you when the site was published.");
      if (input.deployId !== undefined && !ID.test(input.deployId)) throw new PublishError("bad-id", "That deploy id does not look right.");
      if (!noLimits) this.owned(actor.botId, input.siteId);
      const site = await getSite({ token, siteId: input.siteId, fetchImpl });
      // A saved version is removed only if it belongs to the site the card names.
      if (input.deployId && (await getDeploy({ token, deployId: input.deployId, fetchImpl })).siteId !== site.siteId) throw new PublishError("bad-id", "That version does not belong to this site, so I did not remove anything.");
      const data: PublishCardData = { action: "take-down", host: "netlify", url: site.url, siteId: site.siteId, ...(input.deployId ? { deployId: input.deployId } : {}) };
      const { answer, messageId } = await this.approve(actor, {
        title: "Take this site down?",
        subtitle: input.deployId ? `This removes one saved version of ${site.url}. Your files stay here.` : `This removes ${site.url} for everyone. Your files stay here.`,
        held: `${site.url}\nSite id: ${site.siteId}${input.deployId ? `\nVersion id: ${input.deployId}` : ""}`,
        data, pushBody: "Take this site down?",
      });
      mark.messageId = messageId;
      this.settled(answer, "take-down");
      mark.approved = true;
      actor.assertActive();
      const live = this.token();
      if (input.deployId) await deleteDeploy({ token: live, deployId: input.deployId, fetchImpl });
      else await this.removeSite(live, site);
      const name = input.deployId ? "Removed that version" : "Site taken down";
      this.progress(actor, messageId, { step: "taken-down" });
      return { status: "taken-down", url: site.url, siteId: site.siteId, ...(input.deployId ? { deployId: input.deployId } : {}), phases: [name],
        summary: input.deployId ? `That version of ${site.url} is removed.` : `${site.url} is taken down. The files are still here.` } satisfies PublishResult;
    }));
  }

  private async shownFailures<T>(actor: PublishActor, run: (mark: { messageId?: string; approved?: boolean; tell?: boolean }) => Promise<T>): Promise<T> {
    const mark: { messageId?: string; approved?: boolean; tell?: boolean } = {};
    // Read now: when the notice is written, somebody else's turn may be running.
    const began = this.options.store.activeLeaf(actor.threadId) ?? undefined;
    try { return await run(mark); } catch (error) {
      const failure = error instanceof PublishError ? error : undefined;
      if (mark.approved && mark.messageId) {
        const { store } = this.options;
        const card = store.messageById(actor.threadId, mark.messageId)?.card;
        // The reason belongs to the settled presentation, outside the signed action.
        if (card?.answered) store.patchMessage(actor.threadId, mark.messageId, { card: { ...card, detail: failure?.message ?? "This did not finish." } });
      } else if (mark.tell && failure) {
        // Files may be public and no card says so: the chat does, also when the turn is over. A deleted chat gets no new line.
        const { store } = this.options;
        if (store.botByThread(actor.threadId) || store.groupByThread(actor.threadId)) this.failureNotice(actor, failure.message, began);
      } else if (failure?.code === "reconnect") {
        this.failureNotice(actor, CONNECT_TEXT, began);
      } else if (!mark.messageId && failure && SHOWN_WITHOUT_APPROVAL.has(failure.code)) {
        this.failureNotice(actor, failure.message, began);
      }
      throw error;
    }
  }

  private progress(actor: PublishActor, messageId: string, progress: PublishProgress) {
    const { store } = this.options;
    const card = store.messageById(actor.threadId, messageId)?.card;
    if (card?.publish && isAllowedAnswer(card.answered))
      store.patchMessage(actor.threadId, messageId, { card: { ...card, publish: { ...card.publish, progress } } });
  }

  /** A row belongs to the readers of the row it follows (store.ts withTurnSender). So the notice goes behind the newest row with its own
   * turn's sender: a newer turn of somebody else keeps the end of the chat, and the replies it still writes keep that turn's readers. */
  private failureNotice(actor: PublishActor, text: string, began: string | undefined) {
    const { store } = this.options, { threadId } = actor;
    const from = this.options.speaker?.(threadId, actor.botId);
    const row = (id: string | null | undefined) => id ? store.messageById(threadId, id) : undefined;
    const sender = row(began)?.senderSubject;
    let last = row(store.activeLeaf(threadId));
    while (last && last.senderSubject !== sender) last = row(last.parentId);
    const source = turnSources(threadId, actor.turnId);
    store.insertMessageAfter(threadId, last?.id ?? began, murageLine({ role: "bot", kind: "text", ...(from ? { from } : {}), text }), undefined, source.parents, source.began);
  }

  /** The bot a connect card was raised for. */
  connectBot(threadId: string, messageId: string): string | undefined {
    return this.options.store.messageById(threadId, messageId)?.card?.publish?.connect?.botId;
  }

  /** Netlify is connected and working: the card says so. False when there is no such card. */
  markConnected(threadId: string, messageId: string): boolean {
    const { store } = this.options;
    const current = store.messageById(threadId, messageId);
    const publish = current?.card?.publish;
    if (!current?.card || publish?.action !== "connect" || publish.connect?.state === "connected" || current.card.answered === "Connected") return false;
    // A restored connection card keeps its immutable historical action. Only
    // its displayed outcome changes; connecting never reopens an approval.
    store.patchMessage(threadId, messageId, { card: { ...current.card, answered: "Connected", subtitle: "Netlify is connected." } });
    return true;
  }

  private async exclusive<T>(actor: PublishActor, run: () => Promise<T>): Promise<T> {
    if (this.busy.has(actor.botId) && !serviceOwnerNoLimits(actor.authority)) throw new PublishError("cancelled", "A publish for this bot is already in progress. Wait for it to finish.");
    this.busy.set(actor.botId, (this.busy.get(actor.botId) ?? 0) + 1);
    try { return await run(); } finally {
      const remaining = (this.busy.get(actor.botId) ?? 1) - 1;
      if (remaining) this.busy.set(actor.botId, remaining); else this.busy.delete(actor.botId);
    }
  }

  private settled(answer: Answer, what: "publish" | "take-down") {
    if (answer === "allow") return;
    if (answer === "deny") throw new PublishError("declined", `The owner chose not to ${what === "publish" ? "publish" : "take it down"}. Nothing was changed.`);
    throw new PublishError("cancelled", "This turn ended before the owner answered. Nothing was changed.");
  }

  pendingApprovals() { return serviceQueue('publish').pendingApprovals(); }
  approvalQueue() { return serviceQueue('publish'); }
  private async approve(actor: PublishActor, card: { title: string; subtitle: string; held: string; data: PublishCardData; pushBody: string }): Promise<{ answer: Answer; messageId: string }> {
    const requestId=`publish-${randomUUID()}`; let messageId='';
    actor.assertActive();
    const result=await waitForProducerApproval(serviceQueue('publish'),{
      authority:actor.authority,ref:requestId,tool:card.data.action==='take-down'?'take_down_site':'publish_site',input:card.data,
      action:{requestId,tool:'publish_site',kind:'publish',publish:{...card.data,opId:requestId},held:card.held,pushBody:card.pushBody,options:['Allow','Deny']},
      view:{title:card.title,subtitle:card.subtitle},base:producerBase(true),
    },{signal:actor.signal,presented:(_item,id)=>{messageId=id;this.options.waiting(actor.threadId,true,requestId,id,actor.botId,actor.generation);}});
    this.options.waiting(actor.threadId,false,requestId,undefined,actor.botId,actor.generation);
    return {answer:result==='cancelled'?'gone':result,messageId};
  }
  resolve(threadId:string,requestId:string,behavior:'allow'|'deny'|'answer'):'allowed-once'|'rejected'|'unavailable'|null {
    if(!requestId.startsWith('publish-'))return null;
    return answerProducerRequestSync(serviceQueue('publish'),threadId,requestId,behavior)?behavior==='allow'?'allowed-once':'rejected':'unavailable';
  }
  cancelThread(threadId:string) {
    for(const item of this.pendingApprovals())if(readApproval(item.approvalId)?.threadId===threadId)void serviceQueue('publish').stop(item.approvalId);
  }

}
