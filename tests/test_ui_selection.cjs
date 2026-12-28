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
    state.links=[{link:"https://example.com/a",sources:["saved"],filename:"A"},{link:"https://example.com/b",sources:["saved"],filename:""}];
    state.linkFilter="A";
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
test("saved deletion is limited to visible selected links", () => {
  const result=evaluate(`(() => {
    state.route="links";state.linkFilter="visible";
    state.links=[{link:"a",filename:"visible a",sources:["saved"]},{link:"b",filename:"hidden b",sources:["saved"]},{link:"c",filename:"visible c",sources:["saved"]}];
    state.linkSelection=new Set(["a","b"]);
    return JSON.stringify(selectedSavedDeletes().map(link=>link.link));
  })()`);
  assert.deepEqual(JSON.parse(result),["a"]);
});
test("remote link deletion removes the deleted saved link from the list", async () => {
  const {ctx}=pickerContext([]);
  let requests=[];
  ctx.fetch=async (url,options)=>{
    requests.push({url,body:JSON.parse(options.body)});
    return {ok:true,json:async()=>({ok:true,deleted:["https://example.com/a"]})};
  };
  const result=await vm.runInContext(`(async()=>{
    state.route="links";state.scope={controller:new AbortController()};
    state.links=[{link:"https://example.com/a",sources:["saved"]},{link:"https://example.com/b",sources:["saved"]}];
    state.linkSelection=new Set(["https://example.com/a"]);
    askConfirm=async()=>true;updateSelection=()=>{};renderLinks=()=>{};toast=()=>{};navigate=()=>{};
    await deleteRemoteSelection();
    return JSON.stringify(state.links);
  })()`,ctx);
  assert.deepEqual(requests,[{url:"/api/links/delete-batch",body:{links:["https://example.com/a"]}}]);
  assert.deepEqual(JSON.parse(result),[{link:"https://example.com/b",sources:["saved"]}]);
});
test("link list has no history tabs or purge button and ignores old history-only entries", async () => {
  const {ctx}=pickerContext([]);
  const requests=[];
  ctx.fetch=async url=>{
    requests.push(url);
    return {ok:true,json:async()=>({ok:true,links:[{link:"a",sources:["saved","history"]},{link:"b",sources:["history"]},{link:"c",sources:["saved"]}]})};
  };
  const result=await vm.runInContext(`(async()=>{
    state.route="links";state.scope={controller:new AbortController()};
    setHeader=()=>{};loading=()=>{};renderLinks=()=>{};toast=()=>{};errorView=error=>{throw error;};
    await links(state.scope,true);
    return JSON.stringify({links:state.links.map(link=>link.link),toolbar:selectionToolbar("links","")});
  })()`,ctx);
  const data=JSON.parse(result);
  assert.deepEqual(requests,["/api/links"]);
  assert.deepEqual(data.links,["a","c"]);
  assert.doesNotMatch(data.toolbar,/historique|history|source-tabs/i);
  assert.match(data.toolbar,/id="batch-delete"/);
});

test("PC batch captures torrent names and partial file metadata without altering server items",()=>{
  const data=JSON.parse(evaluate(`(()=>{
    state.route="magnets";
    state.torrents=new Map([
      ["42",{info:{id:42,statusCode:4,filename:"Mon torrent"},all:false,selected:new Set([0]),files:[{source_link:"https://example.com/a",name:"a.txt",relative_dir:"folder",size:9}]}],
      ["43",{info:{id:43,statusCode:4,filename:"Autre"},all:true,selected:new Set()}]
    ]);
    return JSON.stringify(selectionBatch());
  })()`));
  assert.deepEqual(data.torrentNames,{"42":"Mon torrent","43":"Autre"});
  assert.deepEqual(data.browserItems,[{source_link:"https://example.com/a",filename:"a.txt",relative_dir:"folder",torrent:"42",size:9}]);
  assert.deepEqual(data.items,[{source_link:"https://example.com/a",filename:"a.txt",relative_dir:"folder"}]);
  assert.deepEqual(data.torrents,["43"]);
});

