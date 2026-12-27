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

const anime = "@" + "a".repeat(32);
const films = "@" + "b".repeat(32);
const legacy = {id:"default", virtual_path:"", label:"Stockage local", kind:"local", available:true};
const namedA = {id:"a".repeat(32), virtual_path:anime, label:"Animes", kind:"local", available:true};
const namedB = {id:"b".repeat(32), virtual_path:films, label:"Films", kind:"local", available:true};

function pickerContext(locations, destination = "", recent = []) {
  const elements = new Map(), requests = [];
  function element(id) {
    if (!elements.has(id)) {
      const flags = new Set();
      elements.set(id, {innerHTML:"", textContent:"", disabled:false,
        classList:{add:k=>flags.add(k), remove:k=>flags.delete(k),
          toggle:(k,force)=>force?flags.add(k):flags.delete(k), contains:k=>flags.has(k)},
        setAttribute:()=>{}});
    }
    return elements.get(id);
  }
  const ctx=vm.createContext({
    document:{getElementById:element}, localStorage:{getItem:()=>destination},
    URL,Map,Set,AbortController,
    fetch:async url=>{
      requests.push(url);
      const data = url==="/api/locations" ? {locations,sources:[]} :
        url.startsWith("/api/storage/recent") ? {recent} :
        {path:decodeURIComponent(url.split("&path=")[1]),folders:[]};
      return {ok:true,json:async()=>data};
    }
  });
  vm.runInContext(logic,ctx);
  return {ctx,element,requests};
}
test("destination picker ignores legacy local root and keeps only named recent paths", async () => {
  const {ctx,element,requests}=pickerContext([legacy,namedA,namedB], "old-folder", ["old-folder",films]);
  await vm.runInContext('openFolder({items:[],torrents:["1"],summary:"1 torrent"})',ctx);
  assert.ok(element("picker-locations").innerHTML.includes("Animes"));
  assert.ok(element("picker-locations").innerHTML.includes("Films"));
  assert.ok(!element("picker-locations").innerHTML.includes("Stockage local"));
  assert.equal(element("folder-path").textContent,"Animes");
  assert.ok(requests.some(url=>url.includes(encodeURIComponent(anime))));
  assert.ok(!requests.some(url=>url.endsWith("old-folder")));
  assert.ok(element("recent-list").innerHTML.includes("Films"));
  assert.ok(!element("recent-list").innerHTML.includes("old-folder"));
  assert.equal(element("folder-choose").disabled,false);
});
test("last selected named folder is restored", async () => {
  const {ctx,element,requests}=pickerContext([legacy,namedA,namedB], films+"/Series");
  await vm.runInContext('openFolder({items:[],torrents:["1"],summary:"1 torrent"})',ctx);
  assert.equal(element("folder-path").textContent,"Films / Series");
  assert.ok(requests.some(url=>url.endsWith(encodeURIComponent(films+"/Series"))));
});
test("no named storage leaves only the PC download available and never opens default root", async () => {
  const {ctx,element,requests}=pickerContext([legacy]);
  await vm.runInContext('openFolder({items:[],torrents:["1"],summary:"1 torrent"})',ctx);
  assert.equal(element("picker-locations").innerHTML,"");
  assert.ok(element("folder-list").innerHTML.includes("Aucun stockage disponible"));
  assert.equal(element("folder-choose").disabled,true);
  assert.equal(element("folder-pc").disabled,false);
  assert.equal(element("folder-create-form").classList.contains("hidden"),true);
  assert.ok(!requests.some(url=>url.startsWith("/api/storage?")));
});
test("PC button is a green primary button", () => {
  const template=fs.readFileSync(path.join(__dirname,"../backend/app/templates/index.html"),"utf8");
  const css=fs.readFileSync(path.join(__dirname,"../backend/app/static/style.css"),"utf8");
  assert.match(template,/id="folder-pc" class="success"/);
  assert.match(css,/button\.success\s*\{\s*background:#15803d/);
});

test("explorer folder check propagates; clearing a file preserves its sibling but not parent deletion", () => {
  const result = evaluate(`(() => {
    const base="@"+ "c".repeat(32)+"/Album";
    state.explorerNodes=new Map(); state.explorerSelection=new Set();
    registerExplorerEntries([{path:base,name:"Album",type:"directory"}]);
    state.explorerNodes.get(base).children=registerExplorerEntries([
      {path:base+"/Clip",name:"Clip",type:"directory"},
      {path:base+"/photo.jpg",name:"photo.jpg",type:"file"}
    ]);
    state.explorerNodes.get(base+"/Clip").children=registerExplorerEntries([
      {path:base+"/Clip/a.mkv",name:"a.mkv",type:"file"},
      {path:base+"/Clip/b.mkv",name:"b.mkv",type:"file"}
    ]);
    setExplorerSelection(base,true);
    const inherited=explorerSelected(base+"/Clip/a.mkv");
    setExplorerSelection(base+"/Clip/a.mkv",false);
    const partial=[...state.explorerSelection].sort();
    const unchecked=!explorerSelected(base+"/Clip/a.mkv");
    setExplorerSelection(base,true);
    return JSON.stringify({inherited,unchecked,partial,checked:[...state.explorerSelection],base});
  })()`);
  const data=JSON.parse(result);
  assert.equal(data.inherited,true);
  assert.equal(data.unchecked,true);
  assert.deepEqual(data.partial,[data.base+"/Clip/b.mkv",data.base+"/photo.jpg"]);
  assert.deepEqual(data.checked,[data.base]);
});
test("explorer renders independent checkboxes and only expandable directories", () => {
  const html=evaluate(`explorerRows([{path:"@root/Folder",name:"<Folder>",type:"directory"},{path:"@root/f.txt",name:"f.txt",type:"file",size:5}])`);
  assert.equal((html.match(/data-explorer-check=/g)||[]).length,2);
  assert.equal((html.match(/data-explorer-expand=/g)||[]).length,1);
  assert.ok(html.includes("&lt;Folder&gt;"));
  assert.ok(!html.includes("<Folder>"));
});
test("local-only UI excludes historical network and default storages", () => {
  const result=evaluate(`JSON.stringify(namedLocations([{id:"default",kind:"local",virtual_path:""},{id:"nfs",kind:"nfs",virtual_path:"@nfs"},{id:"smb",kind:"smb",virtual_path:"@smb"},{id:"films",kind:"local",virtual_path:"@films"}]).map(x=>x.id))`);
  assert.deepEqual(JSON.parse(result),["films"]);
});
test("light is the default palette and removed explorer controls are absent", () => {
  const template=fs.readFileSync(path.join(__dirname,"../backend/app/templates/index.html"),"utf8");
  const css=fs.readFileSync(path.join(__dirname,"../backend/app/static/style.css"),"utf8");
  assert.match(css,/:root\{color-scheme:light/);
  assert.match(css,/:root\[data-theme="dark"\]\{color-scheme:dark/);
  assert.match(template,/id="theme-toggle"/);
  for (const obsolete of ["explorer-file-pc","explorer-favorite","explorer-destination","menu-favorite","location-remote","location-smb"]) {
    assert.ok(!source.includes(obsolete),obsolete);
    assert.ok(!template.includes(obsolete),obsolete);
  }
});

test("ordinary click replaces, Ctrl toggles, Shift selects visible range, Ctrl+Shift extends", () => {
  const result=evaluate(`(() => {
    state.route="links";
    state.links=["a","b","c","d","e"].map(link=>({link}));
    state.linkSelection=new Set(); state.selectionAnchor=null;
    const boxes=state.links.map((_,i)=>({dataset:{linkIndex:String(i)},disabled:false}));
    const originalVisible=visibleChecks, originalSync=syncRows;
    visibleChecks=()=>[boxes[0],boxes[1],boxes[3],boxes[4]]; syncRows=()=>{};
    try {
      selectRow(boxes[0]); selectRow(boxes[3],{shift:true});
      const range=[...state.linkSelection];
      selectRow(boxes[1],{ctrl:true});
      const toggle=[...state.linkSelection];
      selectRow(boxes[4],{ctrl:true,shift:true});
      const add=[...state.linkSelection];
      selectRow(boxes[4]);
      return JSON.stringify({range,toggle,add,single:[...state.linkSelection]});
    } finally { visibleChecks=originalVisible; syncRows=originalSync; }
  })()`);
  const data=JSON.parse(result);
  assert.deepEqual(data.range,["a","b","d"]);
  assert.deepEqual(data.toggle,["a","d"]);
  assert.deepEqual(data.add,["a","d","b","e"]);
  assert.deepEqual(data.single,["e"]);
});
test("Ctrl deselecting a selected torrent folder child preserves its siblings", () => {
  const result=evaluate(`(() => {
    state.route="magnets"; state.selectionAnchor=null;
    const rec={info:{id:"1"},all:true,selected:new Set(),files:[{relative_dir:"folder"},{relative_dir:"folder"},{relative_dir:"other"}]};
    state.torrents=new Map([["1",rec]]);
    const original=syncRows; syncRows=()=>{};
    try { selectRow({dataset:{fileSelect:"1",owner:"1"}},{ctrl:true}); return JSON.stringify([...rec.selected]); }
    finally {syncRows=original;}
  })()`);
  assert.deepEqual(JSON.parse(result),[0,2]);
});
test("move picker chooses another named storage, not same parent or descendant", async () => {
  const {ctx,element,requests}=pickerContext([legacy,namedA,namedB]);
  await vm.runInContext(`(async()=>{await loadLocations();state.movePaths=["${anime}/folder"];await browseMove("${anime}");})()`,ctx);
  assert.equal(element("move-choose").disabled,true);
  await vm.runInContext(`browseMove("${films}")`,ctx);
  assert.equal(element("move-choose").disabled,false);
  assert.equal(element("move-current").textContent,"Films");
  assert.ok(requests.some(url=>url.includes(encodeURIComponent(films))));
  assert.equal(vm.runInContext(`moveDestinationAllowed("${anime}/folder/sub")`,ctx),false);
});
test("batch download actions are restricted to applicable download states", () => {
  assert.equal(evaluate('downloadActionFor({status:"active"},"pause")'),"pause");
  assert.equal(evaluate('downloadActionFor({status:"complete"},"pause")'),null);
  assert.equal(evaluate('downloadActionFor({status:"complete"},"remove")'),"purge");
  assert.equal(evaluate('downloadActionFor({state:"processing"},"remove")'),null);
  assert.equal(evaluate('downloadActionFor({state:"error"},"retry")'),"retry");
});
test("PC file selection supports click and modifiers", () => {
  const {ctx,element}=pickerContext([]);
  const boxes=[0,1,2,3].map(i=>({dataset:{browserCheck:String(i)},disabled:false}));
  element("browser-files").querySelectorAll=()=>boxes;
  ctx.boxes=boxes;
  const result=vm.runInContext(`(() => {
    state.browserFiles=boxes.map((_,i)=>({name:String(i)})); state.browserSelection=new Set([0,1,2,3]);
    const original=syncBrowserChecks; syncBrowserChecks=()=>{};
    try {
      selectBrowserRow(boxes[1],{}); selectBrowserRow(boxes[3],{shiftKey:true});
      const range=[...state.browserSelection];
      selectBrowserRow(boxes[2],{ctrlKey:true});
      return JSON.stringify({range,after:[...state.browserSelection]});
    } finally {syncBrowserChecks=original;}
  })()`,ctx);
  assert.deepEqual(JSON.parse(result),{range:[1,2,3],after:[1,3]});
});

test("move picker can create a folder in the source parent and auto-open the new destination", async () => {
  const {ctx,element,requests}=pickerContext([legacy,namedA,namedB]);
  ctx.FormData=FormData;
  const fetch=ctx.fetch;
  ctx.fetch=async (url,options)=>{
    if(url==="/api/storage/directories"){
      assert.equal(options.method,"POST");
      assert.equal(options.body.get("parent"),anime);
      assert.equal(options.body.get("name"),"Nouveau");
      return {ok:true,json:async()=>({ok:true,path:anime+"/Nouveau"})};
    }
    return fetch(url,options);
  };
  await vm.runInContext(`(async()=>{toast=()=>{};await loadLocations();state.movePaths=["${anime}/film.mkv"];await browseMove("${anime}");})()`,ctx);
  assert.equal(element("move-choose").disabled,true);
  assert.equal(element("move-create-form").classList.contains("hidden"),false);
  assert.equal(element("move-create-button").disabled,false);
  element("move-folder-name").value="Nouveau";
  await vm.runInContext("createMoveFolder()",ctx);
  assert.equal(element("move-current").textContent,"Animes / Nouveau");
  assert.equal(element("move-choose").disabled,false);
  assert.equal(element("move-folder-name").value,"");
  assert.equal(vm.runInContext("state.movePaths[0]",ctx),anime+"/film.mkv");
  assert.ok(requests.some(url=>url.endsWith(encodeURIComponent(anime+"/Nouveau"))));
});
test("move picker prevents creation inside a selected directory or an unavailable storage", async () => {
  const {ctx,element}=pickerContext([legacy,namedA,namedB]);
  await vm.runInContext(`(async()=>{await loadLocations();state.movePaths=["${anime}/folder"];await browseMove("${anime}/folder");})()`,ctx);
  assert.equal(element("move-create-form").classList.contains("hidden"),true);
  assert.equal(element("move-create-button").disabled,true);
  await vm.runInContext('browseMove("invalid")',ctx);
  assert.equal(element("move-create-form").classList.contains("hidden"),true);
});
test("failed folder creation retains the selected destination and permits retry", async () => {
  const {ctx,element}=pickerContext([legacy,namedA,namedB]);
  ctx.FormData=FormData;
  const fetch=ctx.fetch;
  ctx.fetch=async (url,options)=>url==="/api/storage/directories" ?
    {ok:false,status:400,json:async()=>({ok:false,error:"Un élément porte déjà ce nom."})} : fetch(url,options);
  await vm.runInContext(`(async()=>{toast=()=>{};await loadLocations();state.movePaths=["${anime}/film.mkv"];await browseMove("${films}");})()`,ctx);
  element("move-folder-name").value="Existant";
  await vm.runInContext("createMoveFolder()",ctx);
  assert.equal(element("move-current").textContent,"Films");
  assert.equal(element("move-create-button").disabled,false);
  assert.equal(element("move-folder-name").value,"Existant");
  assert.equal(element("move-choose").disabled,false);
});
test("failed batch result is concise and detailed paths remain in a collapsed list", () => {
  const result=evaluate(`(() => {
    const job={id:"test",state:"done",moved:[],error:"",failed:Array.from({length:60},(_,i)=>({path:"film-"+i,error:"[Errno 22] <Invalid>"}))};
    return JSON.stringify({summary:moveResultSummary(job),html:moveResultHtml(job)});
  })()`);
  const data=JSON.parse(result);
  assert.equal(data.summary,"0 éléments déplacés · 60 échecs");
  assert.ok(data.html.includes("<details class=\"move-result-details\">"));
  assert.ok(!data.html.includes("<details open"));
  assert.ok(data.html.includes("film-59"));
  assert.ok(data.html.includes("&lt;Invalid&gt;"));
  assert.ok(!data.html.includes("<Invalid>"));
});
test("archive actions apply only to selected archive files, not folders or videos", () => {
  const result=evaluate(`(() => {
    const entries=[{path:"a",name:"Movie.RAR",type:"file"},{path:"b",name:"pack.7z.002",type:"file"},{path:"c",name:"episode.mkv",type:"file"},{path:"d",name:"Folder.zip",type:"directory"},{path:"e",name:"data.tar.zst",type:"file"}];
    state.explorerNodes=new Map();
    registerExplorerEntries(entries);
    state.explorerSelection=new Set(entries.map(entry=>entry.path));
    return JSON.stringify(selectedArchives());
  })()`);
  assert.deepEqual(JSON.parse(result),["a","b","e"]);
});
test("extract picker defaults to same folder, creates archive folders and retains selection", async () => {
  const {ctx,element}=pickerContext([legacy,namedA,namedB]);
  await vm.runInContext(`(async()=>{await loadLocations();state.folder="${films}";state.explorerSelection=new Set(["${films}/test.zip"]);registerExplorerEntries([{path:"${films}/test.zip",name:"test.zip",type:"file"}]);await openMovePicker("extract");})()`,ctx);
  assert.equal(element("move-title").textContent,"Décompresser vers…");
  assert.equal(element("move-choose").textContent,"▤ Décompresser ici");
  assert.equal(element("move-choose").disabled,false);
  assert.ok(element("move-hint").textContent.includes("origin"));
  assert.equal(vm.runInContext("state.movePaths[0]",ctx),films+"/test.zip");
});
test("extraction uses distinct endpoint and a compact result message", async () => {
  const {ctx}=pickerContext([legacy,namedA,namedB]);
  const originalFetch=ctx.fetch;
  let captured;
  ctx.fetch=async (url,options)=>{
    if(url==="/api/storage/extract-batch"){
      const body=JSON.parse(options.body); captured={url,body};
      return {ok:true,json:async()=>({ok:true,job:{id:"1",state:"running",operation:"extract",total:1,moved:[],failed:[],current:"",destination:body.destination}})};
    }
    return originalFetch(url,options);
  };
  const result=await vm.runInContext(`(async()=>{
    await loadLocations();state.folder="${films}";state.explorerSelection=new Set(["${films}/test.zip"]);registerExplorerEntries([{path:"${films}/test.zip",name:"test.zip",type:"file"}]);
    await openMovePicker("extract");
    askConfirm=async()=>true;
    renderMoveStatus=()=>{};toast=()=>{};pollMove=()=>{};
    await submitMove();
    return moveResultSummary({operation:"extract",moved:["x"],failed:[],error:""});
  })()`,ctx);
  assert.equal(captured.url,"/api/storage/extract-batch");
  assert.equal(captured.body.destination,films);
  assert.equal(result,"1 archive décompressée");
});
test("only whole visible torrent selection can be deleted, including non-ready torrents", () => {
  const result=evaluate(`(() => {
    state.route="magnets";state.torrentFilter="visible";
    state.torrents=new Map([
      ["1",{info:{id:1,filename:"visible ready",statusCode:4},all:true,selected:new Set()}],
      ["2",{info:{id:2,filename:"visible failed",statusCode:6},all:true,selected:new Set()}],
      ["3",{info:{id:3,filename:"visible partial",statusCode:4},all:false,selected:new Set([0]),files:[{source_link:"https://example.com/a",name:"a"}]}],
      ["4",{info:{id:4,filename:"hidden",statusCode:4},all:true,selected:new Set()}]
    ]);
    return JSON.stringify({delete:selectedTorrentDeletes().map(rec=>rec.info.id),download:selectionBatch().torrents,failedHtml:torrentRow(state.torrents.get("2"))});
  })()`);
  const data=JSON.parse(result);
  assert.deepEqual(data.delete,[1,2]);
  assert.deepEqual(data.download,["1","4"]);
  assert.match(data.failedHtml,/data-check-torrent="2"\s*>/);
});
test("saved deletion never treats history-only links or the history view as bookmarks", () => {
  const result=evaluate(`(() => {
    state.route="links";state.linkFilter="";state.linkSource="all";
    state.links=[{link:"a",sources:["saved"]},{link:"b",sources:["history"]},{link:"c",sources:["saved","history"]}];
    state.linkSelection=new Set(["a","b","c"]);
    const all=selectedSavedDeletes().map(link=>link.link);
    state.linkSource="history";
    return JSON.stringify({all,history:selectedSavedDeletes()});
  })()`);
  assert.deepEqual(JSON.parse(result),{all:["a","c"],history:[]});
});
test("remote link deletion calls only the saved links endpoint and preserves the history entry", async () => {
  const {ctx}=pickerContext([]);
  let requests=[];
  ctx.fetch=async (url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,json:async()=>({ok:true,deleted:["https://example.com/a"]})};
  };
  const result=await vm.runInContext(`(async()=>{
    state.route="links";state.scope={controller:new AbortController()};state.linkSource="all";
    state.links=[{link:"https://example.com/a",sources:["saved","history"]},{link:"https://example.com/b",sources:["history"]}];
    state.linkSelection=new Set(state.links.map(link=>link.link));
    askConfirm=async()=>true;updateSelection=()=>{};renderLinks=()=>{};toast=()=>{};navigate=()=>{};
    await deleteRemoteSelection();
    return JSON.stringify(state.links);
  })()`,ctx);
  assert.deepEqual(requests,[{url:"/api/links/delete-batch",body:{links:["https://example.com/a"]}}]);
  assert.deepEqual(JSON.parse(result),[{link:"https://example.com/a",sources:["history"]},{link:"https://example.com/b",sources:["history"]}]);
});
test("history purge requires its own confirmation and preserves saved links", async () => {
  const {ctx}=pickerContext([]);
  let requests=[];
  ctx.fetch=async (url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,json:async()=>({ok:true})};
  };
  const result=await vm.runInContext(`(async()=>{
    state.route="links";state.scope={controller:new AbortController()};state.linkSource="history";
    state.links=[{link:"a",sources:["saved","history"]},{link:"b",sources:["history"]}];
    state.linkSelection=new Set(["b"]);updateSelection=()=>{};toast=()=>{};navigate=()=>{};
    askConfirm=async()=>false;await purgeRemoteHistory();
    askConfirm=async()=>true;await purgeRemoteHistory();
    return JSON.stringify(state.links);
  })()`,ctx);
  assert.deepEqual(requests,[{url:"/api/links/history/purge",body:{confirm_all:true}}]);
  assert.deepEqual(JSON.parse(result),[{link:"a",sources:["saved"]}]);
});
