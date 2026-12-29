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
  if (entries.length !== names.size || !names.has(config.default) || (config.owner_profile && !names.has(config.owner_profile)) ||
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

// Separate the picker's display values from permission to use another profile's included allowance.
function reading(payload, profile, now = Date.now()) {
  const windows = usage(payload, profile, now);
  if (!windows) return null;
  const limits = payload.rate_limit;
  const spend = payload.spend_control;
  const available = limits.allowed === true && limits.limit_reached !== true && !payload.rate_limit_reached_type &&
    spend?.reached !== true && (spend?.individual_limit == null || spend.individual_limit.remaining_percent > 0) &&
    [limits.primary_window, limits.secondary_window].every(w => !w || w.used_percent < 100);
  const denied = limits.allowed === false || limits.limit_reached === true || !!payload.rate_limit_reached_type ||
    spend?.reached === true || spend?.individual_limit?.remaining_percent <= 0;
  const used = [limits.primary_window, limits.secondary_window].filter(Boolean).map(w => Math.trunc(w.used_percent)).sort((a,b) => b-a);
  return { windows, available, denied: denied || used[0] >= 100, score: [used[0], used[1] ?? 0] };
}

// Use the daemon's peak-window, second-window, configured-order comparison. Auto only moves a loaded chat on an explicit click.
function preferredProfile(names, entries, now = Date.now()) {
  const candidates = names.map(name => entries.find(entry => entry?.name === name)).filter(entry => entry?.available && entry.until > now);
  candidates.sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1]);
  return candidates[0]?.name ?? null;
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
        try { resolve(reading(JSON.parse(body), p)); } catch { reject(Error()); }
      });
    });
    req.on("error", reject);
  });
}

const autoFolder = home => path.join(home,"chat-workspaces","Auto assignments");
async function ensureAutoFolder(home) {
  const dir = autoFolder(home);
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid!==process.getuid() || stat.mode&0o077) throw Error("Invalid Auto directory");
  return dir;
}

// Coordinate desktop clicks with the managed daemon’s quota moves. Only one change may be outstanding per root.
async function changePermit(home,id) {
  const lock=path.join(await ensureAutoFolder(home),id+".busy");
  try { await fs.mkdir(lock,{mode:0o700}); }
  catch (e) {
    if (e.code!=="EEXIST" || Date.now()-(await fs.lstat(lock)).mtimeMs<180000) return null;
    await fs.rmdir(lock);
    await fs.mkdir(lock,{mode:0o700});
  }
  return () => fs.rmdir(lock).catch(()=>{});
}

