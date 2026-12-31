// SPDX-License-Identifier: AGPL-3.0-or-later
import { type FocusEvent, createContext, useContext, useLayoutEffect, useState } from "react";

// Leaving can focus the navigation or the discard question before the click reaches the frame.
export function saveOnSettingsBlur(save: () => void) {
  return (event: FocusEvent<HTMLInputElement>) => {
    const frame = event.currentTarget.closest("[data-settings-frame] [data-settings-page-body]");
    const next = event.relatedTarget;
    if (!frame || (next instanceof Element && frame.contains(next) && !next.closest("[data-settings-ask-line]"))) save();
  };
}

/** Run a chat action only after Settings has let go of its drafts and the chat is mounted. */
export const SettingsChat = createContext<((operation: () => void) => void) | null>(null);

// A mounted editor can protect local values (including credentials) without copying them into the shared text store.
// Outside Settings, the same checks belong to the view that a switch to chat would replace.
export const FrameDrafts = createContext(new Set<() => boolean>());

// Reload and Back consult the same editors, only while the frame is open.
let activeFrame: Set<() => boolean> | null = null;

export function useFrameDrafts(framed: boolean) {
  const [checks] = useState(() => new Set<() => boolean>());
  useLayoutEffect(() => {
    if (!framed) return;
    activeFrame = checks;
    return () => { if (activeFrame === checks) activeFrame = null; };
  }, [framed, checks]);
  return checks;
}

export function hasSettingsDrafts() {
  return activeFrame !== null && (settingsDrafts.anyUnsaved() || [...activeFrame].some(check => check()));
}

export function useFrameDraft(dirty: boolean | (() => boolean)) {
  const checks = useContext(FrameDrafts);
  useLayoutEffect(() => {
    if (!dirty) return;
    const check = typeof dirty === "function" ? dirty : () => true;
    checks.add(check);
    return () => { checks.delete(check); };
  }, [checks, dirty]);
}

/** Unsaved words in the app settings editors (house rules, About me), kept for the life of the window rather than of the editor.
 *  The settings window unmounts an editor whenever its page changes or a search replaces the page, and the person's typing used to go with
 *  it. An entry exists only while its words differ from the saved ones; `recall` hands them back only if the saved text is still the text
 *  they were written against, so a rule changed elsewhere in the meantime is never overwritten by an old draft. */
export function createSettingsDraftStore() {
  const entries = new Map<string, { draft: string; saved: string }>();
  return {
    /** Keep `draft` for `key`, or forget the key when there is nothing unsaved. */
    remember(key: string, draft: string, saved: string): void {
      if (draft === saved) entries.delete(key);
      else entries.set(key, { draft, saved });
    },
    /** The unsaved words for `key`, when they were written against exactly this saved text. */
    recall(key: string, saved: string): string | null {
      const entry = entries.get(key);
      return entry && entry.saved === saved ? entry.draft : null;
    },
    forget(key: string): void { entries.delete(key); },
    anyUnsaved(): boolean { return entries.size > 0; },
    clear(): void { entries.clear(); },
  };
}

export const settingsDrafts = createSettingsDraftStore();

/** The question asked before settings close with unsaved words. */
export const DISCARD_SETTINGS_CHANGES = "Discard unsaved changes and close settings?";
