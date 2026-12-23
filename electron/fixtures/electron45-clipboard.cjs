"use strict";

// Electron 45 clipboard (1.0.24 bump; owner q1024-bumpelectron). Runs the production clipboard callers inside a real
// Electron process against the real `clipboard` module, which in 45 returns Promises, reads W3C ClipboardItems and no
// longer has availableFormats/readImage. Each result is one line: `RESULT <name> <json>`. Linux only, on Chromium's
// headless Ozone platform, so it never touches a person's clipboard or display.

const { app, clipboard, ClipboardItem } = require("electron");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");
const say = (name, value) => process.stdout.write(`RESULT ${name} ${JSON.stringify(value)}\n`);

async function main() {
  const { pasteMenuItem } = await import("../paste-menu-item.mjs");
  const { registerCloudHomeIpc } = await import("../cloud-home-ipc.mjs");
  const paste = async () => {
    const item = await pasteMenuItem({ isEditable: true, editFlags: { canPaste: false } }, clipboard, { paste() {} });
    return { enabled: item.enabled, role: item.role ?? null };
  };

  await clipboard.write([new ClipboardItem({ "text/uri-list": "file:///fixture/copied.png\r\n" })]);
  say("paste-file", await paste());
  await clipboard.write([new ClipboardItem({ "image/png": new Blob([PNG], { type: "image/png" }) })]);
  say("paste-image", await paste());
  await clipboard.writeText("plain words");
  say("paste-text", await paste());

  const handlers = new Map();
  const pasted = [];
  const client = { pasteDoorLink: async (text) => { pasted.push(text); return { homeId: "home-1" }; } };
  registerCloudHomeIpc({ handle: (channel, fn) => handlers.set(channel, fn) },
    { cloudHome: { client, senderHomeId: () => null }, getCpToken: () => "fixture-token", clipboard, active: () => true });
  await clipboard.writeText("murage://door?h=home-1&o=x#t=FIXTURE.TICKET");
  const reply = await handlers.get("cloud-home:connect-paste")({ sender: "fixture" }).catch((error) => ({ error: error.message }));
  say("connect-paste", { reply, pasted });
}

app.whenReady().then(main).then(
  () => {
    say("done", true);
    app.murageShutdownCause = "automatic";
    app.quit();
  },
  (error) => { say("fatal", String(error?.stack ?? error)); app.exit(1); },
);