function bridge(home, confirm, run, fetchUsage = readUsage) {
  const file = path.join(home, "chat-workspaces.json");
  const busy = new Set();
  const readings = new Map();
  const inspecting = new Map();
  let preparing = false, nextPrepare = 0;
  const cli = run ?? (async args => (await exec(path.join(home, "packages/app-server-daemon/current/bin/codex"),
    ["app-server", ...args], { cwd: home, env: { ...process.env, CODEX_HOME: home }, timeout: 45000, maxBuffer: 65536 })).stdout.trim());
  // Status and quota effects often run together. Only share an in-flight read, never an old assignment.
  const inspect = id => {
    if (!inspecting.has(id)) {
      const request = Promise.resolve().then(() => cli(["workspace", id])).finally(() => {
        if (inspecting.get(id) === request) inspecting.delete(id);
      });
      inspecting.set(id, request);
    }
    return inspecting.get(id);
  };
  return async function handle(sender, action, id, from, to) {
    try {
      const raw = await privateText(file);
      const config = JSON.parse(raw);
      const items = profiles(config);
      const names = items.map(p => p.name);
      async function savedProfile() {
        // The private pin is a display hint while a chat opens. Only the live daemon can authorize a move.
        try {
          const pin = JSON.parse(await privateText(path.join(home,"chat-workspaces","threads",id+".json")));
          const p = items.find(p=>p.name===pin.workspace);
          if (!p || p.account!==pin.account || p.user!==pin.user || !!pin.use_owner!==(config.owner_profile===p.name)) return null;
          if ((pin.owner??null) !== (["personal","business"].includes(p.name)?null:config.owner)) return null;
          return p.name;
        } catch { return null; }
      }
      const status = { enabled: config.enabled, names, automatic: !!config.auto_select?.length, fallback: config.default };
      if (action === "status" && (!config.enabled || id === null)) return status;
      if (action === "prepare") {
        if (!config.enabled || !status.automatic || id !== null || preparing || Date.now() < nextPrepare) return false;
        // Never start the daemon or pass a prompt, account, directory, or thread ID.
        preparing = true;
        try {
          const native = JSON.parse(await privateText(path.join(home, "chat-workspaces", "Native settings.json")));
          if (!(native.usage_cache_seconds > 0 && native.verification_cache_seconds > 0)) return false;
          const started = Date.now();
          nextPrepare = started + 5000;
          const ready = await cli(["workspaces", "--prepare"]) === "true";
          if (ready) {
            const ttl = Math.min(60, native.usage_cache_seconds, native.verification_cache_seconds);
            // Legacy daemons reuse readings right up to expiry. New longer-lived
            // caches refresh proactively. Multiple windows share this deadline.
            nextPrepare = ttl <= 15 ? Date.now()+ttl*1000 : started+Math.max(5,ttl-10)*1000;
          }
          return ready;
        } catch { return false; }
        finally { preparing = false; }
      }
      // One request per account across windows, meters, dialogs and scoped quota.
      // Refresh a little early. A failed lookup cannot extend a proof past expiry.
      const getReading = async p => {
        const key = JSON.stringify([p,config.owner_profile,config.owner]);
        // A changed credential must not reuse the previous login's quota.
        const revision = async () => {
          if (fetchUsage !== readUsage) return null;
          const file = path.join(config.owner_profile===p.name ? home : path.join(home,"chat-workspaces",p.name),"auth.json");
          const stat = await fs.lstat(file,{bigint:true});
          if (!stat.isFile() || stat.uid!==BigInt(process.getuid()) || (stat.mode&0o077n)) throw Error();
          return [stat.dev,stat.ino,stat.mtimeNs,stat.ctimeNs].join("/");
        };
        const auth = await revision().catch(()=>false);
        if (auth===false) return null;
        let slot = readings.get(key);
        if (!slot || slot.auth!==auth) readings.set(key,slot={auth,retry:0});
        const now = Date.now();
        if (slot.value?.until > now+6000) return slot.value;
        if (!slot.pending && slot.retry <= now) {
          slot.pending = Promise.resolve().then(()=>fetchUsage(home,config,p)).catch(()=>null).then(value=>{
            const at = Date.now();
            const until = Math.min(at+60000,...(value?.windows??[]).map(w=>w.reset*1000));
            if (value?.windows?.length && until > at) {
              slot.value = {...value,until};
              slot.retry = Math.min(until,at+6000);
            } else slot.retry = at+8000;
          }).finally(()=>{slot.pending=null;});
        }
        await slot.pending;
        return slot.value?.until > Date.now() && await revision().catch(()=>false)===auth ? slot.value : null;
      };
      if (action === "usage") {
        const values = await Promise.all(items.map(async p => [p.name, (await getReading(p))?.windows ?? null]));
        if (await privateText(file) !== raw) throw Error();
        return Object.fromEntries(values);
      }
      const overview = async () => {
        const entries = await Promise.all(items.map(async p => ({ name: p.name, ...await getReading(p) })));
        if (await privateText(file) !== raw) throw Error();
        return { entries, best: preferredProfile(config.auto_select ?? [], entries), owner: config.owner_profile ?? null };
      };
      if (action === "meters" && config.enabled) return await overview();
      if (action === "quota") {
        // Only new drafts can specify a choice. An existing chat must be loaded and verified by the daemon.
        const fresh = id === null;
        if (!config.enabled || (!fresh && (typeof id !== "string" || !thread.test(id) || from != null || busy.has(id)))) return null;
        const current = fresh ? from : await inspect(id);
        if ((!fresh || current != null) && !names.includes(current)) return null;
        const candidates = current != null ? [current] : status.automatic ? config.auto_select : [config.default];
        const eligible = items.filter(p => p.name !== config.owner_profile && candidates.includes(p.name));
        if (!eligible.length) return null;
        const results = await Promise.all(eligible.map(p => getReading(p)));
        const until = Math.max(0, ...results.map(v => v?.available ? v.until : 0));
        if (until <= Date.now() || await privateText(file) !== raw || (!fresh && (busy.has(id) || await inspect(id) !== current))) return null;
        return { until };
      }
      if (action === "enable" && !config.enabled && !busy.has("enable")) {
        busy.add("enable");
        try {
          if (!await confirm(sender, { names, automatic: status.automatic, fallback: status.fallback })) return { cancelled: true };
          // Validate the exact staged identities, including same-org members.
          const preview = JSON.parse(await cli(["workspaces", ...(config.owner_profile ? ["--current-owner"] : []),
            ...(status.automatic ? ["--auto-select"] : []), "--setup",
            ...(config.owner_profile === "business" && config.personal ? ["personal"] : []),
            ...(config.additional_business ?? []).map(p => p.name)]));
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
      const read = () => inspect(id);
      const modePath=path.join(autoFolder(home),id+".json");
      // Bind opt-in to the exact owner and the list of approved users and workspaces. Never infer Auto from a manually assigned alias.
      const binding=require("node:crypto").createHash("sha256").update(JSON.stringify([config.owner,config.owner_profile,items,config.auto_select])).digest("hex");
      const follows = async name => {
        if (!status.automatic || !names.includes(name)) return false;
        try {
          const mode=JSON.parse(await privateText(modePath));
          return mode.thread===id && mode.binding===binding && mode.current===name;
        } catch { return false; }
      };
      async function setMode(name,auto) {
        if (!auto) {
          await fs.unlink(modePath).catch(e=>{if(e.code!=="ENOENT")throw e;});
          return;
        }
        const tmp=modePath+"."+require("node:crypto").randomUUID();
        try {
          await fs.writeFile(tmp,JSON.stringify({thread:id,binding,current:name})+"\n",{flag:"wx",mode:0o600});
          if (await privateText(file)!==raw) throw Error();
          await fs.rename(tmp,modePath);
        } finally { await fs.unlink(tmp).catch(()=>{}); }
      }
      if (action === "status") {
        const current = await read().catch(() => null);
        const saved=names.includes(current)?null:await savedProfile();
        return { ...status, current:names.includes(current)?current:null, saved, follow:await follows(current??saved) };
      }
      if (action==="startAuto" && status.automatic) {
        const release=await changePermit(home,id);
        if (!release) return {stale:true};
        try {
          const current=await savedProfile();
          if (!config.auto_select.includes(current)) return {stale:true};
          // Native Auto already persisted the exact policy and verified pin at start.
          if (await follows(current)) return {current,follow:true};
          if (await read()!==current) return {stale:true};
          await setMode(current,true);
          return {current,follow:true};
        } finally { await release(); }
      }
      const automatic = action === "move" && to === "@auto" && status.automatic;
      if (action!=="move" || !names.includes(from) || (!automatic && !names.includes(to)) || busy.has(id)) throw Error();
      busy.add(id);
      let release;
      try {
        const report=automatic ? await overview() : null;
        release=await changePermit(home,id);
        if (!release) return {stale:true};
        if (await read() !== from || await privateText(file) !== raw) return { stale: true };
        if (automatic) {
          to=preferredProfile(config.auto_select,report.entries);
          await setMode(from,true);
          if (!to) return {current:from,follow:true,noCapacity:true};
        }
        if (to===from) {
          if (!automatic) await setMode(from,false);
          return {current:from,follow:automatic,retained:true};
        }
        inspecting.delete(id);
        let current;
        try { current=await cli(["workspace",id,to]); }
        finally { inspecting.delete(id); }
        if (current!==to) throw Error();
        await setMode(current,automatic);
        return {current,follow:automatic};
      } finally { if (release) await release(); busy.delete(id); }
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
      const result = await dialog.showMessageBox({
        type: "question", buttons: ["Cancel", "Enable profiles"],
        defaultId: 0, cancelId: 0, noLink: true,
        message: "Enable per-chat accounts?",
        detail: `Accounts: ${op.names.join(", ")}. New local chats use ${op.automatic ? "the lowest verified usage" : op.fallback} by default. Switching a chat also moves its agents and may share previous messages and tool results with the selected account. Already loaded chats keep their shared login until unloaded.`
      });
      return result.response === 1 && !sender.isDestroyed();
    });
    ipcMain.handle(channel, (event, ...args) => trusted(event, target) ? handle(event.sender, ...args) : { unavailable: true });
    // The daemon may finish an automatic move while a different window is active.
    ensureAutoFolder(home).then(dir=>{
      let timer;
      const watcher=require("node:fs").watch(dir,(_event,file)=>{
        if (!file?.endsWith(".json")) return;
        clearTimeout(timer);
        timer=setTimeout(()=>{
          for (const view of require("electron").webContents.getAllWebContents()) {
            if (!view.isDestroyed() && view.session===target && view.getURL().startsWith("app://-/")) view.send(channel+":refresh");
          }
        },80);
      });
      watcher.on("error",()=>watcher.close());
      app.once("will-quit",()=>{ clearTimeout(timer);watcher.close(); });
    }).catch(()=>{});
    target.registerPreloadScript({ type: "frame", filePath: path.join(__dirname, "chat-profiles-preload.cjs") });
  };
  const safe = () => { try { start(); } catch { console.warn("Per-chat accounts unavailable"); } };
  if (app.isReady()) safe(); else app.once("ready", safe);
}

module.exports = { install, bridge, profiles, usage, reading, preferredProfile, trusted };
