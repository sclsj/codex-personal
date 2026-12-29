"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const vm = require("node:vm");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { bridge, profiles, usage, trusted } = require("./chat-profiles.cjs");
const { chatRoute, accountForStart, applyChatAccount } = require("./chat-profiles-view.cjs");
const { sidebar, creation } = require("./chat-profiles-adapter.cjs");
const id = "11111111-2222-3333-4444-555555555555";
const config = { enabled: true, business: "org", owner: "first", owner_profile: "business", default: "business",
  additional_business: [{ name: "studio", user: "second", account: "org" }], auto_select: ["business", "studio"] };
async function fixture(t, data = config) {
  const dir = await fs.mkdtemp(join(tmpdir(), "chat-profiles-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, "chat-workspaces.json");
  await fs.writeFile(file, JSON.stringify(data), { mode: 0o600 });
  return { dir, file };
}
test("only configured Auto drafts prepare, and concurrent windows share the work", async t => {
  const { dir, file } = await fixture(t);
  const calls = [];
  let release;
  const handle = bridge(dir, null, args => {
    calls.push(args);
    return new Promise(resolve => { release = resolve; });
  });
  assert.equal(await handle(null, "prepare", null), false);
  const folder = join(dir, "chat-workspaces");
  await fs.mkdir(folder);
  await fs.writeFile(join(folder, "Native settings.json"),
    JSON.stringify({verification_cache_seconds:120, usage_cache_seconds:12}), {mode:0o600});
  assert.equal(await handle(null, "prepare", id), false);
  for (const disabled of [{ ...config, enabled:false }, { ...config, auto_select:[] }]) {
    await fs.writeFile(file, JSON.stringify(disabled));
    assert.equal(await handle(null, "prepare", null), false);
  }
  await fs.writeFile(file, JSON.stringify(config));
  const pending = handle(null, "prepare", null);
  for (let n=0; !release && n<100; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls, [["workspaces","--prepare"]]);
  assert.equal(await handle(null, "prepare", null), false);
  assert.equal((await handle(null, "status", null)).automatic, true);
  release("true");
  assert.equal(await pending, true);
  assert.equal(await handle(null, "prepare", null), false);
  assert.equal(calls.length, 1);
});
test("visible panes share periodic preparation without sending draft text", async () => {
  const { accountControls } = require("./chat-profiles-view.cjs");
  const win = new EventTarget(), doc = Object.assign(new EventTarget(), {
    hidden:false, documentElement:{lang:"en"}, createElement:()=>({}), head:{append(){}}
  });
  const requests = [];
  let now=1000, dispose, snapshot;
  const api = {
    status:async () => ({enabled:true,automatic:true,names:["business"],current:"business"}),
    meters:async () => ({entries:[]}),
    prepare:(...args) => { requests.push(args); return new Promise(()=>{}); }
  };
  const React = { useMemo:fn=>fn(), useSyncExternalStore:(subscribe, read) => {
    dispose=subscribe(()=>{}); snapshot=read;
  }};
  const controls = vm.runInNewContext("("+accountControls.toString()+")(React)", {
    React, window:win, document:doc, Event, personalChatAccounts:api, Date:{now:()=>now},
    setTimeout, clearTimeout
  });
  controls.useAccounts(null);
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.equal(snapshot().info.enabled,true);
    assert.ok(snapshot().meters);
    assert.deepEqual(requests,[[]]);
    doc.dispatchEvent(new Event("input"));
    now+=13000;
    doc.hidden=true;
    doc.dispatchEvent(new Event("input"));
    doc.hidden=false;
    await snapshot().choose("business");
    doc.dispatchEvent(new Event("input"));
    assert.equal(requests.length,1);
    await snapshot().choose(null);
    assert.equal(requests.length,2);
  } finally { dispose(); }
  now+=13000;
  controls.useAccounts(id);
  await new Promise(resolve=>setImmediate(resolve));
  doc.dispatchEvent(new Event("input"));
  dispose();
  assert.equal(requests.length,3);
});
test("same organization requires a distinct verified account identity", () => {
  const profile = profiles(config)[1];
  const response = { user_id: "second", account_id: "org", plan_type: "team",
    rate_limit: { primary_window: { used_percent: 29, reset_at: 200, limit_window_seconds: 18000 } } };
  assert.deepEqual(usage(response, profile, 1000), [{ remaining: 71, minutes: 300, reset: 200 }]);
  for (const bad of [{ user_id: "first" }, { account_id: "other" }, { plan_type: "edu" }])
    assert.equal(usage({ ...response, ...bad }, profile, 1000), null);
  assert.equal(usage(response, profile, 200000), null);
  for (const patch of [{ user: "first" }, { name: "../x" }, { name: "threads" }, { name: "business" }])
    assert.throws(() => profiles({ ...config, additional_business: [{ ...profile, ...patch }] }));
});
test("no global RPC, wrong ID, accidental reselection or stale switch", async t => {
  const { dir } = await fixture(t);
  const calls = [];
  let current = "business";
  const send = bridge(dir, async () => true, async args => {
    calls.push(args);
    return current = args[2] ?? current;
  });
  for (const pair of [["bad", "studio"], [id, "unknown"], ["--help", "studio"]])
    assert.deepEqual(await send({}, "move", pair[0], "business", pair[1]), { unavailable: true });
  assert.equal(calls.length, 0);
  assert.equal((await send({}, "move", id, current, "studio")).current, "studio");
  assert.deepEqual(await send({}, "move", id, "business", "studio"), { stale: true });
  assert.deepEqual(calls.filter(a => a.length === 3), [["workspace", id, "studio"]]);
  assert.equal((await send({}, "status", id)).current, "studio");
});
test("one click moves a chat with a live identity check and rejects simultaneous moves", async t => {
  const {dir} = await fixture(t);
  let release, ready, confirmations=0;
  const waiting = new Promise(resolve => { ready = resolve; });
  const calls=[];
  const send = bridge(dir, async () => { confirmations++;return false; }, async args => {
    calls.push(args);
    if (args.length===2) return "business";
    return new Promise(resolve=>{release=resolve;ready()});
  });
  const first=send({},"move",id,"business","studio");
  await waiting;
  assert.deepEqual(await send({},"move",id,"business","studio"),{ unavailable:true });
  release("studio");
  assert.deepEqual(await first,{current:"studio",follow:false});
  assert.equal(confirmations,0);
  assert.deepEqual(calls,[["workspace",id],["workspace",id,"studio"]]);
});
test("CLI failure and usage failures do not leak data or change selection", async t => {
  const {dir}=await fixture(t);
  const send=bridge(dir, async()=>false, async a=>{
    if (a.length===3) throw Error("private exception");
    return "business";
  }, async()=>{ throw Error("secret"); });
  assert.deepEqual(await send({},"move",id,"business","studio"),{unavailable:true});
  assert.deepEqual(await send({},"usage"),{business:null,studio:null});
  const status=await send({},"status",id);
  assert.equal(status.current,"business");
  assert.doesNotMatch(JSON.stringify(status),/secret|first|second|org/);
});
test("a matching saved pin can label a resuming chat but never permits a move",async t=>{
  const {dir}=await fixture(t);
  const folder=join(dir,"chat-workspaces","threads");
  await fs.mkdir(folder,{recursive:true});
  const path=join(folder,id+".json");
  const pin={workspace:"studio",account:"org",user:"second",owner:"first"};
  await fs.writeFile(path,JSON.stringify(pin),{mode:0o600});
  const calls=[];
  const send=bridge(dir,async()=>false,async args=>{calls.push(args);throw Error("not loaded")});
  const preview=await send({},"status",id);
  assert.equal(preview.current,null);
  assert.equal(preview.saved,"studio");
  assert.deepEqual(await send({},"move",id,"studio","business"),{unavailable:true});
  assert.ok(calls.every(a=>a.length===2));
  await fs.writeFile(path,JSON.stringify({...pin,user:"wrong"}));
  assert.equal((await send({},"status",id)).saved,null);
});
test("activation requires matching setup, confirmation and private permissions", async t => {
  const staged = { ...config, enabled: false };
  const { dir, file } = await fixture(t, staged);
  let preview = { ...staged, owner: "other" };
  const send = bridge(dir, async () => true, async args => {
    assert.deepEqual(args, ["workspaces", "--current-owner", "--auto-select", "--setup", "studio"]);
    return JSON.stringify(preview);
  });
  assert.deepEqual(await send({}, "move", id, "business", "studio"), { unavailable: true });
  assert.deepEqual(await send({}, "enable"), { unavailable: true });
  assert.deepEqual(JSON.parse(await fs.readFile(file)), staged);
  preview = staged;
  assert.deepEqual(await send({}, "enable"), { enabled: true });
  assert.deepEqual(JSON.parse(await fs.readFile(file)), config);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.chmod(file, 0o644);
  assert.deepEqual(await send({}, "status", id), { unavailable: true });
});
test("Business owner can enable manual Plus without adding it to Auto", async t => {
  const staged = { ...config, enabled: false, personal: "plus" };
  const { dir, file } = await fixture(t, staged);
  const send = bridge(dir, async () => true, async args =>
    JSON.stringify(args.includes("personal") ? staged : config));
  assert.deepEqual(await send({}, "enable"), { enabled: true });
  assert.deepEqual(JSON.parse(await fs.readFile(file)), { ...staged, enabled: true });
  assert.deepEqual((await send({}, "status", null)).names, ["personal", "business", "studio"]);
});
test("reject web pages, nested frames and other sessions", () => {
  const frame = { url: "app://-/index.html" }, session = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, session } };
  assert(trusted(event, session));
  assert(!trusted(event, {}));
  assert(!trusted({ ...event, senderFrame: { ...frame } }, session));
  for (frame.url of ["https://example.com/", "app://other/", "invalid"]) assert(!trusted(event, session));
});
test("local routes only, fresh chats only", () => {
  assert.equal(chatRoute({ pathname: "/local/" + id }), id);
  assert.equal(chatRoute({ pathname: "/" }), null);
  for (const pathname of ["/c/" + id, "/settings", "/local/not-an-id"]) assert.equal(chatRoute({ pathname }), undefined);
  assert.equal(chatRoute({ pathname: "/local/" + id, search: "?hostId=remote" }), undefined);
  const d = { enabled: true, choice: "studio" };
  for (const input of [{ ephemeral: true },{ sideConversation: {} },{ mode: "durable" },{ cloudThreadPrototype: true }])
    assert.equal(accountForStart("local", input, d), null);
  assert.equal(accountForStart("remote", {}, d), null);
  const start = { method: "thread/start", request: { config: { custom: true } } };
  applyChatAccount(start, accountForStart("local", {}, d));
  assert.deepEqual(start.request.config, { custom: true, chat_workspace: "studio" });
  assert.throws(() => applyChatAccount(start, "business"));
  assert.throws(() => applyChatAccount({ method: "thread/resume", request: {} }, "studio"));
});
function change(s, a, b) { assert.equal(s.split(a).length, 2); return s.replace(a, () => b); }
test("compile both synthetic renderer adapters and exercise explicit selection with prewarm", async () => {
  const rail = "o=enabled?native:null";
  new vm.Script(sidebar('function tV(e){};const x={leading:(0,r.jsx)(tV,{}),trailing:null};let '+rail, change, rail));
  const source = `
    async function send(e,t,n,r,i,a,s,o){
      t.assertActive();let v=null!=i&&"dup"in i?true:false;
      const ee=0,_=1,O=null;
      const result=await Promise.resolve(t.threadCreation.createConversation(0,0,0,0,0,0,ee,_));null!=O&&e.updateConversationState();
      return result;
    }
    class Manager {
      async createConversation(e,t,n,r,i,a,s,o){
        let l={canUsePrewarmedThread:true},v={method:"thread/start",request:{}},_={response:1};
        l.canUsePrewarmedThread&&this.params.prewarmedThreadManager.consume();
        let r={...v.options,onOutcomeUnknown:n};
        const S=_.response,b=l.acceptedThread,next=true;
        return v.request.config.chat_workspace;
      }
    }
    globalThis.invoke=()=>send({getHostId:()=>"local"},{assertActive(){},threadCreation:new Manager()},{});`.replace("let r={...v.options,onOutcomeUnknown:n};","{let r={...v.options,onOutcomeUnknown:n};}");
  const sandbox = { desktopChatDraft: { enabled: true, choice: "studio" } };
  vm.runInNewContext(creation(source, change), sandbox);
  assert.equal(await sandbox.invoke(), "studio");
  assert.equal(sandbox.desktopChatDraft.choice, null);
});

