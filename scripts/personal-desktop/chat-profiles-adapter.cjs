"use strict";
const { chatRoute, chatPicker, profileDraft, applyChatAccount, localProfileTarget, useChatQuota, accountControls } = require("./chat-profiles-view.cjs");

// Called only on already hash-verified assets. The caller supplies a strict,
// single-match text replacement and the existing compact usage component.
function sidebar(source, change, rail) {
  const component = `
    const DesktopUsageFace=d.lazy(async()=>{
      const mod=await n.e(212106).then(n.bind(n,"w5W4"));
      return {default:mod.DesktopUsageFace??(({fallback})=>fallback)};
    });
    function NativeProfileGauge({remaining,fallback}){
      return (0,r.jsx)(d.Suspense,{fallback,children:(0,r.jsx)(DesktopUsageFace,{source:remaining?{kind:"included"}:undefined,remaining,reserveRemaining:null,creditBalance:null,interactive:true,fallback})});
    }
    function DesktopAccounts({compact=false,fallback=null}){
      const location=(0,c.Ul)(n("E8Sp").gM);
      const id=chatRoute(location);
      const api=globalThis.personalChatAccounts;
      const controls=accountControls(d), state=controls.useAccounts(id);
      if(!api || id===undefined || !globalThis.desktopChatStartReady) return fallback;
      if(state?.info?.enabled) return (0,r.jsx)(controls.Rail,{state,compact,NativeGauge:NativeProfileGauge});
      if(!state?.info) return fallback;
      return (0,r.jsx)(chatPicker,{React:d,id,compact,fallback,api},id??"new");
    }
  `;
  source = change(source, "function tV(e){", component + "function tV(e){");
  source = change(source, rail, "o=(0,r.jsx)(DesktopAccounts,{compact:true,fallback:" + rail.slice(2) + "})");
  const expanded = "leading:(0,r.jsx)(tV,{}),trailing:";
  source = change(source, expanded, 'leading:(0,r.jsxs)("div",{style:{display:"flex",alignItems:"center",gap:4,minWidth:0},children:[(0,r.jsx)("div",{style:{minWidth:0,flex:1},children:(0,r.jsx)(tV,{})}),(0,r.jsx)(DesktopAccounts,{})]}),trailing:');
  return source + "\n" + [chatPicker,chatRoute,accountControls].join("\n") + "\n";
}

// Apply a stable partition to the already-sorted project keys, before the
// sidebar slices collapsed projects. Subscribe to the same signals as the rows.
function desktopProjectOrder(keys, status) {
  const waiting=[], running=[], rest=[];
  for (const key of keys) {
    const state=status(key);
    if (state==="input" || state==="approval" || state==="waiting") waiting.push(key);
    else if (state==="active") running.push(key);
    else rest.push(key);
  }
  return waiting.length || running.length ? waiting.concat(running,rest) : keys;
}

function projects(source, change) {
  const start="er=er.map(e=>{let t=z({getRecencyAt:F,items:e.threadKeys";
  source=change(source,start,`
    const desktopProjectSort=opts=>{
      const keys=z(opts);
      if (U==="manual" || e==="chatgpt") return keys;
      return desktopProjectOrder(keys,key=>{
        const state=(0,S.Rc)(t,key);
        if (state!=="active") return state;
        const flags=t(S.ST).byKey.get(key)?.summary?.threadRuntimeStatus?.activeFlags;
        return flags?.some(v=>v==="waitingOnApproval"||v==="waitingOnUserInput")?"waiting":state;
      });
    };
    `+start.replace("t=z(","t=desktopProjectSort("));
  const pinned="ep=en.flatMap(e=>z({getRecencyAt:F,items:e.threadKeys";
  return change(source,pinned,pinned.replace("e=>z(","e=>desktopProjectSort("))+"\n"+desktopProjectOrder.toString()+"\n";
}

function creation(source, change) {
  // Capture the window's draft before preparation. Auto and explicit choices both need a fresh account decision at send time.
  const capture = 't.assertActive();let v=null!=i&&"dup"in i?';
  source = change(source, capture, 'const desktopDraft=profileDraft(e.getHostId(),n,globalThis.desktopChatDraft);' + capture);
  const call = "ee,_));null!=O&&e.updateConversationState";
  source = change(source, call, call.replace("ee,_", "ee,_,desktopDraft"));
  const signature = "async createConversation(e,t,n,r,i,a,s,o){";
  source = change(source, signature, signature.replace("s,o){", "s,o,desktopDraft){const desktopChoice=desktopDraft?.choice;"));
  const warm = "l.canUsePrewarmedThread&&this.params.prewarmedThreadManager";
  source = change(source, warm, "!desktopDraft&&" + warm);
  const dispatch = "let r={...v.options,onOutcomeUnknown:n};";
  source = change(source, dispatch, "applyChatAccount(v,desktopChoice);" + dispatch);
  const success = "S=_.response,b=l.acceptedThread,";
  source = change(source, success, "S=_.response,b=l.acceptedThread,desktopAuto=desktopDraft?.automatic&&!desktopChoice&&S.thread?.id&&await globalThis.personalChatAccounts?.startAuto?.(S.thread.id).catch(()=>null),desktopDone=desktopChoice&&globalThis.desktopChatDraft?.choice===desktopChoice&&(globalThis.desktopChatDraft.choice=null),");
  return source + "\n" + [profileDraft,applyChatAccount].join("\n") + "\n globalThis.desktopChatStartReady=true;\n";
}