class TestDirectory {
  constructor() {this.entries=new Map();}
  async *keys(){yield* this.entries.keys();}
  async getDirectoryHandle(name,{create=false}={}){
    let node=this.entries.get(name);
    if(!node && create){node=new TestDirectory();this.entries.set(name,node);}
    if(!node)throw new DOMException("missing","NotFoundError");
    if(!(node instanceof TestDirectory))throw new DOMException("file","TypeMismatchError");
    return node;
  }
  async getFileHandle(name,{create=false}={}){
    let node=this.entries.get(name);
    if(!node && create){node={chunks:[],closed:false,aborted:false};this.entries.set(name,node);}
    if(!node)throw new DOMException("missing","NotFoundError");
    if(node instanceof TestDirectory)throw new DOMException("folder","TypeMismatchError");
    return {createWritable:async()=>({write:async data=>node.chunks.push(...data),close:async()=>{node.closed=true;},abort:async()=>{node.aborted=true;}})};
  }
  async removeEntry(name){this.entries.delete(name);}
}

function localDownloadContext(files,root){
  const {ctx}=pickerContext([]);
  ctx.DOMException=DOMException;
  let pickCount=0; const paths=[],progress=[];
  ctx.window={isSecureContext:true,showDirectoryPicker:async opts=>{pickCount++;assert.equal(opts.mode,"readwrite");return root;}};
  ctx.fetch=async (url,options)=>{
    paths.push(url);assert.ok(options.signal);
    return new Response(new Uint8Array([1,2,3]),{headers:{"content-length":"3"}});
  };
  ctx.files=files;ctx.progress=progress;
  vm.runInContext(`state.browserFiles=files; state.browserSelection=new Set(files.map((_,i)=>i));
    syncBrowserChecks=()=>{}; browserProgress=(...args)=>progress.push(args); toast=()=>{};`,ctx);
  return {ctx,paths,progress,picks:()=>pickCount};
}

test("one native folder picker writes a torrent hierarchy, without overwriting existing folders",async()=>{
  const root=new TestDirectory();
  const original=await root.getDirectoryHandle("Mon torrent",{create:true});
  await original.getFileHandle("a.txt",{create:true});
  const files=[{name:"a.txt",path:"Mon torrent",size:3,url:"/a"},
               {name:"b.txt",path:"Mon torrent/Sous-dossier",size:3,url:"/b"}];
  const {ctx,paths,progress,picks}=localDownloadContext(files,root);
  await vm.runInContext("downloadBrowserAll()",ctx);
  assert.equal(picks(),1);
  assert.deepEqual(paths,["/a","/b"]);
  assert.deepEqual(original.entries.get("a.txt").chunks,[]);
  const target=root.entries.get("Mon torrent (2)");
  assert.deepEqual(target.entries.get("a.txt").chunks,[1,2,3]);
  assert.deepEqual(target.entries.get("Sous-dossier").entries.get("b.txt").chunks,[1,2,3]);
  assert.equal(target.entries.get("a.txt").closed,true);
  assert.deepEqual(Array.from(progress.at(-1).slice(0,4)),[2,2,6,6]);
  assert.equal(vm.runInContext("state.browserSelection.size",ctx),0);
});

test("incomplete PC file is removed, prior successful file is kept",async()=>{
  const root=new TestDirectory(),files=[{name:"a.txt",path:"Torrent",size:3,url:"/a"},{name:"b.txt",path:"Torrent",size:4,url:"/b"}];
  const {ctx,progress}=localDownloadContext(files,root);
  ctx.fetch=async url=>new Response(new Uint8Array([1,2,3]),{headers:{"content-length":url==="/a"?"3":"4"}});
  await vm.runInContext("downloadBrowserAll()",ctx);
  const target=root.entries.get("Torrent");
  assert.equal(target.entries.get("a.txt").closed,true);
  assert.equal(target.entries.has("b.txt"),false);
  assert.deepEqual(Array.from(progress.at(-1).slice(0,2)),[1,2]);
  assert.equal(vm.runInContext("state.browserSelection.has(1)",ctx),true);
});

test("PC directory picker cancellation does not trigger a transfer",async()=>{
  const {ctx,paths}=localDownloadContext([{name:"a",path:"Torrent",url:"/a"}],new TestDirectory());
  ctx.window.showDirectoryPicker=async()=>{throw new DOMException("cancelled","AbortError");};
  await vm.runInContext("downloadBrowserAll()",ctx);
  assert.deepEqual(paths,[]);
  assert.equal(vm.runInContext("state.browserBusy",ctx),false);
  assert.equal(vm.runInContext("state.browserSelection.size",ctx),1);
});