test("only a successful automatic local start registers the returned ID for ongoing failover", async () => {
  const source = `
    async function send(e,t,n,i) {
      t.assertActive();let v=null!=i&&"dup"in i?1:0;
      const ee=0,_=0,O=null;
      return await Promise.resolve(t.threadCreation.createConversation(n,0,0,0,0,0,ee,_));null!=O&&e.updateConversationState();
    }
    class Manager {
      async createConversation(e,t,n,r,i,a,s,o){
        let l={canUsePrewarmedThread:false},v={method:"thread/start",request:{}},_={response:{thread:{id:expectedId}}};
        l.canUsePrewarmedThread&&this.params.prewarmedThreadManager.consume();
        {let r={...v.options,onOutcomeUnknown:n};}
        if(e.fail)throw Error("no start");
        const S=_.response,b=l.acceptedThread,next=true;
        return S;
      }
    }
    globalThis.run=(host,input)=>send({getHostId:()=>host},{assertActive(){},threadCreation:new Manager()},input);
  `;
  const ids=[];
  const sandbox={expectedId:id,desktopChatDraft:{enabled:true,automatic:true,choice:null},personalChatAccounts:{startAuto:async value=>ids.push(value)}};
  vm.runInNewContext(creation(source,change),sandbox);
  await sandbox.run("remote",{});
  await sandbox.run("local",{sideConversation:{}});
  await sandbox.run("local",{ephemeral:true});
  await assert.rejects(sandbox.run("local",{fail:true}),/no start/);
  assert.deepEqual(ids,[]);
  await sandbox.run("local",{});
  sandbox.desktopChatDraft.choice="studio";
  await sandbox.run("local",{});
  assert.deepEqual(ids,[id]);
});

