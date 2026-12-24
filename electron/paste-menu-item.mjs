/**
 * Chromium can report canPaste=false for macOS image/file clipboard data.
 * Electron 45 removed availableFormats/readImage: clipboard.read() resolves to
 * W3C ClipboardItems, and copied files appear as "text/uri-list" on every OS.
 */
export async function pasteMenuItem(params, clipboard, webContents) {
  let attachment = false;
  if (params.isEditable && !params.editFlags.canPaste) {
    try {
      const items = await clipboard.read();
      attachment = items.some((item) => Array.isArray(item?.types) && item.types.some((type) =>
        type === "text/uri-list" || (typeof type === "string" && type.startsWith("image/"))));
    } catch {
      // Unavailable clipboard access must not enable an otherwise disabled item.
    }
  }
  return {
    label: "Paste",
    enabled: Boolean(params.isEditable && (params.editFlags.canPaste || attachment)),
    ...(attachment ? { click: () => webContents.paste() } : { role: "paste" }),
  };
}
