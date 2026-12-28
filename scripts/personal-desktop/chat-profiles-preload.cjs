"use strict";
if (process.isMainFrame && location.protocol === "app:" && location.host === "-") {
  const { contextBridge, ipcRenderer } = require("electron");
  const invoke = (...args) => ipcRenderer.invoke("personal-codex:chat-profiles", ...args);
  contextBridge.exposeInMainWorld("personalChatAccounts", {
    status: id => invoke("status", id),
    usage: () => invoke("usage"),
    enable: () => invoke("enable"),
    move: (id, from, to) => invoke("move", id, from, to)
  });
}