const { reading } = require("./chat-profiles.cjs");
const { quotaTarget, profileDraft } = require("./chat-profiles-view.cjs");
const { composer } = require("./chat-profiles-adapter.cjs");
const profile = profiles(config)[1];
function snapshot(p = profile) {
  return { account_id: p.account, user_id: p.user, plan_type: "team", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: Math.ceil(Date.now()/1000) + 600 } }, credits: { has_credits: false }, spend_control: { reached: false } };
}
test("require verified included quota even with same-organization accounts and zero purchased credits", () => {
  const good = snapshot();
  assert.equal(reading(good, profile).available, true);
  assert.equal(reading({ ...good, user_id: "first" }, profile), null);
  for (const rate_limit of [{ allowed: false }, { allowed: undefined }, { limit_reached: true }, { secondary_window: { ...good.rate_limit.primary_window, used_percent: 100 } }]) {
    assert.equal(reading({ ...good, rate_limit: { ...good.rate_limit, ...rate_limit } }, profile).available, false);
  }
  for (const patch of [{ spend_control: { reached: true } }, { spend_control: { individual_limit: { remaining_percent: 0 } } }, { rate_limit_reached_type: { type: "workspace_owner_credits_depleted" } }]) {
    assert.equal(reading({ ...good, ...patch }, profile).available, false);
  }
});
test("Auto checks only its configured candidates, explicit selection stays pinned, and a switch requires the daemon's current alias", async t => {
  const { dir, file } = await fixture(t);
  let current = "business", requests = 0;
  const send = bridge(dir, async()=>false, async args => {
    assert.deepEqual(args, ["workspace", id]);
    return current;
  }, async (_h, _c, p) => {
    requests++;
    assert.equal(p.name, "studio");
    return reading(snapshot(p), p);
  });
  assert.equal(await send({}, "quota", null, "business"), null);
  assert.equal(await send({}, "quota", id, "studio"), null);
  assert.equal(await send({}, "quota", id, null), null);
  assert.equal(requests, 0);
  const auto = await send({}, "quota", null, null);
  assert.ok(auto.until > Date.now());
  assert.deepEqual(Object.keys(auto), ["until"]);
  assert.deepEqual(await send({}, "quota", null, "studio"), auto);
  current = "studio";
  assert.deepEqual(await send({}, "quota", id, null), auto);
  assert.equal(requests, 1);
  current = "business";
  assert.equal(await send({}, "quota", id, null), null);
  await fs.writeFile(file, JSON.stringify({ ...config, auto_select: ["business"] }));
  assert.equal(await send({}, "quota", null, null), null);
  await fs.writeFile(file, JSON.stringify({ ...config, enabled: false }));
  assert.equal(await send({}, "quota", null, "studio"), null);
});
test("discard readings after an in-flight move or a config edit", async t => {
  const { dir, file } = await fixture(t);
  for (const edit of [false, true]) {
    let current = "studio";
    const send = bridge(dir, async()=>false, async () => current, async () => {
      if (edit) await fs.writeFile(file, JSON.stringify({ ...config, enabled: false }));
      else current = "business";
      return reading(snapshot(), profile);
    });
    assert.equal(await send({}, "quota", id, null), null);
  }
});
test("main panes require an exact route and side panes use their own local chat ID", () => {
  const local = { pathname: "/local/" + id };
  const main = { kind: "local", placement: "main" };
  const check = (patch = {}) => {
    const {host, route, scope, conversation, remote, reasons} = { host: "local", route: local, scope: main, conversation: id, remote: false, reasons: "model-selection-unavailable,usage-limit", ...patch };
    return quotaTarget(host, route, scope, conversation, remote, reasons);
  };
  assert.equal(check(), id);
  assert.equal(check({ route: { pathname:"/" }, scope: { kind:"new" }, conversation: null }), null);
  const side={...main,placement:"side"};
  const other="aaaaaaaa-2222-3333-4444-555555555555";
  assert.equal(check({scope:side,conversation:other}),other);
  assert.equal(check({scope:side,conversation:null}),undefined);
  assert.equal(check({scope:side,conversation:"invalid"}),undefined);
  assert.equal(check({scope:side,conversation:other,remote:true}),undefined);
  for (const patch of [{host:"durable"}, {remote:true}, {conversation:"other"}, {route:{pathname:"/c/"+id}}, {route:{pathname:"/"}}, {reasons:"reserve-limit"}, {reasons:"model-usage-limit"}]) assert.equal(check(patch), undefined);
  assert.deepEqual(profileDraft("local", {}, { enabled:true, choice:null }), { enabled:true, choice:null });
  assert.equal(profileDraft("local", {sideConversation:{}}, { enabled:true }), null);
});
test("the adapted composer preserves unrelated restrictions and shares verified eligibility with the matching model picker only", () => {
  const input = `
    const a={c:()=>[]},s={_U:()=>true},rc={},o={jsx:(tag,props)=>props};
    function ru(e){let t,n=(0,a.c)(3);if(!(0,s._U)(rc,e.conversationId))return "model-menu";return "instant"}
    function wrapper(desktopManaged,desktopId,ak){let ai,desktopUI,desktopState,desktopOwnsRecovery=desktopManaged,rC=desktopId,ownerLimited=false,scopedQuota=false,desktopLimited=false;return ai=ak[768],ai}function fv(){}
    function footer(nY,Q){return {leadingActions:nY,modelControl:Q,}}
    function surface(f1,desktopManaged,desktopUI,desktopState,desktopLimited){return {ref:f1,className:"relative",children:[]}}
    function render(e) {
      const {submitDisabledReasons:a6,other}=e;
      const rO={hostId:"local"},rR={pathname:"/"},lz={value:{kind:"new"}},rC=null,r4=false,ry=false,lX=false,r7="local";
      let{imageGenerationLimit:iw,isUsageBannerEnabled:ix,sendBlocked:iA}=(()=>{
        const s={Ul:()=>true},tD={},g=null,S=(0,s.Ul)(tD.U),A=g??null;
        return {sendBlocked:S,isUsageBannerEnabled:true}
      })();
      const sp=null,iI=null;
      let xr=ix&&null==sp;
      return [a6,iA,xr];
    }`;
  const sandbox = { URLSearchParams, desktopAccountControls:{useAccounts:()=>sandbox.state,current:s=>s.choice,entry:s=>s.reading}, desktopChatDraft: { enabled:true, choice:null }, p:{useState:()=>[sandbox.proof],useEffect(){},createContext:()=>({Provider:{}}),useContext:()=>sandbox.context } };
  vm.runInNewContext(composer(input, change), sandbox);
  const verify = () => [...sandbox.render({submitDisabledReasons:"reserve-limit,usage-limit,environment-busy"})];
  assert.deepEqual(verify(), ["reserve-limit,usage-limit,environment-busy",true,true]);
  sandbox.proof={id:null,choice:null,until:Date.now()+5000};
  assert.deepEqual(verify(), ["reserve-limit,environment-busy",false,false]);
  sandbox.desktopChatDraft.choice="business";
  assert.deepEqual(verify(), ["reserve-limit,usage-limit,environment-busy",true,true]);
  sandbox.state={info:{enabled:true},meters:{owner:"business"},choice:"business",reading:{denied:true,until:Date.now()+5000}};
  assert.deepEqual(verify(), ["reserve-limit,usage-limit,environment-busy",true,false]);
  const mount=sandbox.surface(null,true,{Recovery:true},sandbox.state,true);
  assert.equal(mount["data-profile-composer"],true);
  sandbox.context={ui:{Recovery:true},state:sandbox.state,limited:true};
  assert.equal(sandbox.DesktopRecovery().limited,true);
  sandbox.state.busy=true;
  assert.match(verify()[0],/profile-switch-pending/);
  const model = conversationId => sandbox.ru({ conversationId });
  sandbox.context=sandbox.wrapper(false,id,[]).value;
  assert.equal(model(id),"instant");
  sandbox.context=sandbox.wrapper(true,id,[]).value;
  assert.equal(model(id),"model-menu");
  assert.equal(model("another"),"instant");
  assert.equal(model(null),"instant");
});
test("opening TJ and cancelling a switch keep verified controls during a slow read, while a real switch or expiry invalidates them", async () => {
  const { chatPicker, useChatQuota } = require("./chat-profiles-view.cjs");
  const window = new EventTarget(), document = Object.assign(new EventTarget(), { documentElement:{lang:"en"}, hidden:false });
  const pending = [], timers = new Map(), stateChanges = [];
  let proof, cleanup;
  const api = { quota: () => new Promise(resolve=>pending.push(resolve)), move: async()=>({cancelled:true}) };
  const sandbox = { Event, window, document, personalChatAccounts:api, Date:{now:()=>1000},
    setTimeout(f,delay){timers.set(f,delay);return f},clearTimeout(f){timers.delete(f)} };
  vm.runInNewContext([chatPicker,useChatQuota].join("\n"),sandbox);
  const React = {useState:()=>[proof,value=>{proof=value;stateChanges.push(value)}],useEffect:f=>{cleanup=f()}};
  sandbox.useChatQuota(React,id);
  const resolve = async value=>{pending.shift()(value);await new Promise(r=>setImmediate(r))};
  await resolve({until:31000});
  const verified = proof;
  assert.equal(proof.id,id);
  let index=0;
  const status={enabled:true,names:["business","studio"],current:"studio"};
  const pickerReact = {
    useState:()=>[[status,null,true,false,"",null][index++],()=>{}],useEffect:()=>{},useRef:()=>({current:null}),
    createElement:(type,props,...children)=>({type,props,children}),Fragment:"fragment"
  };
  const menu=sandbox.chatPicker({React:pickerReact,id,compact:true,api});
  stateChanges.length=0;
  menu.children[1].props.onClick();
  assert.equal(pending.length,1);
  assert.equal(proof,verified);
  const dialog=menu.children[2].children[0];
  await dialog.children.find(child=>child?.props?.key==="business").props.onClick();
  assert.equal(pending.length,2);
  assert.deepEqual(stateChanges,[]);
  await resolve(null);
  assert.equal(proof,verified);
  await resolve({until:31000});
  assert.equal(proof.id,id);
  window.dispatchEvent(new Event("desktop-accounts-changed"));
  assert.equal(proof,null);
  await resolve({until:31000});
  window.dispatchEvent(new Event("focus"));
  assert.equal(proof.id,id);
  const expire=[...timers].find(([,ms])=>ms===30000)[0];
  expire();
  assert.equal(proof,null);
  cleanup();
  await resolve({until:31000});
  assert.equal(proof,null);
  assert.equal(timers.size,0);
});

