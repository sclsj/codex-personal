"use strict";
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { homedir } = require("node:os");
const { promisify, isDeepStrictEqual } = require("node:util");
const exec = promisify(require("node:child_process").execFile);
const channel = "personal-codex:chat-profiles";
const thread = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function privateText(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o077) || s.size > 131072) throw Error();
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

function profiles(config) {
  const entries = [];
  for (const name of ["personal","business"]) {
    if (config[name]) entries.push({ name, account: config[name], user: config.owner });
  }
  for (const p of config.additional_business ?? []) {
    if (typeof p.name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(p.name) ||
        ["personal","business","threads"].includes(p.name)) throw Error();
    entries.push({ name: p.name, account: p.account, user: p.user });
  }
  const names = new Set(entries.map(p => p.name));
  if (entries.length !== names.size || !names.has(config.default) ||
      typeof config.enabled !== "boolean" || !(config.auto_select ?? []).every(n => names.has(n))) throw Error();
  const seen = new Set();
  for (const { account, user } of entries) {
    const key = JSON.stringify([account,user]);
    if (![account,user].every(x => typeof x === "string" && /^[A-Za-z0-9_-]{1,180}$/.test(x)) || seen.has(key)) throw Error();
    seen.add(key);
  }
  return entries;
}

function usage(payload, profile, now = Date.now()) {
  if (payload.account_id !== profile.account || payload.user_id !== profile.user ||
      !(profile.name === "personal" ? ["plus"] : ["business","team"]).includes(payload.plan_type)) return null;
  const result = [];
  for (const w of [payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window]) {
    if (!w) continue;
    if (!Number.isFinite(w.used_percent) || w.used_percent < 0 ||
        !Number.isSafeInteger(w.limit_window_seconds) || w.limit_window_seconds <= 0 ||
        !Number.isSafeInteger(w.reset_at) || w.reset_at * 1000 <= now) return null;
    result.push({ minutes: w.limit_window_seconds / 60, remaining: Math.max(0, 100 - Math.ceil(w.used_percent)), reset: w.reset_at });
  }
  return result.length ? result : null;
}

// The daemon owns refresh. Only read the current bearer for a fixed-origin,
// cookie-free request. No redirects, raw responses or secrets over IPC.
async function readUsage(home, config, p) {
  const dir = config.owner_profile === p.name ? home : path.join(home, "chat-workspaces", p.name);
  const auth = JSON.parse(await privateText(path.join(dir, "auth.json")));
  const token = auth.personal_access_token ?? auth.tokens?.access_token;
  if (typeof token !== "string" || !token || (auth.tokens && auth.tokens.account_id !== p.account)) throw Error();
  return new Promise((resolve, reject) => {
    const req = https.get("https://chatgpt.com/backend-api/wham/usage", {
      headers: { Authorization: "Bearer " + token, "ChatGPT-Account-Id": p.account, Accept: "application/json" },
      rejectUnauthorized: true, signal: AbortSignal.timeout(9000), agent: false
    }, res => {
      res.on("error", reject);
      if (res.statusCode !== 200) { res.destroy(); return reject(Error()); }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", part => {
        body += part;
        if (body.length > 262144) res.destroy(Error());
      });
      res.on("end", () => {
        try { resolve(usage(JSON.parse(body), p)); } catch { reject(Error()); }
      });
    });
    req.on("error", reject);
  });
}

