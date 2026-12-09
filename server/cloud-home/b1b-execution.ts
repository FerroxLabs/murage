// SPDX-License-Identifier: AGPL-3.0-or-later
import { cloudHomeCopy } from "./copy.ts";
import type { DatabaseSync } from "node:sqlite";
import { isReadOnly } from "../read-only-state.ts";
/** Persistence precedes quiescing so a restart cannot resume stopped work. */
export class HomeExecutionGate {
  private readonly db: DatabaseSync;
  private readonly authority: () => boolean;
  /** Safe mode (self-service, until the next start): channels stay held, schedules and the owner's add-ons stay off. */
  readonly safeMode: boolean;
  constructor(db: DatabaseSync, authority: () => boolean = () => false, safeMode = false) {this.db=db;this.authority=authority;this.safeMode=safeMode;}
  holdChannels(): void {for(const channel of ["telegram","slack","discord","signal"])this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES (?, '1')").run(`recovery-channel:${channel}`);}
  channelHeld(channel: "telegram"|"slack"|"discord"|"signal"): boolean {return this.safeMode || Boolean(this.db.prepare("SELECT 1 FROM cloud_meta WHERE key=?").get(`recovery-channel:${channel}`));}
  channelsOpen(channel: "telegram"|"slack"|"discord"|"signal"): boolean {return this.open() && !this.channelHeld(channel);}
  releaseChannel(channel: "telegram"|"slack"|"discord"|"signal"): void {this.db.prepare("DELETE FROM cloud_meta WHERE key=?").run(`recovery-channel:${channel}`);}
  explicitHeld(): boolean {return Boolean(this.db.prepare("SELECT 1 FROM cloud_meta WHERE key='execution-hold'").get());}
  /** A read-only (full-disk) start cannot persist its lease hold, so the hold lives in this process: open() stays false and nothing restores. */
  private readOnlyLease = false;
  leaseHeld(): boolean {return this.readOnlyLease || Boolean(this.db.prepare("SELECT 1 FROM cloud_meta WHERE key='lease-hold'").get());}
  open(): boolean { return this.authority() && !this.explicitHeld() && !this.leaseHeld(); }
  leasePriorAutomationPause(): boolean {return (this.db.prepare("SELECT value FROM cloud_meta WHERE key='lease-previous-pause'").get() as {value:string}|undefined)?.value === "1";}
  holdLease(automationsPaused: boolean): void {
    // MAIN-RULING 2026-12-06T22:45:00Z (1): held in-process, no write; leaseHeld() is true, so every B1b caller sees the home paused
    if(isReadOnly()){this.readOnlyLease=true;return;}
    if(!this.leaseHeld()){this.clearOrphanOwnerPause();this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES ('lease-previous-pause',?)").run((this.explicitHeld()?this.priorAutomationPause():automationsPaused)?"1":"0");}
    this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES ('lease-hold','1')").run();
  }
  /** One statement removes the lease and, when no explicit hold remains, the owner's choice with it, so a crash cannot leave the choice behind with no hold. */
  releaseLease(): void {this.db.prepare("DELETE FROM cloud_meta WHERE key IN ('lease-hold','lease-previous-pause') OR (key='owner-pause-during-hold' AND NOT EXISTS (SELECT 1 FROM cloud_meta WHERE key='execution-hold'))").run();this.readOnlyLease=false;}
  /** The owner's later choice wins: a pause change made while a hold is active is kept, and resume restores the snapshot only when there is none. */
  recordOwnerPause(paused: boolean): void {if(this.explicitHeld()||this.leaseHeld())this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES ('owner-pause-during-hold',?)").run(paused?"1":"0");}
  pauseToRestore(snapshot: boolean): boolean {const row=this.db.prepare("SELECT value FROM cloud_meta WHERE key='owner-pause-during-hold'").get() as {value:string}|undefined;return row?row.value==="1":snapshot;}
  /** A choice found with no hold at all (left by an older two-step cleanup) never carries into a new hold. */
  private clearOrphanOwnerPause(): void {this.db.prepare("DELETE FROM cloud_meta WHERE key='owner-pause-during-hold' AND NOT EXISTS (SELECT 1 FROM cloud_meta WHERE key IN ('execution-hold','lease-hold'))").run();}
  priorAutomationPause(): boolean {return (this.db.prepare("SELECT value FROM cloud_meta WHERE key='execution-previous-pause'").get() as {value:string}|undefined)?.value === "1";}
  hold(reason: "stop" | "drain" | "recovery" | "suspend", automationsPaused = false): void {
    if(!this.explicitHeld()){this.clearOrphanOwnerPause();this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES ('execution-previous-pause',?)").run((this.leaseHeld()?this.leasePriorAutomationPause():automationsPaused) ? "1" : "0");}
    this.db.prepare("INSERT OR REPLACE INTO cloud_meta VALUES ('execution-hold',?)").run(reason);
  }
  /** One statement removes the explicit hold and, when no lease remains, the owner's choice with it (see releaseLease). */
  resume(): void { this.db.prepare("DELETE FROM cloud_meta WHERE key IN ('execution-hold','execution-previous-pause') OR (key='owner-pause-during-hold' AND NOT EXISTS (SELECT 1 FROM cloud_meta WHERE key='lease-hold'))").run(); }
  requireOpen(): void { if(!this.open()) throw Object.assign(new Error(cloudHomeCopy.homePaused),{status:403}); }
}
