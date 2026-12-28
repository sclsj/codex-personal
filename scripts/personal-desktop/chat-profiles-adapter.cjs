"use strict";
const { chatRoute, chatPicker, accountForStart, applyChatAccount } = require("./chat-profiles-view.cjs");

// Called only on already hash-verified assets. The caller supplies a strict,
// single-match text replacement and the existing compact usage component.
function sidebar(source, change, rail) {
  const component = `
    function DesktopAccounts({compact=false,fallback=null}){
      const location=(0,c.Ul)(n("E8Sp").gM);
      const id=chatRoute(location);
      const api=globalThis.personalChatAccounts;
      if(!api || id===undefined || !globalThis.desktopChatStartReady) return fallback;
      return (0,r.jsx)(chatPicker,{React:d,id,compact,fallback,api},id??"new");
    }
  `;
  source = change(source, "function tV(e){", component + "function tV(e){");
  source = change(source, rail, "o=(0,r.jsx)(DesktopAccounts,{compact:true,fallback:" + rail.slice(2) + "})");
  const expanded = "leading:(0,r.jsx)(tV,{}),trailing:";
  source = change(source, expanded, "leading:(0,r.jsxs)(r.Fragment,{children:[(0,r.jsx)(tV,{}),(0,r.jsx)(DesktopAccounts,{})]}),trailing:");
  return source + "\n" + [chatPicker,chatRoute].join("\n") + "\n";
}

function creation(source, change) {
  // Capture the window's draft before any asynchronous preparation. Never
  // consume an already authenticated prewarm for an explicitly selected user.
  const capture = 't.assertActive();let v=null!=i&&"dup"in i?';
  source = change(source, capture, 'const desktopChoice=accountForStart(e.getHostId(),n,globalThis.desktopChatDraft);' + capture);
  const call = "ee,_));null!=O&&e.updateConversationState";
  source = change(source, call, call.replace("ee,_", "ee,_,desktopChoice"));
  const signature = "async createConversation(e,t,n,r,i,a,s,o){";
  source = change(source, signature, signature.replace("s,o)", "s,o,desktopChoice)"));
  const warm = "l.canUsePrewarmedThread&&this.params.prewarmedThreadManager";
  source = change(source, warm, "!desktopChoice&&" + warm);
  const dispatch = "let r={...v.options,onOutcomeUnknown:n};";
  source = change(source, dispatch, "applyChatAccount(v,desktopChoice);" + dispatch);
  const success = "S=_.response,b=l.acceptedThread,";
  source = change(source, success, "S=_.response,b=l.acceptedThread,desktopDone=desktopChoice&&globalThis.desktopChatDraft?.choice===desktopChoice&&(globalThis.desktopChatDraft.choice=null),");
  return source + "\n" + [accountForStart,applyChatAccount].join("\n") + "\n globalThis.desktopChatStartReady=true;\n";
}

module.exports = { sidebar, creation };
