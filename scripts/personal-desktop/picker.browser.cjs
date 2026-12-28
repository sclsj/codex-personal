"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { join, dirname } = require("node:path");
const { chatPicker } = require("./chat-profiles-view.cjs");
test("render disabled, automatic, pinned, failed and successful switches", { timeout: 50000 }, async t => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 520, height: 510 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.setContent('<html lang="en"><body><main></main></body></html>');
  for (const pkg of ["react","react-dom"]) await page.addScriptTag({ path: join(dirname(require.resolve(pkg)), "umd", pkg + ".production.min.js") });
  await page.addScriptTag({ content: chatPicker.toString() + `
    const root=ReactDOM.createRoot(document.querySelector("main"));
    let current="business", enabled=false, fail=true;
    const api={
      status:async()=>({names:["business","studio"],automatic:true,current,enabled}),
      usage:async()=>({business:[{minutes:300,remaining:42,reset:2100000000}],studio:null}),
      enable:async()=>({enabled:enabled=true}),
      move:async(id,from,to)=>fail?{unavailable:true}:{current:current=to}
    };
    function show(id){root.render(React.createElement(chatPicker,{key:id??"new",React,id,compact:true,api,fallback:"Owner meter"}))}
    show(null);` });
  const open = () => page.locator('[aria-haspopup="dialog"]').click();
  await open();
  await page.getByText(/42% left/).waitFor();
  await page.getByText("Usage unavailable").waitFor();
  await page.getByText(/Enable per-chat/).click();
  await page.getByText("Owner meter").waitFor({ state: "hidden" });
  await open();
  await page.getByText("studio", { exact: true }).click();
  assert.equal(await page.evaluate(() => window.desktopChatDraft.choice), "studio");
  await page.evaluate(() => show("existing"));
  await page.getByTitle("Chat account · business").waitFor();
  await open();
  await page.getByText("studio", { exact: true }).click();
  await page.getByText(/Could not confirm/).waitFor();
  await page.evaluate(() => { fail=false; });
  await page.getByText("studio", { exact: true }).click();
  await page.getByTitle("Chat account · studio").waitFor();
  await open();
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({state:"hidden"});
  assert.deepEqual(errors, []);
});