test("Auto ranks only verified eligible candidates by peak, other window, then configured order", () => {
  const {preferredProfile}=require("./chat-profiles.cjs");
  const entries=["first","second","third"].map((name,i)=>({name,available:true,until:101,score:[[60,10],[45,35],[45,15]][i]}));
  const names=entries.map(e=>e.name);
  assert.equal(preferredProfile(names,entries,100),"third");
  entries[2].score=[45,35];
  assert.equal(preferredProfile(names,entries,100),"second");
  assert.equal(preferredProfile(["third","second"],entries,100),"third");
  entries[1].available=false;
  assert.equal(preferredProfile(["second","first"],entries,100),"first");
  assert.equal(preferredProfile(names,entries,101),null);
});
test("meter reads are passive and one Auto click moves exactly the requested chat", async t => {
  const {dir}=await fixture(t);
  let current="business";
  const calls=[], confirms=[];
  const send=bridge(dir,async (_sender,op)=>{confirms.push(op);return false;},async args=>{
    calls.push(args);
    assert.equal(args[0],"workspace");
    assert.equal(args[1],id);
    return current=args[2]??current;
  },async (_home,_config,p)=>{
    const data=snapshot(p);
    if (p.name==="business") {
      data.rate_limit.allowed=false;
      data.rate_limit.primary_window.used_percent=100;
    }
    return reading(data,p);
  });
  const state=await send({},"meters");
  assert.equal(state.best,"studio");
  assert.equal(state.entries[0].windows[0].remaining,0);
  assert.equal(state.entries[1].windows[0].remaining,100);
  assert.equal(state.entries[0].denied,true);
  assert.doesNotMatch(JSON.stringify(state),/"user"|"account"|"org"|"first"/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await send({},"move",id,"business","@auto"),{current:"studio",follow:true});
  assert.deepEqual(await send({},"move",id,"studio","@auto"),{current:"studio",follow:true,retained:true});
  assert.deepEqual(confirms,[]);
  assert.deepEqual(calls.filter(a=>a.length===3),[["workspace",id,"studio"]]);
});
test("missing, stale or exhausted usage cannot trigger an automatic move", async t=>{
  const {dir}=await fixture(t);
  const calls=[];
  const send=bridge(dir,async()=>calls.push("confirm"),async args=>{calls.push(args);return "business"},async(_h,_c,p)=>{
    if(p.name==="business")return null;
    const data=snapshot(p);
    data.spend_control.reached=true;
    return reading(data,p);
  });
  assert.deepEqual(await send({},"move",id,"business","@auto"),{current:"business",follow:true,noCapacity:true});
  assert.deepEqual(calls,[["workspace",id]]);
});