function bridge(home, confirm, run, fetchUsage = readUsage) {
  const file = path.join(home, "chat-workspaces.json");
  const busy = new Set();
  const readings = new Map();
  const cli = run ?? (async args => (await exec(path.join(home, "packages/app-server-daemon/current/bin/codex"),
    ["app-server", ...args], { cwd: home, env: { ...process.env, CODEX_HOME: home }, timeout: 45000, maxBuffer: 65536 })).stdout.trim());
  return async function handle(sender, action, id, from, to) {
    try {
      const raw = await privateText(file);
      const config = JSON.parse(raw);
      const items = profiles(config);
      const names = items.map(p => p.name);
      const status = { enabled: config.enabled, names, automatic: !!config.auto_select?.length, fallback: config.default };
      if (action === "status" && (!config.enabled || id === null)) return status;
      if (action === "usage") {
        const values = await Promise.all(items.map(async p => {
          const key = JSON.stringify([p,config.owner_profile]);
          let cached = readings.get(key);
          if (!cached || cached.until <= Date.now()) {
            cached = { until: Date.now() + 30000, value: fetchUsage(home, config, p).catch(() => null) };
            readings.set(key, cached);
          }
          const windows = await cached.value;
          return [p.name, windows?.every(w => w.reset * 1000 > Date.now()) ? windows : null];
        }));
        if (await privateText(file) !== raw) throw Error();
        return Object.fromEntries(values);
      }
      if (action === "enable" && !config.enabled && !busy.has("enable")) {
        busy.add("enable");
        try {
          if (!await confirm(sender, { names, automatic: status.automatic, fallback: status.fallback })) return { cancelled: true };
          // Validate the exact staged identities, including same-org members.
          const preview = JSON.parse(await cli(["workspaces", ...(config.owner_profile ? ["--current-owner"] : []),
            ...(status.automatic ? ["--auto-select"] : []), "--setup", ...(config.additional_business ?? []).map(p => p.name)]));
          if (!isDeepStrictEqual(profiles(preview), items) || preview.owner !== config.owner ||
              preview.owner_profile !== config.owner_profile || await privateText(file) !== raw) throw Error();
          const tmp = file + "." + require("node:crypto").randomUUID();
          try {
            await fs.writeFile(tmp, JSON.stringify({ ...config, enabled: true }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
            if (await privateText(file) !== raw) throw Error();
            await fs.rename(tmp, file);
          } finally { await fs.unlink(tmp).catch(() => {}); }
          return { enabled: true };
        } finally { busy.delete("enable"); }
      }
      if (!config.enabled || typeof id !== "string" || !thread.test(id)) throw Error();
      const read = () => cli(["workspace", id]);
      if (action === "status") {
        const current = await read().catch(() => null);
        return { ...status, current: names.includes(current) ? current : null };
      }
      if (action !== "move" || !names.includes(from) || !names.includes(to) || busy.has(id)) throw Error();
      busy.add(id);
      try {
        if (await read() !== from || await privateText(file) !== raw) return { stale: true };
        if (!await confirm(sender, { id, from, to })) return { cancelled: true };
        if (await read() !== from || await privateText(file) !== raw) return { stale: true };
        const current = await cli(["workspace", id, to]);
        if (current !== to) throw Error();
        return { current };
      } finally { busy.delete(id); }
    } catch { return { unavailable: true }; }
  };
}

function trusted(event, session) {
  try {
    const frame = event.senderFrame;
    const url = new URL(frame.url);
    return frame === event.sender.mainFrame && event.sender.session === session &&
      url.protocol === "app:" && url.host === "-" && !url.username && !url.password;
  } catch { return false; }
}

function install({ app, session, ipcMain, dialog }) {
  const home = path.join(homedir(), ".codex");
  if (process.env.CODEX_DESKTOP_PROFILE !== "personal" || process.env.CODEX_HOME !== home) return;
  const start = () => {
    const target = session.defaultSession;
    const handle = bridge(home, async (sender, op) => {
      if (sender.isDestroyed() || !sender.isFocused()) return false;
      const move = !!op.id;
      const result = await dialog.showMessageBox({
        type: "question", buttons: ["Cancel", move ? "Switch this chat" : "Enable profiles"],
        defaultId: 0, cancelId: 0, noLink: true,
        message: move ? `Move this chat from ${op.from} to ${op.to}?` : "Enable per-chat accounts?",
        detail: move ? `Chat ${op.id.slice(-8)} and its agents will use ${op.to}. Its organization may receive previous messages and tool results. A quota wait may resume immediately.`
          : `Accounts: ${op.names.join(", ")}. New local chats use ${op.automatic ? "the lowest verified usage" : op.fallback} by default. This disables global workspace switching, including Plus if it is absent here. Already loaded chats keep their shared login until unloaded.`
      });
      return result.response === 1 && !sender.isDestroyed();
    });
    ipcMain.handle(channel, (event, ...args) => trusted(event, target) ? handle(event.sender, ...args) : { unavailable: true });
    target.registerPreloadScript({ type: "frame", filePath: path.join(__dirname, "chat-profiles-preload.cjs") });
  };
  const safe = () => { try { start(); } catch { console.warn("Per-chat accounts unavailable"); } };
  if (app.isReady()) safe(); else app.once("ready", safe);
}

module.exports = { install, bridge, profiles, usage, trusted };
