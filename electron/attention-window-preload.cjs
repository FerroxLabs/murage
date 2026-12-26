// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
const { contextBridge, ipcRenderer } = require("electron");

const subscribe = (channel, callback, unpack) => {
  if (typeof callback !== "function") return () => {};
  const listener = (_, value) => unpack ? callback(value === true) : callback();
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld("attentionWindow", {
  items: () => ipcRenderer.invoke("attention-window:items"),
  act: (token, action, text) => action === "reply"
    ? ipcRenderer.invoke("attention-window:act", token, action, text)
    : ipcRenderer.invoke("attention-window:act", token, action),
  open: token => ipcRenderer.invoke("attention-window:open", token),
  sendToChief: (text, sendId) => ipcRenderer.invoke("attention-window:send-to-chief", text, sendId),
  pauseAutomations: () => ipcRenderer.invoke("attention-window:pause-automations"),
  sendToPinned: (text, sendId) => ipcRenderer.invoke("attention-window:send-to-pinned", text, sendId),
  hideForAnHour: () => ipcRenderer.invoke("attention-window:hide-for-an-hour"),
  setExpanded: expanded => ipcRenderer.invoke("attention-window:set-expanded", expanded),
  fitHeight: height => ipcRenderer.invoke("attention-window:fit-height", height),
  resizeFloat: height => ipcRenderer.invoke("attention-window:resize-float", height),
  sendToFloatBot: (token, text, sendId) => ipcRenderer.invoke("attention-window:send-to-float-bot", token, text, sendId),
  onChange: cb => subscribe("attention-window:changed", cb, false),
  onPanelState: cb => subscribe("attention-window:panel", cb, true),
});