function composer(source, change) {
  // Both desktop layouts pass the owner's reasons to this component. Scope the quota decision here, where the host and chat are known.
  source = change(source, "submitDisabledReasons:a6,", "submitDisabledReasons:ownerReasons,");
  const before = "let{imageGenerationLimit:iw,isUsageBannerEnabled:ix,";
  source = change(source, before, `
    const desktopId=localProfileTarget(rO.hostId,rR,lz.value,rC,r4||lX||r7==="cloud");
    const desktopUI=accountControls(p), desktopState=desktopUI.useAccounts(desktopId);
    const desktopManaged=desktopId!==undefined && !!desktopState?.info?.enabled;
    // Suppression is independent of account discovery and route transitions.
    // Only the exact pane's verified quota proof below may unblock a send.
    const desktopLocalView=!!globalThis.personalChatAccounts?.meters && (rO.hostId??"local")==="local" && !r4 && !lX && r7!=="cloud" &&
      (lz.value.kind==="new" || lz.value.kind==="local");
    const desktopOwnsRecovery=desktopManaged || desktopLocalView && desktopState?.info?.enabled!==false;
    const ownerLimited=!!ownerReasons?.split(",").includes("usage-limit");
    const scopedQuota=useChatQuota(p,ownerLimited?desktopId:undefined);
    const desktopCurrent=desktopManaged?desktopUI.current(desktopState):null;
    const desktopReading=desktopManaged?desktopUI.entry(desktopState,desktopCurrent):null;
    const desktopLimited=desktopManaged && (desktopReading?.denied===true && desktopReading.until>Date.now() ||
      ownerLimited && !scopedQuota && (desktopCurrent===desktopState.meters?.owner || desktopCurrent===null && desktopState.meters && !desktopState.meters.best));
    const accountReasons=scopedQuota?ownerReasons.split(",").filter(reason=>reason!=="usage-limit").join(","):ownerReasons;
    const a6=desktopState?.busy?[accountReasons,"profile-switch-pending"].filter(Boolean).join(","):accountReasons;
  ` + before);
  source = change(source, "S=(0,s.Ul)(tD.U),A=g??null", "S=(0,s.Ul)(tD.U)&&!scopedQuota,A=g??null");
  source = change(source, "let xr=ix&&null==sp;", `
    let xr=ix&&null==sp&&(iw!=null || !(scopedQuota||desktopOwnsRecovery));
  `);
  // The native local model control independently consults the owner's Instant recovery offer. Share the exact chat ID through React, including portaled controls, without changing the global account query.
  const picker = "function ru(e){let t,n=(0,a.c)(3);if(!(0,s._U)(rc,e.conversationId))";
  source = change(source, picker, `
    const DesktopQuotaChat=p.createContext(null);
    function DesktopRecovery(){
      const account=p.useContext(DesktopQuotaChat);
      if (!account) return null;
      if (account.state) return (0,o.jsx)(account.ui.Recovery,{state:account.state,limited:account.limited,checking:account.checking});
      return account.checking?(0,o.jsx)(account.ui.Loading,{}):null;
    }
    function DesktopAccountStrip(){
      const account=p.useContext(DesktopQuotaChat);
      return account?.state?.info?.enabled?(0,o.jsx)(account.ui.Strip,{state:account.state}):null;
    }
    function ru(e){let t,n=(0,a.c)(3),scopedId=p.useContext(DesktopQuotaChat)?.id;
    if(!(0,s._U)(rc,e.conversationId)||(scopedId!=null&&scopedId===e.conversationId))`);
  source = change(source, "ai=ak[768],ai}function fv", "ai=ak[768],(0,o.jsx)(DesktopQuotaChat.Provider,{value:desktopOwnsRecovery?{id:rC,ui:desktopUI,state:desktopManaged?desktopState:null,limited:desktopLimited,checking:ownerLimited&&!scopedQuota&&!desktopLimited}:null,children:ai})}function fv");
  source = change(source, "leadingActions:nY,modelControl:Q,", "leadingActions:(0,o.jsxs)(o.Fragment,{children:[nY,(0,o.jsx)(DesktopAccountStrip,{})]}),modelControl:Q,");
  const surface = 'ref:f1,className:"relative",children:[';
  source = change(source, surface, surface.replace("ref:f1,",'ref:f1,"data-profile-composer":true,') + '(0,o.jsx)(DesktopRecovery,{}),');
  return source + "\n" + [chatRoute,localProfileTarget,useChatQuota,accountControls].join("\n") + "\n";
}

module.exports = { sidebar, creation, composer, projects, desktopProjectOrder };