test("the desktop and native daemon share a policy marker, and pinning the current alias removes it", async t=>{
  const {dir,file}=await fixture(t);
  const folder=join(dir,"chat-workspaces","threads");
  const mode=join(dir,"chat-workspaces","Auto assignments",id+".json");
  await fs.mkdir(folder,{recursive:true});
  await fs.writeFile(join(folder,id+".json"),JSON.stringify({workspace:"business",use_owner:true,account:"org",user:"first"}),{mode:0o600});
  const calls=[];
  const client=()=>bridge(dir,async()=>false,async args=>{calls.push(args);return "business";});
  assert.equal((await client()({},"startAuto",id)).follow,true);
  assert.equal((await client()({},"status",id)).follow,true);
  const marker=JSON.parse(await fs.readFile(mode));
  assert.equal(marker.thread,id);
  assert.equal(marker.current,"business");
  assert.match(marker.binding,/^[0-9a-f]{64}$/);
  assert.equal((await fs.stat(mode)).mode&0o777,0o600);
  await fs.writeFile(file, JSON.stringify({...config,auto_select:["business"]}));
  assert.equal((await client()({},"status",id)).follow,false);
  await fs.writeFile(file, JSON.stringify(config));
  assert.deepEqual(await client()({},"move",id,"business","business"),{current:"business",follow:false,retained:true});
  await assert.rejects(fs.access(mode),{code:"ENOENT"});
  assert.ok(calls.every(args=>args.length===2));
});
test("conversation navigation never paints the BU recovery banner on TJ while status, usage and proof settle", () => {
  const input = `
    const a={c:()=>[]},s={_U:()=>true},rc={},o={jsx:(tag,props)=>props,jsxs:(tag,props)=>props};
    function ru(e){let t,n=(0,a.c)(3);if(!(0,s._U)(rc,e.conversationId))return "model-menu";return "instant"}
    function footer(nY,Q){return {leadingActions:nY,modelControl:Q,}}
    function surface(f1,desktopManaged,desktopUI,desktopState,desktopLimited){return {ref:f1,className:"relative",children:[]}}
    function frame(e) {
      const {submitDisabledReasons:a6,other}=e;
      const rO={hostId:e.host??"local"},rR={pathname:"/local/"+e.route},lz={value:{kind:"local",placement:e.side?"side":"main"}},rC=e.shown,r4=false,ry=!!e.side,lX=false,r7="local";
      let{imageGenerationLimit:iw,isUsageBannerEnabled:ix,sendBlocked:iA}=(()=>{
        const s={Ul:()=>true},tD={},g=null,S=(0,s.Ul)(tD.U),A=g??null;
        return {imageGenerationLimit:e.image,isUsageBannerEnabled:true,sendBlocked:S}
      })();
      const iI=e.reading,sp=null;
      let xr=ix&&null==sp;
      let ai,ak={768:{legacy:xr,reason:a6,recovery:desktopLimited}};
      return ai=ak[768],ai}function fv(){}
  `;
  const sandbox={URLSearchParams,personalChatAccounts:{meters(){}},desktopAccountControls:{useAccounts:()=>sandbox.state,current:s=>s.info.current,entry:s=>s.reading},p:{useState:()=>[sandbox.proof],useEffect(){},createContext:()=>({Provider:{}}),useContext:()=>sandbox.context}};
  vm.runInNewContext(composer(input,change),sandbox);
  const prev="aaaaaaaa-2222-3333-4444-555555555555";
  const frame=patch=>sandbox.frame({route:id,shown:id,submitDisabledReasons:"usage-limit",reading:{rate_limit:{allowed:false},rate_limit_upsell:{metadata:{is_premium_recovery:true}}},...patch});
  const pending=[frame({shown:prev}),frame({}),frame({side:true,shown:prev}),frame({route:"unknown",reading:null})];
  assert.equal(frame({submitDisabledReasons:"",reading:null}).children.legacy,false);
  sandbox.state={unavailable:true};
  pending.push(frame({side:true}));
  sandbox.state={info:{enabled:true,current:null}};
  pending.push(frame({}));
  sandbox.state={info:{enabled:true,current:"studio"},meters:{owner:"business"}};
  pending.push(frame({}));
  for(const f of pending){
    assert.equal(f.children.legacy,false,"legacy BU banner flashed before per-chat verification");
    assert.equal(f.children.reason,"usage-limit","visual readiness must not authorize Send");
  }
  sandbox.proof={id,choice:null,until:Date.now()+5000};
  assert.equal(frame({}).children.reason,"");
  assert.equal(frame({side:true,shown:prev}).children.reason,"usage-limit");
  sandbox.proof={id:prev,choice:null,until:Date.now()+5000};
  assert.equal(frame({side:true,shown:prev}).children.reason,"");
  assert.equal(frame({}).children.reason,"usage-limit");
  assert.equal(frame({}).children.legacy,false);
  assert.equal(frame({image:{type:"image"}}).children.legacy,true);
  sandbox.proof=null;
  sandbox.state.info.current="business";
  assert.equal(frame({}).children.legacy,false);
  assert.equal(frame({}).children.recovery,true);
  sandbox.state.info.enabled=false;
  assert.equal(frame({}).children.legacy,true);
  assert.equal(frame({host:"durable"}).children.legacy,true);
});

