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
test("refuse a simultaneous move and recheck after confirmation", async t => {
  const { dir } = await fixture(t);
  let release, ready, owner = "business";
  const waiting = new Promise(resolve => { ready = resolve; });
  const send = bridge(dir, () => new Promise(resolve => { release = resolve; ready(); }),
    async args => { assert.equal(args.length, 2); return owner; });
  const first = send({}, "move", id, "business", "studio");
  await waiting;
  assert.deepEqual(await send({}, "move", id, "business", "studio"), { unavailable: true });
  owner = "studio"; release(true);
  assert.deepEqual(await first, { stale: true });
});
test("cancel, CLI failure and usage failures do not leak data or change selection", async t => {
  const { dir } = await fixture(t);
  let allow = false;
  const send = bridge(dir, async () => allow, async a => {
    if (a.length === 3) throw Error("private exception");
    return "business";
  }, async () => { throw Error("secret"); });
  assert.deepEqual(await send({}, "move", id, "business", "studio"), { cancelled: true });
  allow = true;
  assert.deepEqual(await send({}, "move", id, "business", "studio"), { unavailable: true });
  assert.deepEqual(await send({}, "usage"), { business: null, studio: null });
  const status = await send({}, "status", id);
  assert.equal(status.current, "business");
  assert.doesNotMatch(JSON.stringify(status), /secret|first|second|org/);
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
