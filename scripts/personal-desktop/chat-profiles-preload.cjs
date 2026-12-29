"use strict";
if (process.isMainFrame && location.protocol === "app:" && location.host === "-") {
  const { contextBridge, ipcRenderer } = require("electron");
  const invoke = (...args) => ipcRenderer.invoke("personal-codex:chat-profiles", ...args);
  contextBridge.exposeInMainWorld("personalChatAccounts", {
    status: id => invoke("status", id),
    prepare: () => invoke("prepare", null),
    usage: () => invoke("usage"),
    meters: () => invoke("meters"),
    startAuto: id => invoke("startAuto", id),
    onChange: callback => {
      const refresh=()=>callback();
      ipcRenderer.on("personal-codex:chat-profiles:refresh",refresh);
      return ()=>ipcRenderer.removeListener("personal-codex:chat-profiles:refresh",refresh);
    },
    quota: (id, choice) => invoke("quota", id, choice),
    enable: () => invoke("enable"),
    move: (id, from, to) => invoke("move", id, from, to)
  });
}
