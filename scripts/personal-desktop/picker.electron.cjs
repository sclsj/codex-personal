"use strict";
// GitHub runner only. Use a real sandboxed Electron main frame and the
// session preload against a temporary home with synthetic profiles.
const { app, BrowserWindow, protocol } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const home = path.join(require("node:os").homedir(), ".codex");
if (process.env.GITHUB_ACTIONS !== "true" || !home.startsWith(process.env.RUNNER_TEMP + "/")) throw Error("Requires isolated Actions home");
process.env.CODEX_HOME = home;
process.env.CODEX_DESKTOP_PROFILE = "personal";
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home,"chat-workspaces.json"), JSON.stringify({
  enabled: false, default: "business", owner: "owner", business: "workspace", owner_profile: "business",
  additional_business: [{ name: "studio", user: "other", account: "workspace" }]
}), { mode: 0o600, flag: "wx" });
protocol.registerSchemesAsPrivileged([{scheme:"app",privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
const { install } = require("./chat-profiles.cjs");
app.whenReady().then(async () => {
  install(require("electron"));
  protocol.handle("app", () => new Response("<!doctype html><title>Local chat</title>", { headers: { "Content-Type": "text/html" } }));
  const win = new BrowserWindow({show:false, webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false}});
  win.webContents.on("preload-error", (_event, _file, error) => console.error(error));
  await win.loadURL("app://-/index.html");
  const data = await win.webContents.executeJavaScript('window.personalChatAccounts.status(null)');
  assert.deepEqual(data, { enabled:false,names:["business","studio"],automatic:false,fallback:"business" });
  await win.loadURL("app://other/index.html");
  assert.equal(await win.webContents.executeJavaScript('typeof window.personalChatAccounts'), "undefined");
  console.log("PASS sandboxed preload, scoped IPC and neutral status");
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
