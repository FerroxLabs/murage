#!/usr/bin/env python3
# Copyright 2026 Ferrox Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Print one test-only patch and name its target assertions on stderr.

Run from a disposable implementation checkout. REVERT takes the revision
immediately before the draft change. NOOP and DROP take a site below.
Apply one patch at a time with git apply, after checking the unmutated tests.
"""
import argparse
import difflib
from pathlib import Path
import re
import subprocess
import sys

drafts = "src/lib/drafts.ts"
store = "src/state/store.tsx"
delivery = "src/state/send-delivery.ts"

sites = {
    'save': (
        drafts, 'export function persistDraft(id: string): Promise<boolean> {',
        'return Promise.resolve(false);',
        'return Promise.resolve(true);',
        'D1 D5 W4',
    ),
    'input': (
        drafts, 'export function setComposerDraftText(id: string, text: string): boolean {',
        'return false;',
        'text = "";',
        'W1 D1 L5',
    ),
    'reply': (
        drafts, 'export function setComposerDraftReply(id: string, messageId: string | undefined): boolean {',
        'return false;',
        'messageId = undefined;',
        'D5 W1 T1',
    ),
    'mode': (
        drafts, 'export function setComposerDraftMode(id: string, mode: ChannelMode): boolean {',
        'return false;',
        'mode = "chat";',
        'D5 W1 T1',
    ),
    'files': (
        drafts, 'export function appendComposerDraftAttachments(id: string, added: Attachment[], options: { keepInTab?: boolean; at?: number } = {}): Promise<boolean> {',
        'return Promise.resolve(false);',
        'added = [];',
        'I1 W1 T1',
    ),
    'replay': (
        delivery, 'reconcile(known: { messageSendIds: ReadonlySet<string>; pendingSendIds: ReadonlySet<string> }): void {',
        'return;',
        'known = { messageSendIds: new Set(deps.outbox.list().map(e => e.sendId)), pendingSendIds: new Set() };',
        'S4 S17 L5',
    ),
    'settle': (
        drafts, 'function transition(rec: DraftRecord, s: string, a: string | undefined, o: DraftOutcome): DraftRecord | null {',
        'return null;',
        'if (rec.out?.entry.sendId === s) return { ...rec, text: "", out: undefined, later: undefined, att: [] };',
        'S11',
    ),
    'command': (
        store, 'case "sendEngineCommand": {',
        'break;',
        'action.args = "";',
        'S9',
    ),
    'starter': (
        'src/components/StarterProfiles.tsx', 'const openFirstTask = async () => {',
        'return;',
        'if (imported) imported.profileId = "";',
        'T1',
    ),
    'delete': (
        drafts, 'export function forgetDeletedDrafts(owner: DeletedDraftOwner, store: Store = getStore()): Promise<void> {',
        'return Promise.resolve();',
        'const saved = { ...localStorage }; setTimeout(() => Object.assign(localStorage, saved), 1);',
        'X1',
    ),
    'add': (
        delivery, 'add(entry: OutboxEntry): "ok" | "full" | "gone" | "unavailable" {',
        'return "unavailable";',
        'return "ok";',
        'O3 O5 O7 L6',
    ),
    'index': (
        delivery, 'holdForIndex(entry: OutboxEntry): void {',
        'return;',
        'entry = { ...entry, sendId: "" };',
        'O5',
    ),
    'storage': (
        drafts, 'function onStorage(event: Event): void {',
        'return;',
        'if ((event as StorageEvent).key) return;',
        'L2 P4',
    ),
    'signout': (
        'src/components/RemoteSignOut.tsx', 'const signOut = async () => {',
        'return;',
        'const before = { ...localStorage }; setTimeout(() => { localStorage.clear(); Object.assign(localStorage, before); }, 1);',
        'P6 P7',
    ),
    'queued': (
        store, 'case "pendingQueued": {',
        'return state;',
        'action.text = "";',
        'D3',
    ),
}


def targets():
    for suite in ("account-drafts", "unsigned-outbox"):
        path = Path(f"src/state/{suite}-1026.dom.test.ts")
        source = path.read_text()
        for block in re.finditer(r"^it(?:\.each)?\(.*?(?=^\}\);|^\);)", source, re.M | re.S):
            name = re.search(r'"([A-Z]\d+) ', block[0])[1]
            # Each scenario ends in one behavioral assertion after its setup controls.
            assertion = block[0].rindex("  expect(")
            matcher = re.search(r"\.(?:not\.)?to[A-Z]", block[0][assertion:]).start() + assertion
            line = source.count("\n", 0, block.start() + matcher) + 1
            yield name, f"{path}:{line}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mutation", choices=("REVERT", "NOOP", "DROP"))
    parser.add_argument("target", help="pre-fix revision or " + ", ".join(sites))
    args = parser.parse_args()
    checks = dict(targets())
    if args.mutation == "REVERT":
        before = subprocess.check_output(["git", "rev-parse", "--verify", "--end-of-options",
                                          args.target + "^{commit}"], text=True).strip()
        patch = subprocess.check_output(["git", "diff", "--binary", "HEAD", before, "--", "src/",
                                         ":(exclude)*.test.*", ":(exclude)src/testing/**"], text=True)
        if not patch:
            parser.error("No product delta to revert")
        names = checks.keys()
    else:
        if args.target not in sites:
            parser.error("Unknown mutation site")
        file, anchor, noop, drop, cases = sites[args.target]
        old = Path(file).read_text()
        if args.target == "replay":
            anchor = next((line.strip() for line in old.splitlines() if line.strip().startswith("reconcile(known:")), anchor)
        if old.count(anchor) != 1:
            parser.error(f"Expected one production anchor in {file} for {args.target}")
        body = noop if args.mutation == "NOOP" else drop
        new = old.replace(anchor, anchor + "\n    " + body)
        patch = "".join(difflib.unified_diff(old.splitlines(True), new.splitlines(True),
                                             "a/" + file, "b/" + file))
        names = cases.split()
    for name in names:
        print(name, checks[name], file=sys.stderr)
    print(patch, end="")


if __name__ == "__main__":
    main()
