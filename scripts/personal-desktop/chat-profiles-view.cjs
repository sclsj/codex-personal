"use strict";

// These functions also run in the sandboxed renderer. No Node APIs or profile files.
function chatRoute(location) {
  const host = new URLSearchParams(location.search).get("hostId");
  if (host && host !== "local") return undefined;
  if (location.pathname === "/") return null;
  return /^\/local\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(location.pathname)?.[1];
}

function accountForStart(host, input, draft) {
  if (host !== "local" || !draft?.enabled || input.sideConversation || input.cloudEnvironment ||
      input.cloudThreadPrototype || input.ephemeral || (input.mode ?? "default") !== "default" ||
      (input.threadStartKind ?? "default") !== "default") return null;
  return draft.choice ?? null;
}

function applyChatAccount(start, name) {
  if (!name) return;
  if (start.method !== "thread/start" || start.request.ephemeral ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw Error("Choose a local chat account again.");
  const old = start.request.config?.chat_workspace;
  if (old != null && old !== name) throw Error("Conflicting chat account selections.");
  start.request = { ...start.request, config: { ...start.request.config, chat_workspace: name } };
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
        window.desktopChatDraft = { enabled: next.enabled, choice: selected };
        setChoice(selected);
      }
    };
    const focus = () => { if (!document.hidden) load(); };
    load();
    // A newly opened chat may still be hydrating on the daemon.
    if (!fresh) timer = setTimeout(focus, 2500);
    window.addEventListener("focus", focus);
    window.addEventListener("desktop-accounts-changed", load);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("desktop-accounts-changed", load);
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
      window.desktopChatDraft = { enabled: true, choice: target };
      setChoice(target);
      window.dispatchEvent(new Event("desktop-accounts-changed"));
      close();
      return;
    }
    setBusy(true);
    setNotice("");
    try {
      const result = status.enabled ? await api.move(id, current, target) : await api.enable();
      if (result?.cancelled) return;
      if (result?.enabled || result?.current === target && target) {
        if (result.current) setStatus({ ...status, current: result.current });
        close();
      } else setNotice(result?.stale ? tr("Account changed. Check your selection.", "账号已更改，请重新选择。") :
        status.enabled ? tr("Could not confirm the switch. Check the current account before retrying.", "无法确认切换结果，请先检查当前账号。") :
          tr("Verify the original login and profile setup before enabling.", "请先确认原登录账号及多账号配置。"));
    } catch { setNotice(failed); }
    finally { setBusy(false); window.dispatchEvent(new Event("desktop-accounts-changed")); }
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
    onClick: () => { setLimits(null); setNotice(""); setOpen(true); window.dispatchEvent(new Event("desktop-accounts-changed")); } },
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

module.exports = { chatRoute, accountForStart, applyChatAccount, chatPicker };
