"use strict";

// These functions also run in the sandboxed renderer. No Node APIs or profile files.
function chatRoute(location) {
  const host = new URLSearchParams(location.search).get("hostId");
  if (host && host !== "local") return undefined;
  if (location.pathname === "/") return null;
  return /^\/local\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(location.pathname)?.[1];
}

function profileDraft(host, input, draft) {
  if (host !== "local" || !draft?.enabled || input.sideConversation || input.cloudEnvironment ||
      input.cloudThreadPrototype || input.ephemeral || (input.mode ?? "default") !== "default" ||
      (input.threadStartKind ?? "default") !== "default") return null;
  return draft;
}

function accountForStart(host, input, draft) {
  return profileDraft(host, input, draft)?.choice ?? null;
}

function applyChatAccount(start, name) {
  if (!name) return;
  if (start.method !== "thread/start" || start.request.ephemeral ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw Error("Choose a local chat account again.");
  const old = start.request.config?.chat_workspace;
  if (old != null && old !== name) throw Error("Conflicting chat account selections.");
  start.request = { ...start.request, config: { ...start.request.config, chat_workspace: name } };
}

// A split pane owns its own ID. Never infer that ID from the main pane URL.
function localProfileTarget(host, route, scope, conversation, remote) {
  if (host !== "local" || remote) return undefined;
  if (scope.kind === "local" && scope.placement === "side") {
    return conversation && chatRoute({pathname:"/local/"+conversation})===conversation ? conversation : undefined;
  }
  if (!route) return undefined;
  const id = chatRoute(route);
  if (id === null && scope.kind === "new" && conversation == null) return null;
  if (id && scope.kind === "local" && scope.placement !== "side" && id === conversation) return id;
  return undefined;
}

function quotaTarget(host, route, scope, conversation, remote, reasons) {
  return reasons?.split(",").includes("usage-limit") ? localProfileTarget(host,route,scope,conversation,remote) : undefined;
}

function useChatQuota(React, id) {
  const [proof, setProof] = React.useState(null);
  const api = globalThis.personalChatAccounts;
  React.useEffect(() => {
    if (id === undefined || !api?.quota) return;
    let generation = 0, timer, expiry, stopped = false;
    const refresh = async (invalidate = true) => {
      const seq = ++generation;
      clearTimeout(timer);
      if (invalidate) {
        clearTimeout(expiry);
        setProof(null);
      }
      if (document.hidden) return;
      const draft = globalThis.desktopChatDraft;
      if (id === null && (!draft?.enabled || !globalThis.desktopChatStartReady)) return;
      const choice = id === null ? draft.choice ?? null : null;
      const result = await api.quota(id, choice).catch(() => null);
      if (stopped || seq !== generation) return;
      const ttl = result?.until - Date.now();
      const valid = Number.isFinite(ttl) && ttl > 0 && ttl <= 60000;
      clearTimeout(expiry);
      setProof(valid ? { id, choice, until: result.until } : null);
      if (valid) expiry = setTimeout(() => setProof(null), ttl);
      // Refresh ahead of expiry so a normal usage poll doesn't replace an open model menu with the main login's locked picker.
      timer = setTimeout(() => refresh(false), valid ? ttl > 6000 ? ttl - 5500 : ttl + 10 : 5000);
    };
    const changed = () => refresh();
    const focus = () => refresh(false);
    refresh();
    window.addEventListener("desktop-accounts-changed", changed);
    window.addEventListener("desktop-accounts-refresh", focus);
    window.addEventListener("desktop-draft-ready", changed);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      window.removeEventListener("desktop-accounts-changed", changed);
      window.removeEventListener("desktop-accounts-refresh", focus);
      window.removeEventListener("desktop-draft-ready", changed);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [api, id]);
  return !!proof && proof.id === id && proof.until > Date.now() &&
    (id !== null || (globalThis.desktopChatDraft?.enabled && proof.choice === (globalThis.desktopChatDraft.choice ?? null)));
}

function chatPicker({ React, id, compact, fallback, api }) {
  const { createElement: h, useState, useEffect, useRef } = React;
  const [status, setStatus] = useState(null);
  const [limits, setLimits] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [choice, setChoice] = useState(null);
  const dialog = useRef(null), epoch = useRef(0);
  const fresh = id === null;
  const zh = /^zh/i.test(document.documentElement.lang || navigator.language);
  const tr = (en, cn) => zh ? cn : en;
  const failed = tr("Account unavailable. Reopen this chat and try again.", "账号不可用，请重新打开此对话后重试。");

  useEffect(() => {
    if (!api || id === undefined) return;
    let disposed = false, timer;
    const load = async () => {
      const seq = ++epoch.current;
      const next = await api.status(id).catch(() => null);
      if (disposed || seq !== epoch.current) return;
      if (!next?.names) { setNotice(failed); return; }
      setStatus(next);
      if (fresh) {
        const previous = window.desktopChatDraft;
        const selected = next.enabled && next.names.includes(previous?.choice) ? previous.choice : null;
        window.desktopChatDraft = { enabled: next.enabled, choice: selected, automatic:next.automatic };
        setChoice(selected);
        if (previous?.enabled !== next.enabled || previous?.choice !== selected) window.dispatchEvent(new Event("desktop-draft-ready"));
      }
    };
    const focus = () => { if (!document.hidden) load(); };
    load();
    // A newly opened chat may still be hydrating on the daemon.
    if (!fresh) timer = setTimeout(focus, 2500);
    window.addEventListener("focus", focus);
    window.addEventListener("desktop-accounts-changed", load);
    window.addEventListener("desktop-accounts-refresh", load);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("desktop-accounts-changed", load);
      window.removeEventListener("desktop-accounts-refresh", load);
    };
  }, [api, id]);
  useEffect(() => {
    if (!open) return;
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    let stopped = false;
    const refresh = () => api.usage().then(data => {
      if (!stopped) setLimits(data ?? {});
    }).catch(() => { if (!stopped) setLimits({}); });
    refresh();
    const timer = setInterval(refresh, 60000);
    return () => { stopped = true; clearInterval(timer); };
  }, [open, api]);

  if (!status || id === undefined) return fallback;
  const current = fresh ? choice : status.current;
  const automatic = status.automatic ? tr("Auto · lowest usage", "自动 · 用量最低") : status.fallback;
  const title = tr(fresh ? "New Codex chat" : "Chat account", fresh ? "新 Codex 对话" : "对话账号");
  const name = !status.enabled ? tr("Profiles", "多账号") : current || (fresh ? automatic : tr("Shared / offline", "共享或离线"));
  const label = title + " · " + name;
  const close = () => { dialog.current?.close(); setOpen(false); };
  const select = async target => {
    if (busy) return;
    if (status.enabled && fresh) {
      window.desktopChatDraft = { enabled: true, choice: target, automatic:status.automatic };
      setChoice(target);
      window.dispatchEvent(new Event(target === current ? "desktop-accounts-refresh" : "desktop-accounts-changed"));
      close();
      return;
    }
    setBusy(true);
    setNotice("");
    let unchanged = false;
    try {
      const result = status.enabled ? await api.move(id, current, target) : await api.enable();
      unchanged = !!result?.cancelled || (result?.current != null && result.current === current);
      if (result?.cancelled) return;
      if (result?.enabled || result?.current === target && target) {
        if (result.enabled) window.dispatchEvent(new Event("desktop-profiles-enabled"));
        if (result.current) setStatus({ ...status, current: result.current });
        close();
      } else setNotice(result?.stale ? tr("Account changed. Check your selection.", "账号已更改，请重新选择。") :
        status.enabled ? tr("Could not confirm the switch. Check the current account before retrying.", "无法确认切换结果，请先检查当前账号。") :
          tr("Verify the original login and profile setup before enabling.", "请先确认原登录账号及多账号配置。"));
    } catch { setNotice(failed); }
    finally { setBusy(false); window.dispatchEvent(new Event(unchanged ? "desktop-accounts-refresh" : "desktop-accounts-changed")); }
  };
  const button = { cursor: "pointer", borderRadius: 9, padding: "7px 10px", color: "inherit", background: "transparent" };
  const hint = { fontSize: 12, opacity: 0.72, lineHeight: 1.5 };
  const row = (alias, text, details, disabled) => {
    const selected = status.enabled && current === alias;
    return h("button", { key: alias ?? "@auto", type: "button", disabled: busy || disabled,
      "aria-pressed": selected, onClick: () => select(alias), className: "hover:bg-surface-hover",
      style: { ...button, display: "block", textAlign: "left", width: "100%", marginTop: 6,
        border: "1px solid " + (selected ? "currentColor" : "color-mix(in srgb,currentColor 16%,transparent)"),
        cursor: busy || disabled ? "default" : "pointer" } },
      h("div", { style: { fontWeight: 550, overflowWrap: "anywhere" } }, text, selected ? "  ✓" : ""),
      h("div", { style: hint }, details));
  };
  const meter = alias => {
    if (!limits) return tr("Checking usage…", "正在获取用量…");
    const windows = limits[alias];
    if (!Array.isArray(windows) || !windows.length) return tr("Usage unavailable", "用量暂不可用");
    return windows.map(w => {
      const period = w.minutes % 1440 === 0 ? w.minutes / 1440 + "d" : w.minutes % 60 === 0 ? w.minutes / 60 + "h" : w.minutes + "m";
      const reset = new Date(w.reset * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      return h("div", { key: period }, period + " · " + w.remaining + "% " + tr("left", "剩余") + " · " + tr("Resets ", "重置 ") + reset);
    });
  };
  const trigger = h("button", { type: "button", title: label, "aria-label": label, "aria-haspopup": "dialog",
    className: "hover:bg-surface-hover", style: { ...button, padding: "4px", width: compact ? 32 : "auto",
      maxWidth: compact ? 32 : 112, minWidth: 30, height: 32, overflow: "hidden", textOverflow: "ellipsis",
      whiteSpace: "nowrap", fontSize: 12, fontWeight: 550, background: "color-mix(in srgb,currentColor 8%,transparent)" },
    onClick: () => { setLimits(null); setNotice(""); setOpen(true); window.dispatchEvent(new Event("desktop-accounts-refresh")); } },
    compact ? (current ? current.slice(0, 2).toUpperCase() : status.enabled && fresh ? "A" : "⇄") : name + " ▾");
  return h(React.Fragment, null, !status.enabled && fallback, trigger,
    open && h("dialog", { ref: dialog, "aria-label": title, onClose: () => setOpen(false),
      onClick: e => { if (e.target === e.currentTarget && !busy) close(); },
      onCancel: e => { if (busy) e.preventDefault(); },
      style: { margin: "auto", padding: 0, color: "inherit", background: "var(--color-background-surface-primary, Canvas)",
        borderRadius: 18, width: "min(362px, 94vw)", maxHeight: "80vh", overflow: "auto",
        boxShadow: "0 12px 60px #0004", border: "1px solid color-mix(in srgb,currentColor 16%,transparent)" } },
    h("div", { style: { padding: 16 } },
      h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
        h("strong", null, title), h("button", { type: "button", style: button, disabled: busy, "aria-label": tr("Close", "关闭"), onClick: close }, "✕")),
      h("div", { style: hint }, !status.enabled ? tr("Global switching is on. These profiles are staged.", "当前为全局切换，以下账号尚未启用。") :
        fresh ? tr("Applies to the next local Codex chat in this window.", "仅用于此窗口中下一个本地 Codex 对话。") :
        current ? tr("Switching moves this chat and its agents. Other chats keep their accounts.", "切换仅影响此对话及其子代理。") :
        tr("No verified per-chat assignment. Reopen after the shared chat unloads, or start a new chat.", "尚未验证此对话的账号。请等对话卸载后重新打开，或新建对话。")),
      fresh && status.enabled && row(null, automatic, tr("Use the configured default", "使用已配置的默认设置"), false),
      ...status.names.map(alias => row(alias, alias, meter(alias), !status.enabled || !fresh && !current)),
      !status.enabled && h("button", { type: "button", disabled: busy, onClick: () => select(null),
        style: { ...button, width: "100%", marginTop: 12, background: "color-mix(in srgb,currentColor 12%,transparent)" } },
        tr("Enable per-chat accounts…", "启用分对话账号…")),
      h("div", { role: "status", style: { ...hint, marginTop: 6 } }, busy ? tr("Verifying…", "正在验证…") : notice))));
}

module.exports = { chatRoute, profileDraft, accountForStart, applyChatAccount, chatPicker, localProfileTarget, quotaTarget, useChatQuota };

// Both renderer chunks use one store for this window. A retained conversation cannot control the visible chat.
function accountControls(React) {
  if (globalThis.desktopAccountControls) return globalThis.desktopAccountControls;
  const h = React.createElement, api = globalThis.personalChatAccounts;
  const records = new Map();
  const zh = /^zh/i.test(document.documentElement.lang || navigator.language);
  const tr = (en, cn) => zh ? cn : en;
  const accent = "var(--color-text-accent,#438dfa)";
  const tint = "color-mix(in srgb,currentColor 7%,transparent)";
  const edge = "1px solid color-mix(in srgb,currentColor 12%,transparent)";
  const button = { color:"inherit", font:"inherit", fontSize:12, border:0, cursor:"pointer", padding:"5px 9px", borderRadius:8, background:"transparent", whiteSpace:"nowrap", lineHeight:"18px" };
  const muted = { fontSize:12, opacity:.72, lineHeight:1.45 };
  const styleKey = "personal.account-meter-style.v1";
  const styleSheet = document.createElement("style");
  styleSheet.textContent = `
    :is([data-profile-choice],[data-profile-meters] button,[data-profile-switcher] select,[data-profile-dialog] button) {
      transition:box-shadow 100ms ease,background-color 110ms ease,color 110ms ease;
    }
    :is([data-profile-choice],[data-profile-meters] button,[data-profile-switcher] select,[data-profile-dialog] button):enabled:hover {
      box-shadow:inset 0 0 0 60px color-mix(in srgb,currentColor 12%,transparent);
    }
    :is([data-profile-choice],[data-profile-meters] button,[data-profile-switcher] select,[data-profile-dialog] button):enabled:active {
      box-shadow:inset 0 0 0 60px color-mix(in srgb,currentColor 20%,transparent);
    }
    :is([data-profile-choice],[data-profile-meters] button,[data-profile-switcher] select,[data-profile-dialog] button):focus-visible {
      outline:2px solid var(--color-text-accent,#438dfa);outline-offset:1px;
    }
    [data-profile-choice][aria-busy=true]{box-shadow:inset 0 0 0 1px currentColor}
    @media(prefers-reduced-motion:no-preference){[data-profile-choice][aria-busy=true]{animation:profilePending 1s ease-in-out infinite alternate}}
    @keyframes profilePending{from{opacity:.62}to{opacity:1}}
  `;
  document.head.append(styleSheet);
  const noop = () => {};
  const absent = { subscribe: () => noop, snapshot: () => null };
  // Keep one set of readings and one clock per window. Chat assignments and
  // switching state stay in the individual stores. The bridge coalesces windows.
  let latest = null, pending = null, catalog = null, nextRead = 0, nextWarm = 0, clock;
  const visible = new Set();
  function schedule() {
    clearTimeout(clock);
    if (document.hidden || !visible.size || !catalog?.enabled) return;
    const draft = records.get(null)?.snapshot();
    const warm = catalog.automatic && api.prepare && !draft?.choice;
    const now = Date.now();
    if (warm && now >= nextWarm) {
      nextWarm = now+12500;
      void api.prepare().then(ready=>{
        if (ready===true) {
          nextWarm=Date.now()+12500;
          schedule();
        }
      }).catch(()=>{});
    }
    if (!pending && now >= nextRead) {
      pending = api.meters().then(data=>{
        if (!data?.entries) { nextRead=Date.now()+8000; return; }
        latest=data;
        visible.forEach(store=>store.publish(data));
        const at=Date.now();
        nextRead=Math.min(at+54000,...data.entries.map(x=>
          x.until>at+6000 ? x.until-5500 : x.until>at ? x.until+50 : at+8000));
      }).catch(()=>{nextRead=Date.now()+8000;}).finally(()=>{pending=null; schedule();});
    }
    const due=Math.min(warm ? nextWarm : Infinity,pending ? Infinity : nextRead);
    if (Number.isFinite(due)) clock=setTimeout(schedule, Math.max(50,due-Date.now()));
  }
  function record(id) {
    if (id === undefined || !api?.meters) return absent;
    if (records.has(id)) return records.get(id);
    const listeners = new Set();
    let timer, noticeTimer, unsubscribe, serial = 0, misses = 0;
    let data = { id, info:catalog, meters:latest, choice:id===null?window.desktopChatDraft?.choice??null:null, busy:false, pending:null, notice:"", choose };
    function update(patch) {
      data = { ...data, ...patch };
      if (Object.hasOwn(patch,"notice")) {
        clearTimeout(noticeTimer);
        if (patch.notice && listeners.size) noticeTimer=setTimeout(()=>update({notice:""}),7000);
      }
      listeners.forEach(listener => listener());
    }
    const signal = changed => window.dispatchEvent(new Event(changed ? "desktop-accounts-changed" : "desktop-accounts-refresh"));
    function prepare() {
      if (id===null && !data.choice) schedule();
    }
    async function load() {
      if (!listeners.size || data.busy || document.hidden) return;
      const seq = ++serial;
      clearTimeout(timer);
      const info = await api.status(id).catch(() => null);
      if (seq !== serial) return;
      if (!info?.names) {
        update({ info:null, unavailable:true });
        timer = setTimeout(load, 5000);
        return;
      }
      const before = data.info;
      const previous = window.desktopChatDraft;
      const choice = id === null && info.enabled && info.names.includes(previous?.choice) ? previous.choice : null;
      if (id === null) window.desktopChatDraft = { enabled:info.enabled, choice, automatic:info.automatic };
      const {enabled,names,automatic,fallback}=info;
      if (catalog && (catalog.enabled!==enabled || catalog.names.join()!==names.join())) {
        nextRead=0;
        latest=null;
      }
      catalog={enabled,names,automatic,fallback};
      update({ info, choice, meters:latest, unavailable:false });
      schedule();
      if (id === null && (previous?.enabled !== info.enabled || previous?.choice !== choice)) window.dispatchEvent(new Event("desktop-draft-ready"));
      if (id !== null && before && Object.hasOwn(before,"current") && before.current !== info.current) signal(true);
      if (!info.enabled) return;
      // A slow balance lookup must never add another polling interval to a chat resume.
      if (id !== null && !info.current) {
        const delay = [140,300,500,750,1000,1500][misses++] ?? 3000;
        timer = setTimeout(load,delay);
        return;
      }
      misses=0;
      timer = setTimeout(load,30000);
    }
    function focus() { schedule(); if (!document.hidden) load(); }
    function subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) {
        records.set(id,store);
        visible.add(store);
        window.addEventListener("focus",focus);
        window.addEventListener("desktop-profiles-enabled",load);
        document.addEventListener("visibilitychange",focus);
        if (id!==null) unsubscribe=api.onChange?.(focus);
        else document.addEventListener("input", prepare);
        load();
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size) return;
        serial++;
        visible.delete(store);
        schedule();
        clearTimeout(timer);
        clearTimeout(noticeTimer);
        window.removeEventListener("focus",focus);
        window.removeEventListener("desktop-profiles-enabled",load);
        document.removeEventListener("visibilitychange",focus);
        if (id===null) document.removeEventListener("input", prepare);
        unsubscribe?.();
        if (!data.busy && records.get(id) === store) records.delete(id);
      };
    }
    async function choose(target) {
      const info = data.info;
      if (!listeners.size || data.busy || !info?.enabled || (target !== null && !info.names.includes(target))) return;
      if (id === null) {
        const changed = data.choice !== target;
        window.desktopChatDraft = { enabled:true, choice:target, automatic:info.automatic };
        update({ choice:target, notice:"" });
        prepare();
        signal(changed);
        return;
      }
      if (!info.current || (target === info.current && !info.follow) || (target===null && info.follow && !entry(data,info.current)?.denied)) return;
      serial++;
      clearTimeout(timer);
      update({ busy:true, pending:target??"@auto", notice:"" });
      let changed = false;
      try {
        const result = await api.move(id,info.current,target ?? "@auto");
        if (result?.cancelled) return;
        if (result?.current && info.names.includes(result.current) && (target === null || target === result.current)) {
          changed = result.current !== info.current;
          update({ info:{...info,current:result.current,follow:result.follow===true}, notice:result.noCapacity ? tr("Auto is on. Waiting for an account with available quota.","自动模式已开启，等待可用额度。") : "" });
        } else {
          changed = !!result?.stale;
          update({ notice:result?.noCapacity ? tr("No verified allowance available. The current account is unchanged.", "暂无已确认可用的额度，已保留当前账号。") : tr("Switch not confirmed. Check the current account.", "切换未确认，请检查当前账号。") });
        }
      } catch { update({notice:tr("Could not verify this account.", "无法验证此账号。")}); }
      finally {
        update({busy:false,pending:null});
        if (listeners.size) { signal(changed); load(); }
        else if (records.get(id)===store) records.delete(id);
      }
    }
    const store = { subscribe, snapshot:()=>data, publish:meters=>update({meters}) };
    records.set(id,store);
    return store;
  }
  function useAccounts(id) {
    const store = React.useMemo(()=>record(id),[id]);
    return React.useSyncExternalStore(store.subscribe,store.snapshot);
  }
  const current = state => state.id === null ? state.choice : state.info.current ?? state.info.saved ?? null;
  const entry = (state,name) => state.meters?.entries?.find(x=>x.name===name);
  const alias = name => name == null ? tr("Auto","自动") : name.slice(0,2).toUpperCase();
  const period = w => w.minutes%1440===0 ? w.minutes/1440+"d" : w.minutes%60===0 ? w.minutes/60+"h" : w.minutes+"m";
  const when = reset => new Date(reset*1000).toLocaleString(zh?"zh-CN":undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
  const windows = v => v?.until > Date.now() ? v.windows ?? [] : [];
  function details(state,name) {
    if (name === null) {
      const best = state.meters?.best;
      const text = tr("Choose the least-used account and switch again when quota runs out. Chat history and tools follow this chat.","自动选择用量最低的账号，额度用完后自动切换。对话历史和工具结果随对话转移。");
      return text + (best ? " · "+tr("Lowest usage","当前用量最低")+" → "+best : "");
    }
    const list = windows(entry(state,name));
    return [name, ...list.map(w => period(w)+" · "+w.remaining+"% "+tr("left","剩余")+" · "+tr("Resets ","重置 ")+when(w.reset)), ...(list.length ? [] : [tr("Usage unavailable","用量暂不可用")])].join("\n");
  }
  function control(state,name,content,style,extra={}) {
    const following=state.id!==null && state.info.follow;
    const selected = following ? name===null : current(state) === name && (name !== null || state.id === null);
    const disabled = state.busy || (state.id !== null && !state.info.current);
    const waiting = state.busy && state.pending===(name??"@auto");
    const active = following && name!==null && current(state)===name;
    const title = details(state,name)+(active?"\n"+tr("Active in Auto. Click to pin this account.","自动模式正在使用此账号，点击可固定账号。"):"");
    return h("button",{key:name??"@auto",type:"button","data-profile-choice":name??"@auto","aria-label":(name??tr("Auto","自动"))+" · "+title,"aria-pressed":selected,"aria-busy":waiting,disabled,title,
      className:"hover:bg-surface-hover",onMouseDown:e=>e.preventDefault(),onClick:e=>{e.stopPropagation();state.choose(name);},
      style:{...button,...style,opacity:disabled&&!waiting ? .6 : 1,cursor:disabled?"wait":"pointer",...(active?{color:accent,textDecoration:"underline",textUnderlineOffset:4,fontWeight:650}:{}),...(waiting||selected&&!state.busy?{background:"color-mix(in srgb, "+accent+" 18%, transparent)",color:accent,fontWeight:650}:{})},...extra},content);
  }
  function Ring({state,name}) {
    const list = windows(entry(state,name));
    const used = current(state)===name;
    const layers = [14,10.8].map((radius,i)=>{
      const value=list[i]?.remaining;
      const common={cx:17,cy:17,r:radius,fill:"none",strokeWidth:2.1,pathLength:100};
      return h("g",{key:i},h("circle",{...common,stroke:value===0?"#e89356":"currentColor",opacity:value===0 ? .46 : .16,strokeDasharray:value==null?"4 5":undefined}),value!=null&&h("circle",{...common,transform:"rotate(-90 17 17)",stroke:value<=10?"#e89356":i?"#739fee":"#36b48a",strokeLinecap:value?"round":"butt",strokeDasharray:value+" 100"}));
    });
    return h("svg",{width:34,height:34,viewBox:"0 0 34 34","aria-hidden":true,style:{display:"block",overflow:"visible"}},...layers,
      h("text",{x:17,y:20.2,textAnchor:"middle",fill:used?accent:"currentColor",fontSize:9.2,fontWeight:700},alias(name)),
      used&&h("circle",{cx:30,cy:5,r:3.3,fill:accent,stroke:"var(--color-background-surface-primary,Canvas)",strokeWidth:1.3}));
  }
  function Rail({state,compact,NativeGauge}) {
    const dialog=React.useRef(null);
    const [opened,setOpened]=React.useState(false);
    const [style,setStyle]=React.useState(()=>{try{return localStorage.getItem(styleKey)==="rings"?"rings":"native";}catch{return "native";}});
    React.useEffect(()=>{
      const sync=e=>{if(e.key===styleKey)setStyle(e.newValue==="rings"?"rings":"native");};
      window.addEventListener("storage",sync);
      return ()=>window.removeEventListener("storage",sync);
    },[]);
    const native=!!NativeGauge && style==="native";
    function face(name) {
      const list=windows(entry(state,name));
      const fiveHour=list.find(w=>w.minutes===300)?.remaining??null;
      const weekly=list.find(w=>w.minutes===10080)?.remaining??null;
      const remaining=weekly==null?null:{fiveHour,weekly};
      const fallback=h(Ring,{state,name});
      if (!native) return fallback;
      const selected=current(state)===name;
      return h(React.Fragment,null,h(NativeGauge,{remaining,fallback}),
        h("span",{style:{lineHeight:"11px",fontSize:10,fontWeight:selected?700:550,letterSpacing:".02em",color:selected?accent:"inherit",opacity:selected?1:.76}},alias(name)));
    }
    const names=state.info.names;
    return h(React.Fragment,null,
      h("div",{"data-profile-meters":native?"native":"rings",style:{display:"flex",flexDirection:compact?"column":"row",alignItems:"center",justifyContent:"center",gap:compact?5:2}},
        ...names.map(name=>h("button",{key:name,type:"button",title:native?name:details(state,name),"aria-label":details(state,name),"aria-haspopup":"dialog",className:"hover:bg-surface-hover",
          style:{...button,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:1,width:34,height:native?44:34,padding:0,borderRadius:10},onClick:()=>{setOpened(true);dialog.current?.showModal();}},face(name)))),
      h("dialog",{ref:dialog,"data-profile-dialog":true,"aria-label":tr("Account usage","账号用量"),onClick:e=>{if(e.target===e.currentTarget)dialog.current.close();},onClose:()=>setOpened(false),
        style:{border:edge,borderRadius:18,background:"var(--color-background-surface-primary, Canvas)",color:"inherit",padding:0,margin:"auto",boxShadow:"0 14px 64px #0005",width:"min(390px,94vw)",maxHeight:"80vh",overflow:"auto"}},
        opened&&h("div",{style:{padding:17}},
          h("div",{style:{display:"flex",alignItems:"center",justifyContent:"space-between"}},h("strong",null,tr("Usage remaining","剩余额度")),h("button",{type:"button","aria-label":tr("Close","关闭"),onClick:()=>dialog.current.close(),style:button},"✕")),
          ...names.map(name=>h("div",{key:name,style:{padding:"8px 0",borderTop:edge,marginTop:6}},
            h("div",{style:{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6,marginBottom:6}},h("strong",null,name),current(state)===name?h("span",{style:{...muted,color:accent}},state.info.follow?tr("Auto · active","自动 · 使用中"):tr("Selected","已选择")):control(state,name,tr("Switch","切换"),{background:tint})),
            windows(entry(state,name)).length?windows(entry(state,name)).map((w,i)=>h("div",{key:w.minutes,style:{...muted,display:"grid",gridTemplateColumns:"28px minmax(18px,1fr) 38px minmax(110px,max-content)",gap:8,alignItems:"center",fontVariantNumeric:"tabular-nums",marginTop:6}},
              h("span",null,period(w)),h("div",{style:{height:5,background:tint,borderRadius:4}},h("div",{style:{width:w.remaining+"%",height:"100%",background:i?"#739fee":"#36b48a",borderRadius:4}})),h("span",{style:{textAlign:"right"}},w.remaining+"%"),h("span",{style:{textAlign:"right",whiteSpace:"nowrap"}},when(w.reset)))):h("div",{style:muted},tr("Usage unavailable","用量暂不可用")))),
          h("div",{style:{display:"flex",alignItems:"center",justifyContent:"space-between",gap:6,paddingTop:10,borderTop:edge}},
            h("span",{style:muted},tr("Meter style","用量表样式")),
            h("div",{role:"group","aria-label":tr("Meter style","用量表样式"),style:{padding:2,background:tint,borderRadius:10}},
              ...["native","rings"].map(mode=>h("button",{key:mode,type:"button","data-meter-style":mode,"aria-pressed":style===mode,
                onClick:()=>{setStyle(mode);try{localStorage.setItem(styleKey,mode);}catch{}},
                style:{...button,...(mode===style?{color:accent,background:tint,fontWeight:600}:{})}},mode==="native"?"Codex":tr("Rings","圆环"))))),
          h("div",{style:{...muted,marginTop:6}},state.notice||tr("Times show when each allowance resets.","时间为各项额度的重置时间。")))));
  }
  function Strip({state}) {
    const ref=React.useRef(null);
    const [narrow,setNarrow]=React.useState(false);
    React.useLayoutEffect(()=>{
      const box=ref.current?.closest("[data-profile-composer]")??ref.current?.closest("form")??ref.current?.parentElement?.parentElement?.parentElement;
      if (!box || typeof ResizeObserver==="undefined") return;
      const measure=()=>{const w=box.getBoundingClientRect().width;if(w>0)setNarrow(w<640);};
      measure();
      const ob=new ResizeObserver(measure);
      ob.observe(box);
      return ()=>ob.disconnect();
    },[]);
    const choices=[...(state.info.automatic?[null]:[]),...state.info.names];
    const selected=state.busy ? state.pending : state.info.follow ? "@auto" : current(state);
    const label=tr("Chat account","对话账号");
    const compact=narrow||choices.length>5||new Set(choices.map(alias)).size!==choices.length;
    return h("span",{ref,"data-profile-switcher":true,role:"group","aria-label":label,onKeyDown:e=>e.stopPropagation(),onClick:e=>e.stopPropagation(),
      style:{display:"inline-flex",alignItems:"center",flexShrink:0,verticalAlign:"middle",gap:1,padding:2,borderRadius:10,background:tint,marginInline:3}},
      compact?h("select",{"aria-label":label,value:selected??(state.id===null?"@auto":"@loading"),disabled:state.busy||state.id!==null&&!state.info.current,onChange:e=>state.choose(e.target.value==="@auto"?null:e.target.value),style:{...button,appearance:"auto",maxWidth:95,padding:"3px 5px",background:"transparent"}},
        state.id!==null&&!selected&&h("option",{value:"@loading"},"…"),...choices.map(name=>h("option",{key:name??"@auto",value:name??"@auto"},name??(alias(null)+(state.info.follow?" · "+alias(current(state)):""))))):
        choices.map(name=>control(state,name,alias(name),{height:26,minWidth:32,padding:"2px 7px",fontSize:12,fontVariantNumeric:"tabular-nums"})),
      state.busy&&h("span",{style:{fontSize:11,paddingInline:3},"aria-label":tr("Switching","切换中")},"…"));
  }
  function Loading() {
    return h("div",{"data-quota-check":true,role:"status",style:{...muted,padding:"5px 10px"}},
      tr("Checking account usage…","正在获取账号用量…"));
  }
  function Recovery({state,limited,checking}) {
    if (!limited&&!state.notice) return checking && (!state.info.current && state.id!==null || !state.meters) ? h(Loading) : null;
    const name=current(state);
    const limit=entry(state,name);
    const reset=windows(limit).filter(w=>!w.remaining).reduce((max,w)=>Math.max(max,w.reset),0);
    const selected=name??alias(null);
    const text=selected+tr(" · Usage limit reached"," · 额度已用完")+(reset?" · "+tr("Resets ","重置 ")+when(reset):"");
    const others=state.info.names.filter(n=>n!==name);
    const ready=n=>entry(state,n)?.available && windows(entry(state,n)).length>0;
    const loading=!state.meters || others.some(n=>!windows(entry(state,n)).length);
    return h("div",{"data-quota-recovery":true,role:"status",style:{display:"flex",alignItems:"center",flexWrap:"wrap",gap:9,margin:"0 0 8px",padding:"11px 14px",background:"var(--color-background-surface-secondary, Canvas)",border:edge,borderRadius:16,color:"inherit"}},
      h("div",{style:{flex:"1 1 250px",minWidth:0}},limited&&h("div",{style:{fontSize:13,fontWeight:600,lineHeight:1.5}},text),h("div",{style:muted},state.notice||(state.info.follow?tr("Auto will switch when another account has quota. Otherwise the paused turn waits for reset.","有可用额度时将自动切换账号，否则等待额度重置后继续。"):tr("Paused turns resume when quota returns. Unsent drafts stay here.","额度恢复后，暂停的任务会自动继续。未发送的草稿会保留。")))),
      limited&&state.info.automatic&&name&&control(state,null,tr("Use Auto","自动选择"),{background:"var(--color-background-button-primary, #2563bf)",color:"var(--color-text-button-primary, #fff)",fontWeight:600}),
      limited&&others.map(n=>control(state,n,n,{background:tint}, ready(n)?{}:{disabled:true,style:{...button,background:tint,opacity:.54,cursor:"default"}})),
      limited&&loading&&h("span",{style:muted},state.meters?tr("Some balances unavailable","部分用量暂不可用"):tr("Checking usage…","正在获取用量…")));
  }
  return globalThis.desktopAccountControls = { useAccounts, current, entry, Rail, Strip, Recovery, Loading };
}
module.exports.accountControls = accountControls;