test("HTTP group download launches one ZIP and sends only selected file tokens",async()=>{
  const {ctx}=pickerContext([]);
  const requests=[],clicks=[];
  ctx.window={isSecureContext:false};
  ctx.setTimeout=callback=>callback();
  ctx.document.createElement=()=>({click(){clicks.push({href:this.href,download:this.download});},remove(){}});
  ctx.document.body={appendChild(){}};
  ctx.fetch=async (url,options)=>{
    requests.push({url,body:options?.body ? JSON.parse(options.body) : null});
    const data=url.endsWith("/status")?{ok:true,state:"complete",bytes:3,done:1,total:1,size:3}:{ok:true,name:"Torrent.zip",url:"/api/browser-downloads/archive/abcd"};
    return {ok:true,json:async()=>data};
  };
  await vm.runInContext(`(async()=>{
    state.browserFiles=[{token:"one"},{token:"two"}];state.browserSelection=new Set([1]);
    syncBrowserChecks=()=>{};browserProgress=()=>{};toast=()=>{};
    await downloadBrowserAll();
  })()`,ctx);
  assert.deepEqual(requests,[{url:"/api/browser-downloads/archive",body:{tokens:["two"]}},{url:"/api/browser-downloads/archive/abcd/status",body:null}]);
  assert.deepEqual(clicks,[{href:"/api/browser-downloads/archive/abcd",download:"Torrent.zip"}]);
});

test("torrent title is selectable native text, not an interactive button",()=>{
  const html=evaluate(`torrentRow({info:{id:5,filename:"Titre <test>",statusCode:4},all:false,selected:new Set()})`);
  assert.match(html,/<span class="torrent-name grow">Titre &lt;test&gt;<\/span>/);
  assert.match(html,/data-expand="5"/);
  assert.doesNotMatch(html,/data-select-name/);
  const css=fs.readFileSync(path.join(__dirname,"../backend/app/static/style.css"),"utf8");
  assert.match(css,/\.torrent-name,\.copy-text\{[^}]*user-select:text/);
  assert.doesNotMatch(css,/user-select\s*:\s*none/);
});

test("dragging or double-clicking torrent text preserves native selection; row selection still works",()=>{
  const {ctx}=pickerContext([]);
  const data=JSON.parse(vm.runInContext(`(()=>{
    const box={dataset:{checkTorrent:"5"}};
    const name={};
    const row={matches:()=>false,querySelector:()=>box};
    const target={matches:()=>false,closest:s=>s===copyTextSelector?name:s.includes(".torrent-row")?row:null};
    const calls=[];let prevented=0,cleared=0,hasText=true;
    document.getSelection=()=>({isCollapsed:!hasText,containsNode:n=>n===row,removeAllRanges:()=>{cleared++;hasText=false;}});
    selectRow=(box,opts)=>calls.push({shift:!!opts.shift,ctrl:!!opts.ctrl});
    const click=opts=>handleRowClick({target,detail:1,preventDefault:()=>{prevented++;},...opts});
    click({}); // drag left a range
    hasText=false;
    click({detail:2}); // native double-click word selection
    const before={calls:calls.length,prevented,cleared};
    click({}); // ordinary row click
    hasText=true;
    click({ctrlKey:true});
    click({shiftKey:true});
    return JSON.stringify({before,calls,prevented,cleared});
  })()`,ctx));
  assert.deepEqual(data.before,{calls:0,prevented:0,cleared:0});
  assert.deepEqual(data.calls,[{shift:false,ctrl:false},{shift:false,ctrl:true},{shift:true,ctrl:false}]);
  assert.equal(data.prevented,2);
  assert.equal(data.cleared,1);
});

test("explorer names, torrent children and download data are native copyable text",()=>{
  const ex=evaluate(`explorerRows([{path:"@root/Film",name:"Film",type:"directory"},{path:"@root/file",name:"video.mkv",type:"file",size:9}])`);
  assert.match(ex,/<span class="explorer-name copy-text" title="Film">Film<\/span>/);
  assert.match(ex,/data-explorer-open="@root\/Film"/);
  assert.match(ex,/data-explorer-expand="@root\/Film"/);
  assert.match(ex,/<strong class="copy-text" title="video.mkv">video.mkv<\/strong>/);
  const tree=evaluate(`torrentFilesHtml({info:{id:5},files:[{name:"video.mkv",relative_dir:"Film",size:9}]})`);
  assert.match(tree,/<strong class="copy-text">Film<\/strong>/);
  assert.match(tree,/<span class="grow copy-text">video.mkv<\/span>/);
  const download=evaluate(`downloadHtml({gid:"x",files:[{path:"/Film/video.mkv"}],status:"active"})`);
  assert.match(download,/<div class="grow copy-text"><strong>video.mkv<\/strong>/);
});

