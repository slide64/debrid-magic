/* Run: node --test tests/test_ui_selection.cjs (no external dependencies). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../backend/app/static/app.js"), "utf8");
const logic = source.slice(0, source.indexOf('app.addEventListener("click"'));
const context = vm.createContext({document: {getElementById: () => ({})}, localStorage: {getItem: () => null}, URL, Map, Set, AbortController});
vm.runInContext(logic, context);
const evaluate = expression => vm.runInContext(expression, context);
test("checkbox parent and folder select all descendants; partial batch keeps file paths", () => {
  const result = evaluate(`(() => {
    state.route = "magnets";
    const rec = {info:{id:11,statusCode:4}, all:false, selected:new Set(), files:[
      {source_link:"https://example.com/a",name:"a",relative_dir:"folder"},
      {source_link:"https://example.com/b",name:"b",relative_dir:"folder/nested"},
      {source_link:"https://example.com/c",name:"c",relative_dir:"other"}
    ]};
    state.torrents = new Map([["11",rec],["22",{info:{id:22,statusCode:4},all:true,selected:new Set(),files:null}]]);
    setTorrent(rec,true);
    const all = [selectedFile(rec,0),selectedFile(rec,1),selectedFile(rec,2)];
    setFiles(rec,descendants(rec,"folder"),false);
    return JSON.stringify({all, partial:[selectedFile(rec,0),selectedFile(rec,1),selectedFile(rec,2)], batch:selectionBatch()});
  })()`);
  const data = JSON.parse(result);
  assert.deepEqual(data.all,[true,true,true]);
  assert.deepEqual(data.partial,[false,false,true]);
  assert.deepEqual(data.batch.items,[{source_link:"https://example.com/c",filename:"c",relative_dir:"other"}]);
  assert.deepEqual(data.batch.torrents,["22"]);
});
test("link selection is independent of filtering and empty filenames are delegated to backend", () => {
  const result = evaluate(`(() => {
    state.route="links";
    state.links=[{link:"https://example.com/a",sources:["saved"],filename:"A"},{link:"https://example.com/b",sources:["history"],filename:""}];
    state.linkSource="history";
    state.linkSelection=new Set(state.links.map(l=>l.link));
    return JSON.stringify({visible:state.links.filter(linkMatch).length,batch:selectionBatch()});
  })()`);
  const data = JSON.parse(result);
  assert.equal(data.visible,1);
  assert.equal(data.batch.items.length,2);
  assert.equal(data.batch.items[1].filename,"");
});
test("arborescence uses folder hierarchy, preserves escaped labels", () => {
  const html = evaluate(`torrentFilesHtml({info:{id:7},files:[{name:"<script>alert(1)</script>",relative_dir:"a/b",size:5}]})`);
  assert.ok(html.includes('data-folder-select="a/b"'));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>"));
});
test("obsolete navigation scope cannot update current view", () => {
  const result = evaluate(`(() => {
    const old = {controller:new AbortController()};
    state.scope=old;
    const valid=alive(old);
    old.controller.abort();
    state.scope={controller:new AbortController()};
    return JSON.stringify({valid,old:alive(old)});
  })()`);
  assert.deepEqual(JSON.parse(result),{valid:true,old:false});
});
