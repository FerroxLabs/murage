import assert from "node:assert/strict";
import { test } from "node:test";
import { pasteMenuItem } from "./paste-menu-item.mjs";

// Electron 45 clipboard.read() resolves to ClipboardItems; each lists its MIME types.
async function fixture({ editable = true, canPaste = false, types = [] } = {}) {
  let calls = 0;
  const item = await pasteMenuItem(
    { isEditable: editable, editFlags: { canPaste } },
    { read: async () => (types.length ? [{ types }] : []) },
    { paste: () => { calls++; } },
  );
  return { item, calls: () => calls };
}

test("ordinary text retains native Paste role without reading clipboard", async () => {
  const item = await pasteMenuItem(
    { isEditable: true, editFlags: { canPaste: true } },
    { read: () => { throw new Error("must not read"); } },
    {},
  );
  assert.deepEqual(item, { label: "Paste", enabled: true, role: "paste" });
});

for (const type of ["image/png", "image/jpeg"]) {
  test(`native ${type} uses webContents.paste when Chromium disables Paste`, async () => {
    const f = await fixture({ types: [type] });
    assert.equal(f.item.enabled, true);
    assert.equal(f.item.role, undefined);
    f.item.click();
    assert.equal(f.calls(), 1);
  });
}

test("a copied file (text/uri-list) enables editable Paste", async () => {
  const f = await fixture({ types: ["text/uri-list"] });
  assert.equal(f.item.enabled, true);
  f.item.click();
  assert.equal(f.calls(), 1);
});

test("images cannot enable Paste outside an editable field", async () => {
  assert.equal((await fixture({ editable: false, types: ["image/png"] })).item.enabled, false);
  assert.equal((await fixture({ editable: false, canPaste: true })).item.enabled, false);
});

test("empty, unrelated, malformed and unreadable clipboards keep Paste disabled", async () => {
  assert.equal((await fixture()).item.enabled, false);
  assert.equal((await fixture({ types: ["text/plain", "text/html"] })).item.enabled, false);
  for (const read of [async () => { throw new Error("denied"); }, () => { throw new Error("denied"); }, async () => [{}], async () => [null]]) {
    const item = await pasteMenuItem({ isEditable: true, editFlags: { canPaste: false } }, { read }, {});
    assert.equal(item.enabled, false);
    assert.equal(item.role, "paste");
  }
});