test("text drag in every list does not change selected rows or toggle a torrent folder",()=>{
  const {ctx}=pickerContext([]);
  const data=JSON.parse(vm.runInContext(`(()=>{
    const results=[];
    for (const kind of [".torrent-row",".tree-file","summary",".explorer-row",".download-card"]) {
      const row={matches:s=>s===kind,querySelector:()=>({dataset:{}})};
      const target={matches:()=>false,closest:s=>s===copyTextSelector?{}:s.startsWith(".explorer-row,")?row:null};
      let changed=0,prevented=0;
      document.getSelection=()=>({isCollapsed:false,containsNode:n=>n===row});
      selectRow=()=>changed++;
      const consumed=handleRowClick({target,detail:1,preventDefault:()=>prevented++});
      results.push({kind,changed,prevented,consumed});
    }
    return JSON.stringify(results);
  })()`,ctx));
  assert.equal(data.length,5);
  for(const entry of data) {
    assert.equal(entry.changed,0);
    assert.equal(entry.consumed,true);
    assert.equal(entry.prevented,entry.kind==="summary"?1:0);
  }
});

test("browser download modal text dragging does not modify its selection",()=>{
  const {ctx}=pickerContext([]);
  ctx.setTimeout=()=>{};
  const result=JSON.parse(vm.runInContext(`(()=>{
    const box={dataset:{browserCheck:"0"}};
    const row={querySelector:()=>box};
    const target={closest:s=>s==="[data-browser-row]"?row:s===copyTextSelector?{}:null};
    let hasText=true,updates=0,prevented=0,cleared=0;
    document.getSelection=()=>({isCollapsed:!hasText,containsNode:n=>n===row,removeAllRanges:()=>{cleared++;hasText=false;}});
    selectBrowserRow=()=>updates++;
    const click=opts=>handleBrowserRowClick({target,detail:1,preventDefault:()=>prevented++,...opts});
    click({});
    const afterDrag=updates;
    hasText=false;click({}); // regular click
    hasText=true;click({shiftKey:true});
    return JSON.stringify({afterDrag,updates,prevented,cleared});
  })()`,ctx));
  assert.deepEqual(result,{afterDrag:0,updates:2,prevented:1,cleared:1});
});

test("double clicking copyable folder name does not open it, but double clicking outside text does",()=>{
  const {ctx}=pickerContext([]);
  const result=JSON.parse(vm.runInContext(`(()=>{
    const row={dataset:{selectOpen:"/folder"}};
    let copy=true,opened=[];
    const target={closest:s=>s.includes(copyTextSelector)&&copy?{}:s==="[data-select-open]"?row:null};
    storageView=path=>opened.push(path);
    handleRowDoubleClick({target});const afterName=opened.length;
    copy=false;
    handleRowDoubleClick({target});
    return JSON.stringify({afterName,opened});
  })()`,ctx));
  assert.deepEqual(result,{afterName:0,opened:["/folder"]});
});

test("copyable navigation labels ignore a drag but accept a later click",()=>{
  const {ctx}=pickerContext([]);
  const result=JSON.parse(vm.runInContext(`(()=>{
    const button={classList:{contains:s=>s==="copy-label"}};
    let hasText=true,prevented=0;
    document.getSelection=()=>({isCollapsed:!hasText,containsNode:n=>n===button});
    const event={preventDefault:()=>prevented++};
    const drag=copyLabelGesture(event,button);
    hasText=false;
    const click=copyLabelGesture(event,button);
    return JSON.stringify({drag,click,prevented});
  })()`,ctx));
  assert.deepEqual(result,{drag:true,click:false,prevented:1});
});

test("aria2 refresh leaves selected download text alone and updates it after deselection",()=>{
  const {ctx,element}=pickerContext([]);
  const card={dataset:{key:"d1"},_lastHtml:"old",innerHTML:"old"};
  element("download-list").children=[card];
  ctx.card=card;
  const result=JSON.parse(vm.runInContext(`(()=>{
    let hasText=true;
    document.getSelection=()=>({isCollapsed:!hasText,containsNode:n=>n===card});
    syncDownloadChecks=()=>{};
    const data={downloads:[{gid:"1",status:"active",totalLength:100,completedLength:50,files:[{path:"/file.txt"}]}]};
    reconcileDownloads(data);const during=card.innerHTML;
    hasText=false;reconcileDownloads(data);
    return JSON.stringify({during,after:card.innerHTML});
  })()`,ctx));
  assert.equal(result.during,"old");
  assert.match(result.after,/file\.txt/);
  assert.match(result.after,/50%/);
});