test("project priority keeps recency ties and does not mutate source or promote unread errors",()=>{
  const { desktopProjectOrder }=require("./chat-profiles-adapter.cjs");
  const keys=Object.freeze(["idle","working","read","approve","running","ask","error","wait"]);
  const states={working:"active",running:"active",approve:"approval",ask:"input",read:"unread",error:"error",wait:"waiting"};
  assert.deepEqual(desktopProjectOrder(keys,k=>states[k]),["approve","ask","wait","working","running","idle","read","error"]);
  states.working="idle";
  assert.deepEqual(desktopProjectOrder(keys,k=>states[k]).slice(0,5),["approve","ask","wait","running","idle"]);
  assert.equal(desktopProjectOrder(keys,()=>"idle"),keys);
});

test("meters, quota and picker share a minute per account across panes and coalesce refreshes",async t=>{
  const {dir}=await fixture(t);
  const now=Date.now;
  let at=now(), calls=0, fail=false;
  Date.now=()=>at;
  t.after(()=>{Date.now=now});
  const handle=bridge(dir,null,async()=>"studio",async(_home,_config,p)=>{
    calls++;
    await new Promise(resolve=>setImmediate(resolve));
    return fail?null:reading(snapshot(p),p);
  });
  const read=()=>Promise.all([handle(null,"meters"),handle(null,"quota",id,null),handle(null,"usage")]);
  const [initial,proof]=await read();
  assert.equal(calls,2);
  assert.equal(proof.until,at+60000);
  assert.equal(initial.entries[1].until,proof.until);
  at+=50000;
  await read();
  assert.equal(calls,2);
  at+=5000;
  fail=true;
  assert.deepEqual((await read())[1],proof);
  assert.equal(calls,4);
  at+=5100;
  assert.equal((await read())[1],null);
  assert.equal(calls,4);
  at+=3100;
  fail=false;
  assert.ok((await read())[1].until>at);
  assert.equal(calls,6);
});
