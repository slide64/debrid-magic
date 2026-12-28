"use strict";

const $ = id => document.getElementById(id);
const app = $("app");
const state = {
  route: "", scope: null, pollTimer: null, pollPromise: null,
  destination: localStorage.getItem("bebrid-destination") || "",
  locations: [], locationSources: [], browserFiles: [], browserRun: 0, browserSelection: new Set(), browserAnchor: null, browserBusy: false, browserAbort: null, browserMode: "",
  folder: "", explorerNodes: new Map(), explorerRoots: [], explorerSelection: new Set(), explorerBusy: false,
  explorerRequest: null, pickerRequest: null, pickerPath: "", pickerValid: false,
  pendingBatch: null, submitting: false, deletingRemote: false, confirmResolve: null,
  selectionAnchor: null, downloadSelection: new Set(), downloadItems: new Map(), downloadBusy: false,
  movePaths: null, moveMode: "move", movePath: "", moveValid: false, moveRequest: null, moveFolderReady: false, moveCreating: null, moveJob: null, movePolling: false, moveDismissed: null,
  torrents: new Map(), torrentAt: 0, torrentFilter: "",
  links: [], linkAt: 0, linkSelection: new Set(), linkFilter: "",
  dashboard: null, dashboardAt: 0, toastTimer: null,
};

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch]);
const fmt = value => {
  let n = Math.max(0, Number(value || 0));
  for (const unit of ["o", "Ko", "Mo", "Go", "To"]) {
    if (n < 1024 || unit === "To") return unit === "o" ? `${Math.round(n)} o` : `${n.toFixed(1)} ${unit}`;
    n /= 1024;
  }
};
const dateTime = timestamp => timestamp ? new Date(Number(timestamp) * 1000).toLocaleString("fr-FR") : "—";
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const parentPath = path => /^@[a-f0-9]{32}$/.test(path) ? path : path.split("/").filter(Boolean).slice(0, -1).join("/");
const alive = scope => state.scope === scope && !scope.controller.signal.aborted;
const abortError = error => error?.name === "AbortError";

async function api(url, options = {}) {
  const response = await fetch(url, {cache: "no-store", ...options});
  let data;
  try { data = await response.json(); } catch { throw new Error(`Réponse invalide (${response.status})`); }
  if (!response.ok || data.ok === false) {
    throw new Error(typeof data.error === "string" ? data.error : `Erreur HTTP ${response.status}`);
  }
  return data;
}

const routeApi = (scope, url, options = {}) => api(url, {...options, signal: scope.controller.signal});
const jsonPost = (url, body) => api(url, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
function toast(message, bad = false) {
  const el = $("toast");
  clearTimeout(state.toastTimer);
  el.textContent = message;
  el.className = `toast ${bad ? "bad" : ""}`;
  state.toastTimer = setTimeout(() => el.classList.add("hidden"), bad ? 6500 : 3200);
}
function setHeader(title, subtitle) {
  $("view-title").textContent = title;
  $("view-subtitle").textContent = subtitle;
}
function loading() { app.innerHTML = '<div class="loading">Chargement…</div>'; }
function errorView(error) { app.innerHTML = `<div class="empty error">${esc(error.message || error)}</div>`; }
function checkBox(label, extra = "") { return `<input type="checkbox" class="select-check" aria-label="${esc(label)}" ${extra}>`; }

async function health() {
  try {
    const data = await api("/api/health");
    $("health").innerHTML = `<span class="dot ${data.alldebrid === "ok" ? "ok" : "bad"}"></span> AllDebrid ${data.alldebrid === "ok" ? "connecté" : "indisponible"}<br>
      <span class="dot ${/^\d|^ok$/.test(data.aria2) ? "ok" : "bad"}"></span> aria2 ${esc(data.aria2)}<br><small>v${esc(data.version)}</small>`;
  } catch { $("health").textContent = "Services indisponibles"; }
}
function renderDashboard(data) {
  app.innerHTML = `<section class="stats">
      <article><span>Torrents</span><strong>${esc(data.magnets)}</strong><small>${esc(data.magnet_size)}</small></article>
      <article><span>Prêts</span><strong>${esc(data.ready)}</strong><small>disponibles</small></article>
      <article><span>Téléchargements</span><strong>${esc(data.active_downloads)}</strong><small>actifs ou en attente</small></article>
      <article class="accent"><span>Vitesse</span><strong>${esc(data.download_speed)}</strong><small>total aria2</small></article>
    </section>
    <section class="panel"><h2>Accès rapide</h2><div class="quick">
      <button data-go="magnets">Torrents</button><button data-go="links">Liens débridés</button>
      <button class="secondary" data-go="downloads">Téléchargements</button><button class="secondary" data-go="storage">Explorateur</button>
    </div></section>`;
}
async function dashboard(scope, force) {
  setHeader("Tableau de bord", "Vue d’ensemble du compte et des téléchargements.");
  if (state.dashboard) renderDashboard(state.dashboard); else loading();
  if (!force && Date.now() - state.dashboardAt < 15000) return;
  try {
    const data = await routeApi(scope, "/api/dashboard");
    if (!alive(scope)) return;
    state.dashboard = data; state.dashboardAt = Date.now(); renderDashboard(data);
  } catch (error) { if (alive(scope) && !abortError(error)) state.dashboard ? toast(error.message, true) : errorView(error); }
}

function selectionToolbar(kind, filter) {
  return `<div class="toolbar selection-toolbar">
    <button id="batch-download" disabled>⇩ Télécharger</button>
    <button class="danger" id="batch-delete" disabled>Supprimer</button>
    <label class="check-label">${checkBox("Tout sélectionner dans la liste", 'id="select-all"')} Tout cocher</label>
    <span id="selection-count" class="selection-count">0 sélection</span>
    <button class="secondary clear-selection" id="clear-selection" disabled>Effacer</button>
    <input id="selection-search" type="search" placeholder="Rechercher…" value="${esc(filter)}" aria-label="Filtrer la liste">
  </div>`;
}

function torrentMatch(rec) {
  return String(rec.info.filename || "").toLowerCase().includes(state.torrentFilter.toLowerCase());
}
const ready = rec => Number(rec.info.statusCode) === 4;
const torrentSelected = rec => rec.all || rec.selected.size > 0;
const selectedFile = (rec, index) => rec.all || rec.selected.has(index);
function materialize(rec) {
  if (rec.all) { rec.selected = new Set((rec.files || []).map((_, i) => i)); rec.all = false; }
}
function setTorrent(rec, selected) { rec.all = selected; rec.selected.clear(); }
function setFiles(rec, indices, selected) {
  materialize(rec);
  for (const index of indices) selected ? rec.selected.add(index) : rec.selected.delete(index);
  if (rec.files?.length && rec.selected.size === rec.files.length) setTorrent(rec, true);
}
function descendants(rec, path) {
  if (!rec.groups) {
    rec.groups = new Map();
    (rec.files || []).forEach((file, index) => {
      let group = "";
      for (const part of file.relative_dir.split("/").filter(Boolean)) {
        group = group ? group + "/" + part : part;
        if (!rec.groups.has(group)) rec.groups.set(group, []);
        rec.groups.get(group).push(index);
      }
    });
  }
  return rec.groups.get(path) || [];
}
function torrentRow(rec) {
  const id = esc(rec.info.id), name = rec.info.filename || "Sans nom";
  const code = Number(rec.info.statusCode);
  const status = code === 4 ? "Prêt" : code >= 5 ? (rec.info.status || "Erreur") : (rec.info.status || "En cours");
  return `<article class="torrent-item" data-torrent="${id}" ${torrentMatch(rec) ? "" : "hidden"}>
    <div class="torrent-row">
      ${checkBox("Sélectionner " + name, `data-check-torrent="${id}"`)}
      <button class="expand-toggle" data-expand="${id}" aria-label="Afficher les fichiers de ${esc(name)}" aria-expanded="${rec.open}" ${ready(rec) ? "" : "disabled"}>${rec.open ? "⌄" : "›"}</button>
      <span class="item-symbol">⬡</span>
      <span class="torrent-name grow">${esc(name)}</span>
      <span class="item-size copy-text">${fmt(rec.info.size)}</span>
      <span class="badge copy-text ${code === 4 ? "ready" : code >= 5 ? "failed" : "active"}">${esc(status)}</span>
    </div>
    <div class="torrent-files ${rec.open ? "" : "hidden"}" data-files-panel="${id}">${rec.open ? torrentFilesHtml(rec) : ""}</div>
  </article>`;
}
function treeFor(files) {
  const root = {dirs: new Map(), files: []};
  files.forEach((file, index) => {
    let node = root;
    let path = "";
    for (const part of String(file.relative_dir || "").split("/").filter(Boolean)) {
      path = path ? path + "/" + part : part;
      if (!node.dirs.has(part)) node.dirs.set(part, {name: part, path, dirs: new Map(), files: []});
      node = node.dirs.get(part);
    }
    node.files.push({file, index});
  });
  return root;
}
function torrentFilesHtml(rec) {
  if (rec.error) return `<p class="error-text">${esc(rec.error)} <button class="secondary" data-retry-files="${esc(rec.info.id)}">Réessayer</button></p>`;
  if (!rec.files) return '<div class="inline-loading">Chargement des fichiers…</div>';
  if (!rec.files.length) return '<div class="inline-loading">Aucun fichier disponible.</div>';
  const id = esc(rec.info.id);
  function walk(node) {
    return [...node.dirs.values()].map(folder => `<details class="file-folder" open>
      <summary><span class="tree-chevron"></span>${checkBox("Sélectionner le dossier " + folder.name, `data-folder-select="${esc(folder.path)}" data-owner="${id}"`)}
      <span class="tree-icon">📁</span><strong class="copy-text">${esc(folder.name)}</strong></summary>
      <div class="tree-children">${walk(folder)}</div></details>`).join("") +
      node.files.map(({file, index}) => `<div class="tree-file">
        ${checkBox("Sélectionner " + file.name, `data-file-select="${index}" data-owner="${id}"`)}
        <span class="tree-icon">▤</span><span class="grow copy-text">${esc(file.name)}</span><span class="item-size copy-text">${fmt(file.size)}</span>
      </div>`).join("");
  }
  return `<div class="file-tree">${walk(treeFor(rec.files))}</div>`;
}
function getTorrentRow(id) { return app.querySelector('[data-torrent="' + CSS.escape(String(id)) + '"]'); }
function syncTorrentChecks(rec, row = getTorrentRow(rec.info.id)) {
  if (!row) return;
  const master = row.querySelector("[data-check-torrent]");
  master.checked = rec.all; master.indeterminate = !rec.all && rec.selected.size > 0;
  row.classList.toggle("is-selected", torrentSelected(rec)); master.closest(".torrent-row").classList.toggle("row-selected", master.checked || master.indeterminate);
  row.querySelectorAll("[data-file-select]").forEach(box => { box.checked = selectedFile(rec, Number(box.dataset.fileSelect)); box.closest(".tree-file").classList.toggle("row-selected", box.checked); });
  row.querySelectorAll("[data-folder-select]").forEach(box => {
    const ids = descendants(rec, box.dataset.folderSelect), count = ids.filter(i => selectedFile(rec, i)).length;
    box.checked = ids.length > 0 && count === ids.length; box.indeterminate = count > 0 && count < ids.length; box.closest("summary").classList.toggle("row-selected", box.checked || box.indeterminate);
  });
}
function applyTorrentFilter() {
  app.querySelectorAll("[data-torrent]").forEach(row => {
    const rec = state.torrents.get(row.dataset.torrent);
    row.hidden = !torrentMatch(rec);
  });
  $("list-empty").classList.toggle("hidden", [...state.torrents.values()].some(torrentMatch));
  updateSelection();
}
async function loadTorrentFiles(rec, scope) {
  if (rec.files || rec.loadingScope === scope) return;
  rec.error = ""; rec.loadingScope = scope;
  const row = getTorrentRow(rec.info.id);
  if (row && rec.open) row.querySelector("[data-files-panel]").innerHTML = torrentFilesHtml(rec);
  try {
    const data = await routeApi(scope, `/api/magnets/${encodeURIComponent(rec.info.id)}/files`);
    if (!alive(scope)) return;
    rec.files = (data.files || []).map(f => ({...f, relative_dir: String(f.relative_dir || "")}));
    rec.groups = null;
  } catch (error) { if (alive(scope) && !abortError(error)) rec.error = error.message; }
  finally {
    if (rec.loadingScope === scope) rec.loadingScope = null;
    if (alive(scope)) {
      const current = getTorrentRow(rec.info.id);
      if (current && rec.open) current.querySelector("[data-files-panel]").innerHTML = torrentFilesHtml(rec);
      syncTorrentChecks(rec); updateSelection();
    }
  }
}
function toggleTorrent(id) {
  const rec = state.torrents.get(id);
  if (!rec || !ready(rec)) return;
  rec.open = !rec.open;
  const row = getTorrentRow(id), panel = row.querySelector("[data-files-panel]"), toggle = row.querySelector(".expand-toggle");
  panel.classList.toggle("hidden", !rec.open);
  toggle.textContent = rec.open ? "⌄" : "›"; toggle.setAttribute("aria-expanded", String(rec.open));
  if (rec.open) {
    if (!panel.innerHTML || !rec.files) panel.innerHTML = torrentFilesHtml(rec);
    if (!rec.files) loadTorrentFiles(rec, state.scope);
    syncTorrentChecks(rec);
  }
}
function renderTorrents(scope) {
  app.innerHTML = selectionToolbar("magnets", state.torrentFilter) +
    `<div class="selection-list" id="torrent-list">${[...state.torrents.values()].map(torrentRow).join("")}</div><div id="list-empty" class="empty hidden">Aucun torrent.</div>`;
  for (const rec of state.torrents.values()) {
    syncTorrentChecks(rec);
    if (rec.open && !rec.files && ready(rec)) loadTorrentFiles(rec, scope);
  }
  applyTorrentFilter();
}
async function magnets(scope, force) {
  setHeader("Torrents", "Sélectionne les torrents, dossiers ou fichiers (clic, Ctrl ou Maj).");
  if (state.torrentAt) renderTorrents(scope); else loading();
  if (!force && Date.now() - state.torrentAt < 15000) return;
  try {
    const data = await routeApi(scope, "/api/magnets" + (force ? "?fresh=true" : ""));
    if (!alive(scope)) return;
    const updated = new Map();
    for (const info of data.magnets || []) {
      const id = String(info.id);
      if (!id || id === "undefined") continue;
      const rec = state.torrents.get(id) || {all: false, selected: new Set(), files: null, open: false, error: "", loadingScope: null};
      rec.info = info;
      if (!ready(rec)) { rec.selected.clear(); rec.files = null; rec.groups = null; rec.open = false; }
      updated.set(id, rec);
    }
    state.torrents = updated; state.torrentAt = Date.now(); renderTorrents(scope);
  } catch (error) { if (alive(scope) && !abortError(error)) state.torrentAt ? toast(error.message, true) : errorView(error); }
}

function linkName(link) {
  if (link.filename) return link.filename;
  try { const url = new URL(link.link); return decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) || url.hostname); }
  catch { return "Lien sans nom"; }
}
function linkMatch(link) {
  return (linkName(link) + " " + (link.host || "")).toLowerCase().includes(state.linkFilter.toLowerCase());
}
function renderLinks() {
  app.innerHTML = selectionToolbar("links", state.linkFilter) +
    `<div id="link-list" class="selection-list">${state.links.map((link, index) =>
      `<article class="link-row torrent-row" data-link-row="${index}" ${linkMatch(link) ? "" : "hidden"}>
        ${checkBox("Sélectionner " + linkName(link), `data-link-index="${index}"`)}
        <span class="item-symbol">↗</span><div class="grow copy-text"><strong>${esc(linkName(link))}</strong><div class="meta">${esc(link.host || "—")} · ${dateTime(link.date)}</div></div>
        <span class="item-size copy-text">${link.size ? fmt(link.size) : "—"}</span>
      </article>`).join("")}</div><div id="list-empty" class="empty hidden">Aucun lien sauvegardé trouvé.</div>`;
  applyLinkFilter(); syncLinkChecks();
}
function applyLinkFilter() {
  app.querySelectorAll("[data-link-row]").forEach(row => row.hidden = !linkMatch(state.links[Number(row.dataset.linkRow)]));
  $("list-empty").classList.toggle("hidden", state.links.some(linkMatch));
  updateSelection();
}
function syncLinkChecks() {
  app.querySelectorAll("[data-link-index]").forEach(box => {
    const selected = state.linkSelection.has(state.links[Number(box.dataset.linkIndex)].link);
    box.checked = selected; box.closest(".link-row").classList.toggle("is-selected", selected);
  });
}
async function links(scope, force) {
  setHeader("Liens débridés", "Liens sauvegardés sur AllDebrid (clic, Ctrl ou Maj).");
  if (state.linkAt) renderLinks(); else loading();
  if (!force && Date.now() - state.linkAt < 20000) return;
  try {
    const data = await routeApi(scope, "/api/links");
    if (!alive(scope)) return;
    state.links = (data.links || []).filter(item => !item.sources || item.sources.includes("saved"));
    const urls = new Set(state.links.map(link => link.link));
    state.linkSelection = new Set([...state.linkSelection].filter(url => urls.has(url)));
    state.linkAt = Date.now(); renderLinks();
  } catch (error) { if (alive(scope) && !abortError(error)) state.linkAt ? toast(error.message, true) : errorView(error); }
}
function selectionBatch() {
  if (state.route === "links") {
    const selected = state.links.filter(link => state.linkSelection.has(link.link));
    const items = selected.map(link => ({source_link: link.link, filename: link.filename || "", relative_dir: ""}));
    const browserItems = items.map((item,index)=>({...item,size:Math.max(0,Number(selected[index].size)||0)}));
    return {kind: "links", items, torrents: [], browserItems, summary: plural(items.length, "lien")};
  }
  const items = [], torrents = [], browserItems = [], torrentNames = {};
  let fullCount = 0;
  for (const rec of state.torrents.values()) {
    if (!ready(rec)) continue;
    if (rec.all) {
      torrentNames[String(rec.info.id)] = rec.info.filename || "";
      torrents.push(String(rec.info.id));
      fullCount += 1;
    } else for (const index of rec.selected) {
      const f = rec.files?.[index];
      if (f) {
        const item = {source_link: f.source_link, filename: f.name, relative_dir: f.relative_dir || ""};
        items.push(item);
        torrentNames[String(rec.info.id)] = rec.info.filename || "";
        browserItems.push({...item, torrent: String(rec.info.id), size: Math.max(0,Number(f.size)||0)});
      }
    }
  }
  return {kind: "magnets", items, torrents, browserItems, torrentNames, summary: [fullCount ? plural(fullCount, "torrent entier", "torrents entiers") : "", items.length ? plural(items.length, "fichier") : ""].filter(Boolean).join(" + ") || "0 fichier"};
}
function selectedTorrentDeletes() {
  // A partial file selection must never delete its entire parent torrent.
  return [...state.torrents.values()].filter(rec => rec.all && torrentMatch(rec));
}
function selectedSavedDeletes() {
  return state.links.filter(link => state.linkSelection.has(link.link) &&
    (!link.sources || link.sources.includes("saved")) && linkMatch(link));
}
function updateSelection() {
  if (!$("batch-download") || !["magnets", "links"].includes(state.route)) return;
  const batch = selectionBatch(), count = batch.items.length + batch.torrents.length;
  const torrents = state.route === "magnets";
  const notReady = torrents ? [...state.torrents.values()].filter(rec => rec.all && !ready(rec)).length : 0;
  const deleteCount = torrents ? selectedTorrentDeletes().length : selectedSavedDeletes().length;
  $("selection-count").textContent = [count ? batch.summary : "",notReady ? plural(notReady,"torrent non prêt","torrents non prêts") : ""].filter(Boolean).join(" + ") || "0 sélection";
  $("batch-download").disabled = !count || state.submitting || state.deletingRemote;
  $("clear-selection").disabled = !count && !notReady;
  if ($("batch-delete")) {
    $("batch-delete").disabled = !deleteCount || state.submitting || state.deletingRemote;
    $("batch-delete").title = torrents ? "Supprimer les torrents entiers sélectionnés et visibles sur AllDebrid" : "Supprimer uniquement les liens sauvegardés sélectionnés et visibles";
    $("batch-delete").textContent = state.deletingRemote ? "Suppression…" : "Supprimer";
  }
  const selectAll = $("select-all");
  const visible = torrents ? [...state.torrents.values()].filter(torrentMatch) : state.links.filter(linkMatch);
  const checked = torrents ? visible.filter(rec => rec.all).length : visible.filter(link => state.linkSelection.has(link.link)).length;
  const partial = torrents && visible.some(rec => !rec.all && torrentSelected(rec));
  selectAll.checked = visible.length > 0 && checked === visible.length;
  selectAll.indeterminate = partial || (checked > 0 && checked < visible.length);
  selectAll.disabled = !visible.length;
}
async function deleteRemoteSelection() {
  if (state.deletingRemote || state.submitting || !["magnets","links"].includes(state.route)) return;
  const scope = state.scope, kind = state.route, isTorrent = kind === "magnets";
  const selected = isTorrent ? selectedTorrentDeletes() : selectedSavedDeletes();
  if (!selected.length) return;
  const names = selected.map(item => isTorrent ? item.info.filename || "Torrent" : linkName(item));
  const count = selected.length;
  const wording = isTorrent ? "Les torrents seront retirés d’AllDebrid. Termine leurs téléchargements avant suppression : des liens encore utilisés pourraient devenir indisponibles." : "Les liens sauvegardés sélectionnés seront supprimés d’AllDebrid.";
  if (!(await askConfirm("Supprimer " + plural(count,isTorrent ? "torrent" : "lien sauvegardé",isTorrent ? "torrents" : "liens sauvegardés") + " ?", names.slice(0,5).join("\n") + (count > 5 ? "\n… et " + (count-5) + " autres" : "") + "\n\n" + wording + "\nLes fichiers déjà téléchargés ne seront pas supprimés."))) return;
  if (!alive(scope) || state.deletingRemote) return;
  state.deletingRemote = true; updateSelection();
  const ids = selected.map(item => isTorrent ? String(item.info.id) : item.link);
  const chunkSize = isTorrent ? 20 : 100;
  let success = 0, failed = 0, error = "";
  try {
    for (let offset=0;offset<ids.length;offset+=chunkSize) {
      const current = ids.slice(offset,offset+chunkSize);
      try {
        const data = await jsonPost(isTorrent ? "/api/magnets/delete-batch" : "/api/links/delete-batch",isTorrent ? {ids:current} : {links:current});
        const deleted = new Set(data.deleted || []);
        success += deleted.size;
        failed += current.length - deleted.size;
        if (data.failed?.length && !error) error = data.failed[0].error;
        if (isTorrent) {
          for (const id of deleted) state.torrents.delete(id);
          state.torrentAt = 0; state.dashboardAt = 0;
        } else {
          state.links = state.links.filter(link => !deleted.has(link.link));
          for (const link of deleted) state.linkSelection.delete(link);
          state.linkAt = 0;
        }
        // Keep the live list in sync without losing failed selections.
        if (state.route === kind && state.scope === scope) isTorrent ? renderTorrents(scope) : renderLinks();
        if (data.interrupted) { failed += ids.length-offset-current.length; break; }
      } catch(err) {
        failed += ids.length-offset;
        error = err.message;
        break;
      }
    }
    toast(plural(success,isTorrent ? "torrent supprimé" : "lien sauvegardé supprimé",isTorrent ? "torrents supprimés" : "liens sauvegardés supprimés") + (failed ? " · " + plural(failed,"échec") + (error ? " : "+error.slice(0,180) : "") : ""),!!failed);
  } finally {
    state.deletingRemote = false;
    // Force a fresh provider listing (including when a network response was lost).
    if (isTorrent) { state.torrentAt = 0; state.dashboardAt = 0; }
    else state.linkAt = 0;
    if (state.route === kind) navigate(kind,true);
    else updateSelection();
  }
}
function clearSelection(kind = state.route) {
  state.selectionAnchor = null;
  if (kind === "magnets") {
    for (const rec of state.torrents.values()) { setTorrent(rec, false); if (state.route === kind) syncTorrentChecks(rec); }
  } else {
    state.linkSelection.clear(); if (state.route === kind) syncLinkChecks();
  }
  updateSelection();
}

function namedLocations(locations = state.locations) {
  return locations.filter(loc => loc.id !== "default" && loc.kind === "local" && loc.virtual_path);
}
function pathLocation(path) {
  const part = String(path || "").split("/")[0];
  return namedLocations().find(loc => loc.virtual_path === part) || null;
}
function isNamedDestination(path) {
  return !!pathLocation(path)?.available;
}
function preferredNamedPath(preferred) {
  if (isNamedDestination(preferred)) return preferred;
  return namedLocations().find(loc => loc.available)?.virtual_path ?? null;
}
function visiblePath(path) {
  const loc = pathLocation(path);
  if (!loc) return path ? "Ancienne destination / " + path : "Ancienne destination";
  const tail = path.slice(loc.virtual_path.length).replace(/^\//, "");
  return loc.label + (tail ? " / " + tail : "");
}
async function loadLocations(options = {}) {
  const data = await api("/api/locations", options);
  state.locations = namedLocations(data.locations || []); state.locationSources = data.sources || [];
  return data;
}
function locationChips(path, attr) {
  const current = pathLocation(path);
  return namedLocations().map(loc => `<button class="secondary location-chip copy-label ${loc.id === current?.id ? "chosen" : ""}" ${attr}="${esc(loc.virtual_path)}" title="${esc(loc.available ? loc.kind.toUpperCase() : "Indisponible")}" ${loc.available ? "" : "disabled"}>${loc.kind === "local" ? "▣" : "▤"} <span class="copy-text">${esc(loc.label)}${loc.available ? "" : " · Hors ligne"}</span></button>`).join("");
}
function breadcrumbs(path, attr) {
  const loc = pathLocation(path);
  if (!loc) return "";
  const root = loc.virtual_path;
  let accumulated = root;
  const tail = root ? path.slice(root.length) : path;
  return `<button class="crumb copy-label" ${attr}="${esc(root)}"><span class="copy-text">${esc(loc.label)}</span></button>` +
    tail.split("/").filter(Boolean).map(part => {
      accumulated = accumulated ? accumulated + "/" + part : part;
      return `<span>›</span><button class="crumb copy-label" ${attr}="${esc(accumulated)}"><span class="copy-text">${esc(part)}</span></button>`;
    }).join("");
}
function resetPicker(path = null) {
  state.pickerValid = false;
  state.pickerPath = path || "";
  $("folder-choose").disabled = true;
  $("folder-parent").disabled = true;
  $("folder-create-form").classList.add("hidden");
  $("folder-path").textContent = path ? visiblePath(path) : "";
  $("folder-crumbs").innerHTML = path ? breadcrumbs(path, "data-picker-path") : "";
  $("picker-locations").innerHTML = locationChips(path, "data-picker-path");
}
async function openFolder(batch) {
  if (!batch.items.length && !batch.torrents.length) return;
  state.pickerRequest?.abort();
  state.pendingBatch = batch;
  $("batch-summary").textContent = batch.summary;
  $("folder-modal").classList.remove("hidden"); $("folder-modal").setAttribute("aria-hidden", "false");
  $("recent-destinations").classList.add("hidden");
  $("recent-list").innerHTML = "";
  resetPicker();
  $("picker-locations").innerHTML = "";
  $("folder-list").innerHTML = '<div class="inline-loading">Chargement…</div>';
  $("folder-pc").disabled = false;
  const pending = batch;
  try { await loadLocations(); }
  catch (error) {
    if (state.pendingBatch !== pending) return;
    $("folder-list").innerHTML = `<div class="empty error">${esc(error.message)}</div>`;
    return;
  }
  if (state.pendingBatch !== pending) return;
  const destination = preferredNamedPath(state.destination);
  $("picker-locations").innerHTML = locationChips(destination, "data-picker-path");
  api("/api/storage/recent?named_only=true").then(data => {
    if (state.pendingBatch !== pending) return;
    const recent = (data.recent || []).filter(isNamedDestination);
    $("recent-list").innerHTML = recent.map(path => `<button class="recent-chip copy-label" data-picker-path="${esc(path)}">◷ <span class="copy-text">${esc(visiblePath(path))}</span></button>`).join("");
    $("recent-destinations").classList.toggle("hidden", !recent.length);
  }).catch(() => {});
  await browse(destination, true);
}
async function browse(path = null, fallback = false) {
  state.pickerRequest?.abort();
  const controller = new AbortController(); state.pickerRequest = controller;
  if (!state.pendingBatch) return;
  resetPicker(path);
  if (!isNamedDestination(path)) {
    $("folder-list").innerHTML = '<div class="empty">Aucun stockage disponible. Ajoute ou reconnecte un stockage dans le menu Stockages, ou télécharge sur ce PC.</div>';
    return;
  }
  $("folder-list").innerHTML = '<div class="inline-loading">Chargement…</div>';
  try {
    const data = await api(`/api/storage?folders_only=true&path=${encodeURIComponent(path)}`, {signal: controller.signal});
    if (state.pickerRequest !== controller || !state.pendingBatch) return;
    if (!isNamedDestination(data.path)) throw new Error("Destination non autorisée.");
    state.pickerPath = data.path; state.pickerValid = true;
    $("folder-path").textContent = visiblePath(data.path);
    $("folder-crumbs").innerHTML = breadcrumbs(data.path, "data-picker-path");
    $("folder-parent").disabled = parentPath(data.path) === data.path;
    $("folder-choose").disabled = state.submitting;
    $("folder-create-form").classList.remove("hidden");
    $("folder-list").innerHTML = (data.folders || []).map(folder => `<button class="folder-card copy-label" data-picker-path="${esc(folder.path)}"><span>📁</span><strong class="copy-text">${esc(folder.name)}</strong></button>`).join("") || '<div class="empty">Aucun sous-dossier.</div>';
  } catch (error) {
    if (abortError(error) || !state.pendingBatch || state.pickerRequest !== controller) return;
    const root = pathLocation(path)?.virtual_path;
    if (fallback && root && root !== path) return browse(root);
    $("folder-list").innerHTML = `<div class="empty error">${esc(error.message)}</div>`;
    $("folder-parent").disabled = parentPath(state.pickerPath) === state.pickerPath;
  }
}
function closeFolder() {
  if (state.submitting) return;
  state.pickerRequest?.abort(); state.pendingBatch = null;
  $("folder-modal").classList.add("hidden"); $("folder-modal").setAttribute("aria-hidden", "true");
}
async function submitBatch() {
  if (!state.pendingBatch || !state.pickerValid || !isNamedDestination(state.pickerPath) || state.submitting) return;
  const batch = state.pendingBatch, destination = state.pickerPath;
  state.submitting = true; $("folder-pc").disabled = true; $("folder-choose").disabled = true; $("folder-choose").textContent = "Envoi…";
  try {
    const data = await jsonPost("/api/downloads/batch", {destination, items: batch.items, torrents: batch.torrents});
    state.destination = destination; localStorage.setItem("bebrid-destination", destination);
    clearSelection(batch.kind);
    toast(`${plural(data.queued, "sélection")} ajoutée(s) à la file serveur.`);
    state.submitting = false; closeFolder();
  } catch (error) { toast(error.message, true); }
  finally {
    state.submitting = false; $("folder-choose").textContent = "⇩ Télécharger ici";
    $("folder-choose").disabled = !state.pickerValid; $("folder-pc").disabled = false; updateSelection();
  }
}

async function submitBrowser() {
  if (!state.pendingBatch || state.submitting || state.browserBusy) return;
  const batch = state.pendingBatch;
  state.submitting = true; $("folder-pc").disabled = true; $("folder-choose").disabled = true;
  $("folder-pc").textContent = "Préparation…";
  try {
    const data = await jsonPost("/api/browser-downloads", {items: batch.browserItems || batch.items, torrents: batch.torrents, torrent_names: batch.torrentNames || {}});
    state.browserFiles = data.files || [];
    state.browserSelection = new Set(state.browserFiles.map((_,i)=>i)); state.browserAnchor = null; state.browserBusy = false; state.browserMode = "";
    $("browser-progress").classList.add("hidden"); $("browser-progress-text").textContent = "";
    $("browser-files").innerHTML = state.browserFiles.map((f,i) => `<div class="browser-file" data-browser-row="${i}">${checkBox("Sélectionner " + f.name,'data-browser-check="' + i + '"')}<span class="grow copy-text"><strong>${esc(f.name)}</strong>${f.path ? `<small>${esc(f.path)}</small>` : ""}</span><a class="browser-download" href="${esc(f.url)}" download aria-label="Télécharger ${esc(f.name)}" title="Télécharger ce fichier">⇩</a></div>`).join("");
    syncBrowserChecks();
    $("browser-modal").classList.remove("hidden"); $("browser-modal").setAttribute("aria-hidden", "false");
    syncBrowserChecks();
    state.submitting = false; closeFolder(); clearSelection(batch.kind);
  } catch (error) { toast(error.message, true); }
  finally {
    state.submitting = false; $("folder-pc").textContent = "⇩ Télécharger sur ce PC";
    $("folder-pc").disabled = false; $("folder-choose").disabled = !state.pickerValid; updateSelection();
  }
}
function browserDirectorySupported() {
  return typeof window !== "undefined" && window.isSecureContext && typeof window.showDirectoryPicker === "function";
}
function closeBrowser() {
  if (state.browserBusy && state.browserMode === "directory") return;
  state.browserRun++;
  $("browser-modal").classList.add("hidden"); $("browser-modal").setAttribute("aria-hidden", "true");
  state.browserBusy = false; state.browserMode = "";
  syncBrowserChecks();
}
function browserProgress(done, count, bytes, size, message = "") {
  const panel = $("browser-progress"), bar = $("browser-progress-bar");
  panel.classList.remove("hidden");
  bar.max = size > 0 ? size : Math.max(1,count);
  bar.value = size > 0 ? Math.min(bytes,size) : done;
  $("browser-progress-text").textContent = message || `${done}/${count} fichier(s) · ${fmt(bytes)}${size ? " / " + fmt(size) : ""}`;
}
function selectedBrowserFiles() {
  return state.browserFiles.filter((_,index)=>state.browserSelection.has(index));
}
async function availablePcName(directory, requested, file, reservations) {
  // Cache the directory listing once, then check candidates individually.
  // This avoids quadratic listings for torrents containing thousands of files.
  let used = reservations.get(directory);
  if (!used) {
    used = new Set();
    for await (const name of directory.keys()) used.add(name.toLowerCase());
    reservations.set(directory,used);
  }
  let candidate = requested, index = 2;
  const dot = file ? requested.lastIndexOf(".") : -1;
  const stem = dot > 0 ? requested.slice(0,dot) : requested;
  const extension = dot > 0 ? requested.slice(dot) : "";
  while (true) {
    if (!used.has(candidate.toLowerCase())) {
      try { await directory.getFileHandle(candidate,{create:false}); }
      catch (error) {
        if (error.name === "NotFoundError") {
          used.add(candidate.toLowerCase());
          return candidate;
        }
        // TypeMismatchError means that a directory occupies this name.
        if (error.name !== "TypeMismatchError") throw error;
      }
    }
    candidate = `${stem} (${index++})${extension}`;
  }
}
function checkedPcPath(file) {
  const parts = file.path ? file.path.split("/") : [];
  parts.push(file.name);
  if (parts.some(part=>!part || part==="." || part===".." || part.includes("/") || /[\\<>:"|?*\x00-\x1f]/.test(part) || part.endsWith(".") || part.endsWith(" ")))
    throw new Error("Nom de fichier ou de dossier invalide.");
  return parts;
}
async function writeBrowserFile(root, directories, reservations, file, signal, onChunk) {
  const parts = checkedPcPath(file), name = parts.pop();
  let directory = root, prefix = "";
  for (const part of parts) {
    const parentKey = prefix;
    prefix += "/" + part;
    if (!directories.has(prefix)) {
      // The first component gets a fresh name; deeper folders belong to it.
      const unique = !parentKey ? await availablePcName(root,part,false,reservations) : part;
      directories.set(prefix,await directory.getDirectoryHandle(unique,{create:true}));
    }
    directory = directories.get(prefix);
  }
  const response = await fetch(file.url,{cache:"no-store",signal});
  if (!response.ok || response.status !== 200 || !response.body) {
    let detail = "";
    if (response.headers.get("content-type")?.includes("application/json")) {
      try { detail = (await response.json()).error || ""; } catch {}
    } else if (response.body) await response.body.cancel().catch(()=>{});
    throw new Error(detail || "Téléchargement impossible (HTTP " + response.status + ").");
  }
  let writer, reader, created = "", written = 0;
  try {
    if (signal.aborted) throw new DOMException("Transfert annulé","AbortError");
    const unique = await availablePcName(directory,name,true,reservations);
    const handle = await directory.getFileHandle(unique,{create:true});
    created = unique;
    writer = await handle.createWritable();
    reader = response.body.getReader();
    const length = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    const expected = length && (!encoding || encoding==="identity") ? Number(length) : null;
    while (true) {
      if (signal.aborted) throw new DOMException("Transfert annulé","AbortError");
      const {done,value} = await reader.read();
      if (done) break;
      await writer.write(value);
      written += value.byteLength;
      onChunk(value.byteLength);
    }
    if (expected !== null && written !== expected) throw new Error("Transfert incomplet.");
    if (signal.aborted) throw new DOMException("Transfert annulé","AbortError");
    await writer.close();
    writer = null;
  } catch (error) {
    if (writer) await writer.abort().catch(()=>{});
    if (created) await directory.removeEntry(created).catch(()=>{});
    throw error;
  } finally {
    if (reader) { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
    else if (response.body) await response.body.cancel().catch(()=>{});
  }
}
async function downloadBrowserAll() {
  if (state.browserBusy || !state.browserSelection.size) return;
  if (!browserDirectorySupported()) return downloadBrowserZip();
  const run = ++state.browserRun, files = selectedBrowserFiles();
  const count = files.length, size = files.every(f=>f.size>0) ? files.reduce((total,f)=>total+f.size,0) : 0;
  const controller = new AbortController();
  state.browserBusy = true; state.browserMode = "directory"; state.browserAbort = controller; syncBrowserChecks();
  let root, done = 0, bytes = 0, last = 0;
  try {
    // Must run in the click's user-activation context, before any network await.
    root = await window.showDirectoryPicker({id:"debrid-magic-downloads",mode:"readwrite"});
    const directories = new Map(), reservations = new Map();
    browserProgress(done,count,bytes,size);
    for (const file of files) {
      await writeBrowserFile(root,directories,reservations,file,controller.signal,n=>{
        bytes += n;
        if (Date.now()-last >= 200) { last=Date.now(); browserProgress(done,count,bytes,size); }
      });
      done++;
      state.browserSelection.delete(state.browserFiles.indexOf(file));
      browserProgress(done,count,bytes,size);
    }
    browserProgress(done,count,bytes,size,`${done}/${count} fichier(s) téléchargé(s) · ${fmt(bytes)}`);
    toast("Téléchargement terminé.");
  } catch (error) {
    if (!root && abortError(error)) return; // Closing the native dialog is not a failure.
    const msg = abortError(error) || controller.signal.aborted ? "Transfert annulé." : "Échec : " + error.message;
    browserProgress(done,count,bytes,size,`${msg} ${done}/${count} fichier(s) terminé(s).`);
    toast(msg, !controller.signal.aborted);
  } finally {
    if (run === state.browserRun) {
      state.browserBusy = false; state.browserMode = ""; state.browserAbort = null; syncBrowserChecks();
    }
  }
}
async function downloadBrowserZip() {
  if (state.browserBusy || !state.browserSelection.size) return;
  const files = selectedBrowserFiles(), run = ++state.browserRun;
  state.browserBusy = true; state.browserMode = "zip"; syncBrowserChecks();
  try {
    const data = await jsonPost("/api/browser-downloads/archive",{tokens:files.map(f=>f.token)});
    if (run !== state.browserRun) return;
    if (!/^\/api\/browser-downloads\/archive\/[A-Za-z0-9_-]+$/.test(data.url)) throw new Error("Lien d’archive invalide.");
    const anchor = document.createElement("a");
    anchor.href = data.url; anchor.download = data.name;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    browserProgress(0,files.length,0,0,"Archive envoyée au navigateur…");
    const started = Date.now();
    while (run === state.browserRun) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      if (run !== state.browserRun) return;
      const progress = await api(data.url + "/status");
      if (progress.state === "queued" && Date.now()-started > 120000) {
        throw new Error("Le navigateur n’a pas encore lancé l’archive. Vérifie ses téléchargements.");
      }
      if (progress.state === "error" || progress.state === "cancelled") throw new Error(progress.error || "Archive interrompue.");
      browserProgress(progress.done,progress.total,progress.bytes,progress.size);
      if (progress.state === "complete") {
        browserProgress(progress.total,progress.total,progress.bytes,progress.bytes,"Archive transférée · " + fmt(progress.bytes));
        toast("Archive transmise au navigateur.");
        return;
      }
    }
  } catch (error) {
    if (run === state.browserRun) { $("browser-progress-text").textContent = error.message; toast(error.message,true); }
  } finally {
    if (run === state.browserRun) { state.browserBusy = false; state.browserMode = ""; syncBrowserChecks(); }
  }
}

const statusLabel = {active:"En cours", waiting:"En attente", paused:"En pause", complete:"Terminé", error:"Erreur", removed:"Arrêté"};
function downloadActions(d) {
  const button = (label, action, style = "secondary") => `<button class="${style}" data-gid="${esc(d.gid)}" data-download-action="${action}">${label}</button>`;
  if (d.status === "active" || d.status === "waiting") return button("Pause","pause") + button("Arrêter","remove","danger");
  if (d.status === "paused") return button("Reprendre","resume","") + button("Arrêter","remove","danger");
  return button("Retirer","purge");
}
function downloadHtml(d) {
  const name = d.files?.[0]?.path?.split("/").pop() || d.gid;
  const total = Number(d.totalLength || 0), done = Number(d.completedLength || 0);
  const percent = total ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : 0;
  return `<div class="grow copy-text"><strong>${esc(name)}</strong><div class="meta">${fmt(done)} / ${fmt(total)} · ${fmt(d.downloadSpeed)}/s · ${esc(statusLabel[d.status] || d.status)}</div>
    <div class="progress" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent}%"></span></div>
    ${d.errorMessage ? `<div class="error-text">${esc(d.errorMessage)}</div>` : ""}</div><span class="percent copy-text">${percent}%</span><div class="actions">${downloadActions(d)}</div>`;
}
function queueHtml(job) {
  const label = job.state === "processing" ? "Préparation…" : job.state === "error" ? "Erreur" : "En attente de préparation";
  return `<div class="grow copy-text"><strong>${esc(job.filename || "Lien à débrider")}</strong><div class="meta">${esc(visiblePath([job.destination, job.relative_dir].filter(Boolean).join("/")))} · ${label}</div>
    ${job.error ? `<div class="error-text">${esc(job.error)}</div>` : ""}</div><div class="actions">
    ${job.state === "error" ? `<button class="secondary" data-job="${job.id}" data-queue-action="retry">Réessayer</button>` : ""}
    ${job.state !== "processing" ? `<button class="danger" data-job="${job.id}" data-queue-action="remove">Retirer</button>` : ""}
    </div>`;
}
function reconcileDownloads(data) {
  const container = $("download-list"), wanted = [
    ...(data.queue || []).map(job => ({key: "q" + job.id, item: job, html: queueHtml(job)})),
    ...(data.downloads || []).map(d => ({key: "d" + d.gid, item: d, html: downloadHtml(d)}))
  ];
  const existing = new Map([...container.children].map(node => [node.dataset.key, node]));
  let index = 0;
  for (const item of wanted) {
    let node = existing.get(item.key);
    if (!node) { node = document.createElement("article"); node.className = "download-card"; node.dataset.key = item.key; }
    if (node._lastHtml !== item.html && !node.dataset.busy && !textSelectionIn(node) && (!state.downloadBusy || !node._lastHtml)) {
      node.innerHTML = checkBox("Sélectionner le téléchargement", 'data-download-check="' + esc(item.key) + '"') + item.html;
      node._lastHtml = item.html;
    }
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    existing.delete(item.key); index++;
  }
  for (const node of existing.values()) if (!node.dataset.busy) node.remove();
  state.downloadItems = new Map(wanted.map(item => [item.key, item.item]));
  // A temporary aria2 error must not discard the user's selection.
  if (!data.warning) state.downloadSelection = new Set([...state.downloadSelection].filter(key => state.downloadItems.has(key)));
  syncDownloadChecks();
  $("download-empty").classList.toggle("hidden", wanted.length > 0);
  $("download-warning").textContent = data.warning || ""; $("download-warning").classList.toggle("hidden", !data.warning);
  return wanted.some(item => ["active","waiting","pending","processing"].includes(item.item.status || item.item.state));
}
function schedulePoll(scope, delay) {
  if (!alive(scope)) return;
  clearTimeout(state.pollTimer);
  if (!document.hidden) state.pollTimer = setTimeout(() => pollDownloads(scope), delay);
}
async function pollDownloads(scope) {
  if (!alive(scope) || document.hidden) return;
  if (state.pollPromise?.scope === scope) return state.pollPromise.promise;
  clearTimeout(state.pollTimer);
  const promise = (async () => {
    let active = false;
    try {
      const data = await routeApi(scope, "/api/downloads");
      if (alive(scope)) active = reconcileDownloads(data);
    } catch (error) {
      if (alive(scope) && !abortError(error)) { $("download-warning").textContent = error.message; $("download-warning").classList.remove("hidden"); }
    } finally {
      if (state.pollPromise?.scope === scope) state.pollPromise = null;
      schedulePoll(scope, active ? 3000 : 8000);
    }
  })();
  state.pollPromise = {scope, promise};
  return promise;
}
function downloads(scope) {
  loadLocations({signal: scope.controller.signal}).catch(() => {});
  setHeader("Téléchargements", "Préparation et progression aria2. Sélection : clic, Ctrl ou Maj.");
  app.innerHTML = `<div class="toolbar selection-toolbar">
    <button class="secondary" data-batch-action="pause" disabled>Pause</button>
    <button class="secondary" data-batch-action="resume" disabled>Reprendre</button>
    <button class="secondary" data-batch-action="retry" disabled>Réessayer</button>
    <button class="danger" data-batch-action="remove" disabled>Arrêter / Retirer</button>
    <label class="check-label">${checkBox("Tout sélectionner", 'id="download-all"')} Tout cocher</label>
    <span class="selection-count" id="download-count">0 sélection</span>
    <button class="secondary" id="download-clear" disabled>Effacer</button>
    </div><div id="download-warning" class="notice hidden"></div><div id="download-list"></div><div id="download-empty" class="empty hidden">Aucun téléchargement.</div>`;
  pollDownloads(scope);
}
async function performDownloadAction(button) {
  if (state.downloadBusy) return;
  const card = button.closest(".download-card"), scope = state.scope;
  const isQueue = Boolean(button.dataset.queueAction);
  const action = button.dataset.queueAction || button.dataset.downloadAction;
  if (isQueue && action === "retry" && !(await askConfirm("Relancer la préparation ?", "Vérifie qu’aria2 ne télécharge pas déjà ce fichier pour éviter un doublon."))) return;
  if (!alive(scope)) return;
  card.dataset.busy = "1"; card.querySelectorAll("button").forEach(b => b.disabled = true);
  try {
    const path = isQueue ? `/api/downloads/queue/${encodeURIComponent(button.dataset.job)}/${action}` :
      `/api/downloads/${encodeURIComponent(button.dataset.gid)}/${action}`;
    await api(path, {method:"POST"});
    toast("Action effectuée");
  } catch (error) { toast(error.message, true); }
  finally {
    delete card.dataset.busy; delete card._lastHtml;
    card.querySelectorAll("button").forEach(b => b.disabled = false);
    if (alive(scope)) pollDownloads(scope);
  }
}

function entryIcon(entry) {
  if (entry.type === "directory") return "📁";
  const e = String(entry.extension || "").toLowerCase();
  if (["iso","img","bin","cue"].includes(e)) return "💿";
  if (["mkv","mp4","avi","mov"].includes(e)) return "🎬";
  if (isArchiveName(entry.name)) return "🗜";
  if (["mp3","flac","wav","m4a"].includes(e)) return "🎵";
  return "▤";
}
// A checked folder means the whole subtree. An unchecked child of a checked
// folder materializes the sibling selections, rather than deleting the folder.
function explorerCover(path) {
  let current = path;
  while (current) {
    if (state.explorerSelection.has(current)) return current;
    const parent = current.lastIndexOf("/");
    if (parent < 0) break;
    current = current.slice(0, parent);
  }
  return null;
}
function explorerSelected(path) { return explorerCover(path) !== null; }
function setExplorerSelection(path, checked) {
  if (!state.explorerNodes.has(path)) return;
  const cover = explorerCover(path);
  if (checked) {
    if (cover) return;
    for (const selected of state.explorerSelection) {
      if (selected.startsWith(path + "/")) state.explorerSelection.delete(selected);
    }
    state.explorerSelection.add(path);
    return;
  }
  if (cover && cover !== path) {
    const siblings = [];
    let current = cover;
    while (current !== path) {
      const children = state.explorerNodes.get(current)?.children || [];
      const next = children.find(entry => path === entry.path || path.startsWith(entry.path + "/"));
      if (!next) return; // Cannot safely split an unloaded parent.
      siblings.push(...children.filter(entry => entry.path !== next.path).map(entry => entry.path));
      current = next.path;
    }
    state.explorerSelection.delete(cover);
    siblings.forEach(sibling => state.explorerSelection.add(sibling));
  }
  for (const selected of state.explorerSelection) {
    if (selected === path || selected.startsWith(path + "/")) state.explorerSelection.delete(selected);
  }
}
function registerExplorerEntries(entries) {
  for (const entry of entries) state.explorerNodes.set(entry.path, {entry, children:null, open:false, loading:false});
  return entries;
}
function explorerRows(entries) {
  return entries.map(entry => {
    const path = esc(entry.path), isDir = entry.type === "directory", label = esc(entry.name);
    return `<article class="explorer-node" data-explorer-node="${path}">
      <div class="explorer-row" data-explorer-row="${path}" ${isDir ? `data-select-open="${path}"` : ""}>
        <div class="entry-name">
          ${checkBox("Sélectionner " + entry.name, `data-explorer-check="${path}"`)}
          ${isDir ? `<button class="expand-toggle" data-explorer-expand="${path}" aria-expanded="false" aria-label="Déplier ${label}">›</button>` : '<span class="explorer-indent"></span>'}
          ${isDir ? `<button class="entry-icon explorer-open" data-explorer-open="${path}" title="Ouvrir ${label}" aria-label="Ouvrir ${label}">📁</button>` : `<span class="entry-icon">${entryIcon(entry)}</span>`}
          ${isDir ? `<span class="explorer-name copy-text" title="${label}">${label}</span>` : `<strong class="copy-text" title="${label}">${label}</strong>`}
        </div><span class="entry-size copy-text">${isDir ? "—" : fmt(entry.size)}</span><span class="entry-modified copy-text">${dateTime(entry.modified)}</span>
      </div>
      ${isDir ? '<div class="explorer-children hidden" data-explorer-children></div>' : ""}
    </article>`;
  }).join("") || '<div class="empty explorer-empty">Ce dossier est vide.</div>';
}
function isArchiveName(name) {
  return /(?:\.part\d+\.rar|\.(?:7z|zip)\.\d{3,}|\.r\d{2}|\.(?:zip|rar|7z|tar|tgz|tbz|tbz2|txz|tzst|gz|bz2|xz)|\.tar\.zst)$/i.test(String(name || ""));
}
function selectedArchives() {
  return [...state.explorerSelection].filter(path => {
    const entry = state.explorerNodes.get(path)?.entry;
    return entry?.type === "file" && isArchiveName(entry.name);
  });
}
function syncExplorerChecks() {
  const partial = new Set();
  for (const path of state.explorerSelection) {
    let current = path;
    while (current.includes("/")) {
      current = current.slice(0, current.lastIndexOf("/"));
      partial.add(current);
    }
  }
  app.querySelectorAll("[data-explorer-check]").forEach(box => {
    const path = box.dataset.explorerCheck;
    box.checked = explorerSelected(path);
    box.indeterminate = !box.checked && partial.has(path);
    box.disabled = state.explorerBusy;
    box.closest(".explorer-row")?.classList.toggle("selected", box.checked || box.indeterminate);
  });
  const count = state.explorerSelection.size;
  if ($("explorer-count")) $("explorer-count").textContent = count ? plural(count, "élément sélectionné", "éléments sélectionnés") : "0 sélection";
  if ($("explorer-delete")) $("explorer-delete").disabled = !count || state.explorerBusy || state.moveJob?.state === "running";
  if ($("explorer-move")) $("explorer-move").disabled = !count || state.explorerBusy || state.moveJob?.state === "running";
  if ($("explorer-extract")) $("explorer-extract").disabled = !selectedArchives().length || state.explorerBusy || state.moveJob?.state === "running";
  if ($("explorer-rename")) $("explorer-rename").disabled = count !== 1 || state.explorerBusy || state.moveJob?.state === "running";
  if ($("explorer-clear")) $("explorer-clear").disabled = !count || state.explorerBusy;
  if ($("explorer-all")) {
    const all = $("explorer-all");
    all.checked = state.explorerRoots.length > 0 && state.explorerRoots.every(entry => explorerSelected(entry.path));
    all.indeterminate = !all.checked && count > 0;
    all.disabled = !state.explorerRoots.length || state.explorerBusy;
  }
}
async function toggleExplorerDirectory(path, retry = false) {
  const node = state.explorerNodes.get(path);
  const scope = state.scope, controller = state.explorerRequest;
  if (!node || node.entry.type !== "directory" || !alive(scope) || state.explorerBusy) return;
  const wrapper = app.querySelector('[data-explorer-node="' + CSS.escape(path) + '"]');
  const panel = wrapper?.querySelector(":scope > [data-explorer-children]");
  const button = wrapper?.querySelector(":scope > .explorer-row [data-explorer-expand]");
  if (!panel || !button) return;
  node.open = retry || !node.open;
  panel.classList.toggle("hidden", !node.open);
  button.setAttribute("aria-expanded", String(node.open));
  button.setAttribute("aria-label", (node.open ? "Replier " : "Déplier ") + node.entry.name);
  button.textContent = node.open ? "⌄" : "›";
  if (!node.open || node.children !== null || node.loading) return;
  node.loading = true;
  panel.innerHTML = '<div class="inline-loading">Chargement…</div>';
  try {
    const data = await api(`/api/storage?path=${encodeURIComponent(path)}`, {signal: controller.signal});
    if (!alive(scope) || state.explorerRequest !== controller || state.explorerNodes.get(path) !== node) return;
    if (data.path !== path) throw new Error("Dossier inaccessible.");
    node.children = registerExplorerEntries(data.entries || []);
    panel.innerHTML = explorerRows(node.children);
    syncExplorerChecks();
  } catch (error) {
    if (!alive(scope) || state.explorerRequest !== controller || abortError(error)) return;
    panel.innerHTML = `<div class="empty error">${esc(error.message)} <button class="secondary" data-explorer-retry="${esc(path)}">Réessayer</button></div>`;
  } finally { node.loading = false; }
}
async function storageView(path = "", scope = state.scope) {
  if (!alive(scope) || state.route !== "storage") return;
  setHeader("Explorateur", "Créer, renommer, déplacer, décompresser et supprimer. Sélection : clic, Ctrl ou Maj.");
  state.selectionAnchor = null;
  state.explorerRequest?.abort(); const controller = new AbortController(); state.explorerRequest = controller;
  state.explorerNodes = new Map(); state.explorerRoots = []; state.explorerSelection = new Set(); state.explorerBusy = false;
  loading();
  try {
    await loadLocations({signal: controller.signal});
    if (!alive(scope) || state.explorerRequest !== controller) return;
    path = preferredNamedPath(path);
    if (!path) {
      state.folder = "";
      app.innerHTML = `<div class="location-chips">${locationChips(null, "data-storage-path")}</div><div class="empty">Aucun stockage disponible.<div class="actions" style="justify-content:center;margin-top:12px"><button data-go="locations">Gérer les stockages</button></div></div>`;
      return;
    }
    app.innerHTML = `<div class="location-chips">${locationChips(path, "data-storage-path")}</div><div class="loading">Chargement…</div>`;
    const data = await api(`/api/storage?path=${encodeURIComponent(path)}`, {signal: controller.signal});
    if (!alive(scope) || state.explorerRequest !== controller) return;
    if (!isNamedDestination(data.path)) throw new Error("Destination non autorisée.");
    state.folder = data.path;
    state.explorerRoots = registerExplorerEntries(data.entries || []);
    app.innerHTML = `<div class="location-chips">${locationChips(data.path, "data-storage-path")}</div>
    <div class="toolbar explorer-toolbar">
      <button class="secondary" data-storage-path="${esc(parentPath(data.path))}" ${parentPath(data.path) === data.path ? "disabled" : ""}>↑ Parent</button>
      <div class="breadcrumbs">${breadcrumbs(data.path, "data-storage-path")}</div>
    </div>
    <form id="explorer-create" class="create-folder panel"><input id="explorer-name" placeholder="Nom du nouveau dossier" aria-label="Nom du nouveau dossier" required><button>＋ Créer un dossier</button></form>
    <div class="toolbar selection-toolbar explorer-actions">
      <button class="danger" id="explorer-delete" disabled>Supprimer</button>
      <button class="secondary" id="explorer-rename" disabled>Renommer</button>
      <button id="explorer-move" disabled>↪ Déplacer</button>
      <button id="explorer-extract" class="secondary" disabled>▤ Décompresser</button>
      <span class="muted" id="explorer-move-status"></span>
      <label class="check-label">${checkBox("Tout sélectionner", 'id="explorer-all"')} Tout cocher</label>
      <span class="selection-count" id="explorer-count">0 sélection</span>
      <button class="secondary" id="explorer-clear" disabled>Effacer</button>
    </div>
    <div id="explorer-move-result" class="hidden"></div>
    <section class="explorer-table"><div class="explorer-head"><span>Nom</span><span>Taille</span><span>Modifié</span></div>
      <div id="explorer-entries">${explorerRows(state.explorerRoots)}</div>
    </section>`;
    syncExplorerChecks(); renderMoveStatus();
  } catch (error) { if (alive(scope) && state.explorerRequest === controller && !abortError(error)) app.innerHTML = `<div class="location-chips">${locationChips(path, "data-storage-path")}</div><div class="empty error">${esc(error.message)}</div>`; }
}
function askConfirm(title, message) {
  $("confirm-title").textContent = title; $("confirm-message").textContent = message;
  $("confirm-modal").classList.remove("hidden"); $("confirm-modal").setAttribute("aria-hidden", "false");
  return new Promise(resolve => { state.confirmResolve = resolve; });
}
function closeConfirm(result) {
  $("confirm-modal").classList.add("hidden"); $("confirm-modal").setAttribute("aria-hidden", "true");
  if (state.confirmResolve) { state.confirmResolve(result); state.confirmResolve = null; }
}
async function renameSelectedEntry() {
  if (state.explorerBusy || state.moveJob?.state === "running" || state.explorerSelection.size !== 1) return;
  const [path] = state.explorerSelection, scope = state.scope, controller = state.explorerRequest;
  const oldName = state.explorerNodes.get(path)?.entry.name || path.split("/").pop();
  const name = window.prompt("Nouveau nom :", oldName);
  if (!name || name === oldName) return;
  state.explorerBusy = true; syncExplorerChecks();
  try {
    await api("/api/storage/entries", {method:"PATCH", headers:{"Content-Type":"application/json"}, body:JSON.stringify({path, new_name:name})});
    toast("Élément renommé"); if (alive(scope) && state.explorerRequest === controller) await storageView(state.folder, scope);
  } catch (error) { toast(error.message, true); }
  finally { if (alive(scope) && state.explorerRequest === controller) { state.explorerBusy = false; syncExplorerChecks(); } }
}
async function deleteSelectedEntries() {
  if (state.explorerBusy || state.moveJob?.state === "running" || !state.explorerSelection.size) return;
  const scope = state.scope, controller = state.explorerRequest, paths = [...state.explorerSelection];
  if (paths.length > 1000) { toast("Sélectionne au maximum 1000 éléments à la fois.", true); return; }
  const names = paths.slice(0,5).map(path => visiblePath(path)).join("\n");
  const extra = paths.length > 5 ? `\n… et ${paths.length - 5} autres` : "";
  if (!(await askConfirm(`Supprimer ${plural(paths.length, "élément")} ?`, names + extra + "\n\nLes dossiers sélectionnés et tout leur contenu seront supprimés définitivement."))) return;
  if (!alive(scope) || state.explorerRequest !== controller) return;
  state.explorerBusy = true; syncExplorerChecks();
  try {
    const data = await jsonPost("/api/storage/delete-batch", {paths, recursive:true});
    const deleted = data.deleted || [], failed = data.failed || [];
    if (failed.length) toast(`${deleted.length} supprimé(s), ${failed.length} refusé(s) : ${failed.map(f=>f.error).slice(0,2).join(" · ")}`, true);
    else toast(`${plural(deleted.length, "élément supprimé", "éléments supprimés")}`);
    if (deleted.length && alive(scope) && state.explorerRequest === controller) await storageView(state.folder, scope);
  } catch (error) { toast(error.message, true); }
  finally { if (alive(scope) && state.explorerRequest === controller) { state.explorerBusy = false; syncExplorerChecks(); } }
}

async function locations(scope) {
  setHeader("Stockages", "Gère les dossiers locaux disponibles pour les téléchargements.");
  loading();
  try {
    await loadLocations({signal: scope.controller.signal});
    if (!alive(scope)) return;
    app.innerHTML = `<section class="location-list">${namedLocations().map(loc => `
      <article class="panel location-row">
        <div class="copy-text"><strong>${esc(loc.label)}</strong> <span class="location-status ${loc.available ? "online" : "offline"}">${loc.available ? "Disponible" : "Hors ligne"}</span>
        <p>${esc(state.locationSources.find(s => s.id === loc.source)?.label || "Dossier local")}${loc.path ? " / " + esc(loc.path) : ""}</p></div>
        <div class="actions"><button class="secondary" data-location-open="${esc(loc.id)}" ${loc.available ? "" : "disabled"}>Explorer</button>
        <button class="secondary" data-location-rename="${esc(loc.id)}">Renommer</button>
        <button class="danger" data-location-remove="${esc(loc.id)}">Retirer</button></div>
      </article>`).join("")}</section>
      <section class="panel location-panel"><h2>Ajouter un stockage</h2>
      <form id="location-form" class="location-form">
      <label>Nom personnalisé<input name="label" required maxlength="100" placeholder="Ex. Films, Animes, SSD"></label>
      <div class="location-fields">
        <label>Source<select name="source" id="location-source">${state.locationSources.map(s => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join("")}</select></label>
        <label>Dossier relatif<input name="path" id="location-path" placeholder="Racine" autocomplete="off"></label>
        <div class="actions"><button type="button" class="secondary" id="location-parent">↑ Parent</button><button type="button" class="secondary" id="location-browse">Lister les dossiers</button></div>
        <div id="location-folders" class="location-chips"></div>
      </div>
      <div class="actions"><button type="submit" id="location-add">Ajouter le stockage</button></div></form></section>`;
    $("location-source").onchange = () => { $("location-path").value = ""; browseLocal(); };
    $("location-parent").onclick = () => { $("location-path").value = parentPath($("location-path").value); browseLocal(); };
    $("location-browse").onclick = browseLocal;
    if (state.locationSources.some(s => s.id === "zima_download")) $("location-source").value = "zima_download";
    browseLocal();
  } catch (error) { if (alive(scope) && !abortError(error)) errorView(error); }
}
async function browseLocal() {
  const scope = state.scope, source = $("location-source").value, path = $("location-path").value.trim();
  const target = $("location-folders"); target.innerHTML = "Chargement…";
  try {
    const data = await routeApi(scope, "/api/locations/source/" + source + "?path=" + encodeURIComponent(path));
    if (!alive(scope) || $("location-folders") !== target || $("location-path").value.trim() !== path || $("location-source").value !== source) return;
    target.innerHTML = data.folders.map(name => `<button type="button" class="secondary copy-label" data-local-folder="${esc([path, name].filter(Boolean).join("/"))}">📁 <span class="copy-text">${esc(name)}</span></button>`).join("") || '<span class="muted">Aucun sous-dossier.</span>';
  } catch (error) { if (alive(scope) && $("location-folders") === target && !abortError(error)) target.textContent = error.message; }
}
async function addLocation(form) {
  const scope = state.scope, btn = $("location-add"), body = Object.fromEntries(new FormData(form));
  btn.disabled = true; btn.textContent = "Ajout…";
  try { const data = await jsonPost("/api/locations", body); toast(data.warning || "Stockage ajouté", !!data.warning); if (alive(scope)) locations(scope); }
  catch (error) { toast(error.message, true); if (alive(scope)) { btn.disabled = false; btn.textContent = "Ajouter le stockage"; } }
}
async function locationAction(button) {
  const scope = state.scope, id = button.dataset.locationOpen || button.dataset.locationRename || button.dataset.locationRemove;
  const loc = state.locations.find(x => x.id === id);
  if (!loc) return;
  if (button.dataset.locationOpen) { state.folder = loc.virtual_path; return navigate("storage"); }
  try {
    if (button.dataset.locationRename) {
      const label = window.prompt("Nouveau nom :", loc.label); if (!label?.trim() || label === loc.label) return;
      await api("/api/locations/" + id, {method: "PATCH", headers: {"Content-Type":"application/json"}, body: JSON.stringify({label})});
    } else if (button.dataset.locationRemove) {
      if (!(await askConfirm("Retirer ce stockage ?", "Le stockage sera retiré de Debrid Magic. Aucun fichier ne sera supprimé."))) return;
      button.disabled = true;
      await api("/api/locations/" + id, {method: "DELETE"});
      if (state.destination === loc.virtual_path || state.destination.startsWith(loc.virtual_path + "/")) {
        state.destination = ""; localStorage.setItem("bebrid-destination", "");
      }
      if (state.folder === loc.virtual_path || state.folder.startsWith(loc.virtual_path + "/")) state.folder = "";
    }
    toast("Stockage mis à jour"); if (alive(scope)) locations(scope);
  } catch (error) { toast(error.message, true); if (alive(scope)) locations(scope); }
}

function navigate(route, force = false) {
  const handlers = {dashboard, magnets, links, downloads, locations, storage: scope => storageView(state.folder, scope)};
  if (!Object.hasOwn(handlers, route)) route = "dashboard";
  state.scope?.controller.abort(); state.explorerRequest?.abort();
  clearTimeout(state.pollTimer); state.pollPromise = null;
  state.selectionAnchor = null;
  state.route = route; state.scope = {controller: new AbortController()};
  if (location.hash !== "#/" + route) history.replaceState(null, "", "#/" + route);
  document.querySelectorAll("[data-route]").forEach(btn => btn.classList.toggle("active", btn.dataset.route === route));
  handlers[route](state.scope, force);
}

// The same selection rules apply to every selectable list. Native checkbox
// and keyboard changes still work; only visible, enabled rows form a range.
const rowChecks = "[data-check-torrent],[data-folder-select],[data-file-select],[data-link-index],[data-explorer-check],[data-download-check]";
function rowKey(box) {
  const d = box.dataset || {};
  if (d.checkTorrent !== undefined) return JSON.stringify(["torrent", d.checkTorrent]);
  if (d.folderSelect !== undefined) return JSON.stringify(["folder", d.owner, d.folderSelect]);
  if (d.fileSelect !== undefined) return JSON.stringify(["file", d.owner, d.fileSelect]);
  if (d.linkIndex !== undefined) return JSON.stringify(["link", state.links[Number(d.linkIndex)]?.link]);
  if (d.explorerCheck !== undefined) return JSON.stringify(["entry", d.explorerCheck]);
  if (d.downloadCheck !== undefined) return JSON.stringify(["download", d.downloadCheck]);
  if (d.browserCheck !== undefined) return JSON.stringify(["browser",d.browserCheck]);
  return null;
}
function visibleChecks() {
  return [...app.querySelectorAll(rowChecks)].filter(box => !box.disabled && box.getClientRects().length);
}
function rangeBetween(boxes, anchor, current) {
  const from = boxes.findIndex(box => rowKey(box) === anchor), to = boxes.indexOf(current);
  return from < 0 || to < 0 ? [current] : boxes.slice(Math.min(from,to), Math.max(from,to)+1);
}
function clearRows() {
  if (state.route === "magnets") for (const rec of state.torrents.values()) setTorrent(rec, false);
  else if (state.route === "links") state.linkSelection.clear();
  else if (state.route === "storage") state.explorerSelection.clear();
  else if (state.route === "downloads") state.downloadSelection.clear();
}
function rowChecked(box) {
  const d = box.dataset;
  if (d.checkTorrent !== undefined) return state.torrents.get(d.checkTorrent)?.all;
  if (d.folderSelect !== undefined || d.fileSelect !== undefined) {
    const rec = state.torrents.get(d.owner);
    if (!rec) return false;
    return d.fileSelect !== undefined ? selectedFile(rec, Number(d.fileSelect)) : descendants(rec,d.folderSelect).every(i => selectedFile(rec,i));
  }
  if (d.linkIndex !== undefined) return state.linkSelection.has(state.links[Number(d.linkIndex)]?.link);
  if (d.explorerCheck !== undefined) return explorerSelected(d.explorerCheck);
  if (d.downloadCheck !== undefined) return state.downloadSelection.has(d.downloadCheck);
  return false;
}
function setRow(box, checked) {
  const d = box.dataset;
  if (d.checkTorrent !== undefined) setTorrent(state.torrents.get(d.checkTorrent), checked);
  else if (d.folderSelect !== undefined || d.fileSelect !== undefined) {
    const rec = state.torrents.get(d.owner);
    setFiles(rec, d.fileSelect !== undefined ? [Number(d.fileSelect)] : descendants(rec,d.folderSelect), checked);
  } else if (d.linkIndex !== undefined) {
    const link = state.links[Number(d.linkIndex)]?.link;
    if (link) checked ? state.linkSelection.add(link) : state.linkSelection.delete(link);
  } else if (d.explorerCheck !== undefined) setExplorerSelection(d.explorerCheck, checked);
  else if (d.downloadCheck !== undefined) checked ? state.downloadSelection.add(d.downloadCheck) : state.downloadSelection.delete(d.downloadCheck);
}
function syncRows() {
  if (state.route === "magnets") for (const rec of state.torrents.values()) syncTorrentChecks(rec);
  else if (state.route === "links") syncLinkChecks();
  else if (state.route === "storage") syncExplorerChecks();
  else if (state.route === "downloads") syncDownloadChecks();
  updateSelection();
}
function selectRow(box, options = {}) {
  if (!box || box.disabled) return;
  const {shift = false, ctrl = false, checkbox = false} = options;
  const key = rowKey(box);
  if (!key) return;
  if (shift) {
    const range = rangeBetween(visibleChecks(),state.selectionAnchor,box);
    if (!ctrl) clearRows();
    range.forEach(item => setRow(item,true));
    if (!state.selectionAnchor || range.length === 1) state.selectionAnchor = key;
  } else {
    const checked = rowChecked(box);
    if (!ctrl && !checkbox) clearRows();
    setRow(box, ctrl || checkbox ? !checked : true);
    state.selectionAnchor = key;
  }
  syncRows();
}
const copyTextSelector = ".copy-text,.torrent-name";
function textSelectionIn(node) {
  const selection = document.getSelection?.();
  return selection && !selection.isCollapsed && selection.containsNode(node,true) ? selection : null;
}
function rowTextGesture(event, row) {
  const selection = textSelectionIn(row);
  const modified = event.shiftKey || event.ctrlKey || event.metaKey;
  if (modified) {
    // Ctrl/Maj is a row-selection shortcut, not an incidental text range.
    if (selection) selection.removeAllRanges();
    return false;
  }
  return !!selection || (event.detail > 1 && !!event.target.closest(copyTextSelector));
}
function copyLabelGesture(event, button) {
  if (!button?.classList.contains("copy-label") || !textSelectionIn(button)) return false;
  event.preventDefault();
  return true; // Dragging a folder/storage label must not navigate.
}
function handleRowClick(event) {
  const target = event.target;
  const checkbox = target.matches(rowChecks);
  if (checkbox) {
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey) return false;
    event.preventDefault();
    selectRow(target, {shift:event.shiftKey,ctrl:event.ctrlKey || event.metaKey,checkbox:true});
    setTimeout(syncRows, 0);
    return true;
  }
  if (target.closest("input, label, a, select, textarea, button, .tree-chevron")) return false;
  const row = target.closest(".explorer-row,.tree-file,summary,.torrent-row,.download-card");
  if (!row) return false;
  const box = row.querySelector(rowChecks);
  if (!box || box.disabled) return false;
  const summary = row.matches("summary");
  if (rowTextGesture(event,row)) {
    // A native summary click toggles the subtree; a text drag must not.
    if (summary) event.preventDefault();
    return true;
  }
  if (summary || !target.closest(copyTextSelector) || event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault();
  selectRow(box,{shift:event.shiftKey,ctrl:event.ctrlKey || event.metaKey});
  return true;
}
function handleRowDoubleClick(event) {
  if (event.ctrlKey || event.shiftKey || event.metaKey ||
      event.target.closest("input,button,a,label,select,textarea,.tree-chevron," + copyTextSelector)) return;
  const summary = event.target.closest("summary");
  if (summary && !textSelectionIn(summary)) {
    summary.parentElement.open = !summary.parentElement.open;
    return;
  }
  const row = event.target.closest("[data-select-open]");
  if (row && !textSelectionIn(row)) storageView(row.dataset.selectOpen);
}
function downloadActionFor(item, action) {
  if (!item) return null;
  if (item.state) {
    if (action === "retry" && item.state === "error") return "retry";
    if (action === "remove" && item.state !== "processing") return "remove";
    return null;
  }
  if (action === "pause" && ["active","waiting"].includes(item.status)) return "pause";
  if (action === "resume" && item.status === "paused") return "resume";
  if (action === "remove") return ["active","waiting","paused"].includes(item.status) ? "remove" : "purge";
  return null;
}
function syncDownloadChecks() {
  if (!$("download-list")) return;
  const keys = [...state.downloadItems.keys()], selected = keys.filter(key => state.downloadSelection.has(key));
  app.querySelectorAll("[data-download-check]").forEach(box => {
    box.checked = state.downloadSelection.has(box.dataset.downloadCheck);
    box.disabled = state.downloadBusy; box.closest(".download-card").classList.toggle("row-selected",box.checked);
  });
  $("download-count").textContent = plural(selected.length,"élément sélectionné","éléments sélectionnés");
  $("download-all").checked = keys.length > 0 && selected.length === keys.length;
  $("download-all").indeterminate = selected.length > 0 && selected.length < keys.length;
  $("download-all").disabled = !keys.length || state.downloadBusy;
  $("download-clear").disabled = !selected.length || state.downloadBusy;
  app.querySelectorAll("[data-batch-action]").forEach(button => button.disabled = state.downloadBusy || !selected.some(key => downloadActionFor(state.downloadItems.get(key),button.dataset.batchAction)));
}
async function performDownloadBatch(action) {
  if (state.downloadBusy) return;
  const scope = state.scope;
  const commands = [...state.downloadSelection].map(key => [key,downloadActionFor(state.downloadItems.get(key),action)]).filter(([,cmd]) => cmd);
  if (!commands.length) return;
  if (["remove","retry"].includes(action) && !(await askConfirm(action === "remove" ? "Arrêter ou retirer la sélection ?" : "Relancer la sélection ?",plural(commands.length,"téléchargement") + (action === "retry" ? " · Vérifie l’absence de doublons dans aria2." : " · Seuls les éléments compatibles avec cette action seront traités.")))) return;
  if (!alive(scope)) return;
  state.downloadBusy = true; syncDownloadChecks();
  let success = 0, errors = [];
  try {
    for (const [key,cmd] of commands) {
      try {
        await api("/api/downloads/" + (key.startsWith("q") ? "queue/" : "") + encodeURIComponent(key.slice(1)) + "/" + cmd,{method:"POST"});
        state.downloadSelection.delete(key); success++;
      } catch(error) { errors.push(error.message); }
    }
    toast(success + " action(s) effectuée(s)" + (errors.length ? " · " + errors.length + " échec(s) : " + errors[0] : ""),!!errors.length);
  } finally {
    state.downloadBusy = false;
    if (state.route === "downloads") { syncDownloadChecks(); pollDownloads(state.scope); }
  }
}

function syncBrowserChecks() {
  const count = state.browserSelection.size, total = state.browserFiles.length;
  $("browser-files").querySelectorAll("[data-browser-check]").forEach(box => {
    box.checked = state.browserSelection.has(Number(box.dataset.browserCheck));
    box.disabled = state.browserBusy; box.closest("[data-browser-row]").classList.toggle("row-selected",box.checked);
  });
  $("browser-select-all").checked = total > 0 && count === total;
  $("browser-select-all").indeterminate = count > 0 && count < total;
  $("browser-select-all").disabled = state.browserBusy || !total;
  $("browser-count").textContent = plural(count,"fichier sélectionné","fichiers sélectionnés");
  const direct = browserDirectorySupported();
  $("browser-all").classList.toggle("hidden",!direct);
  $("browser-all").disabled = state.browserBusy || !count;
  $("browser-zip").disabled = state.browserBusy || !count;
  $("browser-zip").classList.toggle("success",!direct);
  $("browser-zip").classList.toggle("secondary",direct);
  $("browser-close").disabled = state.browserBusy && state.browserMode === "directory";
  $("browser-stop").classList.toggle("hidden",!state.browserBusy || state.browserMode !== "directory");
  $("browser-hint").textContent = direct
    ? "Choisis un dossier sur ton PC, ou télécharge une archive ZIP unique."
    : "Téléchargement groupé en ZIP. L’accès direct à un dossier nécessite Chrome ou Edge et HTTPS.";
  $("browser-files").querySelectorAll(".browser-download").forEach(link=>{
    link.setAttribute("aria-disabled",String(state.browserBusy));
    link.tabIndex = state.browserBusy ? -1 : 0;
  });
}
function selectBrowserRow(box, event, checkbox = false) {
  if (state.browserBusy || box.disabled) return;
  const index = Number(box.dataset.browserCheck), ctrl = event.ctrlKey || event.metaKey;
  if (event.shiftKey) {
    const boxes = [...$("browser-files").querySelectorAll("[data-browser-check]")];
    const range = rangeBetween(boxes,state.browserAnchor,box);
    if (!ctrl) state.browserSelection.clear();
    range.forEach(item=>state.browserSelection.add(Number(item.dataset.browserCheck)));
    if (!state.browserAnchor || range.length === 1) state.browserAnchor = rowKey(box);
  } else {
    const checked = state.browserSelection.has(index);
    if (!ctrl && !checkbox) state.browserSelection.clear();
    if ((ctrl || checkbox) && checked) state.browserSelection.delete(index);
    else state.browserSelection.add(index);
    state.browserAnchor = rowKey(box);
  }
  syncBrowserChecks();
}

function handleBrowserRowClick(event) {
  if (event.target.closest("a")) { if (state.browserBusy) event.preventDefault(); return; }
  const row = event.target.closest("[data-browser-row]");
  const box = row?.querySelector("[data-browser-check]");
  if (!box || box.disabled) return;
  const checkbox = event.target === box;
  const modified = event.shiftKey || event.ctrlKey || event.metaKey;
  if (checkbox && !modified) return;
  if (!checkbox && rowTextGesture(event,row)) return;
  if (checkbox || modified || !event.target.closest(copyTextSelector)) event.preventDefault();
  selectBrowserRow(box,event,checkbox); setTimeout(syncBrowserChecks,0);
}

function moveFolderAllowed(path, paths = state.movePaths || []) {
  return isNamedDestination(path) && !paths.some(source => path === source || path.startsWith(source + "/"));
}
function moveDestinationAllowed(path, paths = state.movePaths || []) {
  return moveFolderAllowed(path, paths) && (state.moveMode === "extract" || !paths.some(source => path === parentPath(source)));
}
function syncMovePicker() {
  const creating = !!state.moveRequest && state.moveCreating === state.moveRequest;
  $("move-create-form").classList.toggle("hidden", !state.moveFolderReady);
  $("move-folder-name").disabled = !state.moveFolderReady || creating;
  $("move-create-button").disabled = !state.moveFolderReady || creating;
  $("move-choose").disabled = !state.moveValid || creating;
}
async function openMovePicker(mode = "move") {
  if (state.explorerBusy || !state.explorerSelection.size || state.moveJob?.state === "running") return;
  const paths = mode === "extract" ? selectedArchives() : [...state.explorerSelection];
  if (!paths.length) return;
  if (paths.length > 1000) return toast("Sélectionne au maximum 1000 éléments.",true);
  state.moveMode = mode;
  state.movePaths = paths;
  $("move-folder-name").value = "";
  $("move-title").textContent = mode === "extract" ? "Décompresser vers…" : "Déplacer vers…";
  $("move-summary").textContent = mode === "extract" ? plural(paths.length,"archive sélectionnée","archives sélectionnées") : plural(paths.length,"élément à déplacer","éléments à déplacer");
  $("move-choose").textContent = mode === "extract" ? "▤ Décompresser ici" : "↪ Déplacer ici";
  $("move-modal").classList.remove("hidden"); $("move-modal").setAttribute("aria-hidden","false");
  await browseMove(state.folder);
}
async function browseMove(path) {
  state.moveRequest?.abort();
  const controller = new AbortController(); state.moveRequest = controller;
  if (!state.movePaths) return;
  state.movePath = path; state.moveValid = false; state.moveFolderReady = false;
  syncMovePicker();
  $("move-locations").innerHTML = locationChips(path,"data-move-path");
  $("move-crumbs").innerHTML = breadcrumbs(path,"data-move-path");
  $("move-parent").disabled = parentPath(path) === path;
  $("move-current").textContent = visiblePath(path);
  $("move-hint").textContent = "";
  $("move-list").innerHTML = '<div class="inline-loading">Chargement…</div>';
  try {
    if (!isNamedDestination(path)) throw new Error("Stockage indisponible.");
    const data = await api("/api/storage?folders_only=true&path=" + encodeURIComponent(path),{signal:controller.signal});
    if (state.moveRequest !== controller || !state.movePaths) return;
    if (data.path !== path) throw new Error("Destination inaccessible.");
    state.moveFolderReady = moveFolderAllowed(path);
    state.moveValid = moveDestinationAllowed(path);
    syncMovePicker();
    $("move-hint").textContent = state.moveValid ? (state.moveMode === "extract" ? "Un dossier par archive sera créé. Les archives originales seront conservées." : "Aucun fichier existant ne sera écrasé.") : "Choisis un autre dossier de destination.";
    $("move-list").innerHTML = (data.folders || []).map(folder => `<button class="folder-card copy-label" data-move-path="${esc(folder.path)}" ${state.movePaths.some(source => folder.path === source || folder.path.startsWith(source+"/")) ? "disabled" : ""}><span>📁</span><strong class="copy-text">${esc(folder.name)}</strong></button>`).join("") || '<div class="empty">Aucun sous-dossier.</div>';
  } catch(error) {
    if (state.moveRequest !== controller || !state.movePaths || abortError(error)) return;
    $("move-list").innerHTML = '<div class="empty error">' + esc(error.message) + '</div>';
  }
}
async function createMoveFolder() {
  if (!state.movePaths || !state.moveFolderReady || state.moveCreating === state.moveRequest) return;
  const path = state.movePath, controller = state.moveRequest, paths = state.movePaths;
  const name = $("move-folder-name").value.trim();
  if (!name) return;
  const body = new FormData(); body.append("parent", path); body.append("name", name);
  state.moveCreating = controller;
  syncMovePicker();
  try {
    const data = await api("/api/storage/directories", {method:"POST", body});
    if (state.movePaths !== paths || state.moveRequest !== controller) return;
    if (data.path !== path + "/" + name || !moveFolderAllowed(data.path)) throw new Error("Dossier créé, mais destination inaccessible.");
    $("move-folder-name").value = "";
    await browseMove(data.path);
    toast("Dossier créé");
  } catch(error) {
    if (state.movePaths === paths && state.moveRequest === controller) toast(error.message, true);
  } finally {
    if (state.moveCreating === controller) state.moveCreating = null;
    if (state.movePaths === paths && state.moveRequest === controller) syncMovePicker();
  }
}
function closeMovePicker() {
  state.moveRequest?.abort(); state.movePaths = null; state.moveFolderReady = false;
  $("move-folder-name").value = "";
  $("move-modal").classList.add("hidden"); $("move-modal").setAttribute("aria-hidden","true");
}
async function submitMove() {
  if (!state.movePaths || !state.moveValid || state.moveCreating === state.moveRequest || state.moveJob?.state === "running") return;
  const paths = state.movePaths, destination = state.movePath, extracting = state.moveMode === "extract";
  if (!(await askConfirm((extracting ? "Décompresser " + plural(paths.length,"archive") : "Déplacer " + plural(paths.length,"élément")) + " ?", paths.slice(0,5).map(visiblePath).join("\n") + (paths.length > 5 ? "\n…" : "") + "\n\nVers : " + visiblePath(destination) + (extracting ? "\nUn dossier par archive ; les originaux seront conservés." : "\nAucun écrasement de fichier.")))) return;
  if (state.movePaths !== paths || state.movePath !== destination) return;
  $("move-choose").disabled = true;
  try {
    const data = await jsonPost(extracting ? "/api/storage/extract-batch" : "/api/storage/move-batch",{paths,destination});
    state.moveJob = data.job; closeMovePicker(); renderMoveStatus();
    toast(extracting ? "Décompression en cours…" : "Déplacement en cours…"); pollMove();
  } catch(error) { toast(error.message,true); if (state.movePaths === paths) $("move-choose").disabled = !state.moveValid; }
}
function moveResultSummary(job) {
  const extracting = job.operation === "extract";
  if (job.error) return extracting ? "Décompression refusée" : "Déplacement refusé";
  const moved = extracting ? plural(job.moved.length,"archive décompressée","archives décompressées") : plural(job.moved.length,"élément déplacé","éléments déplacés");
  return job.failed.length ? moved + " · " + plural(job.failed.length,"échec") : moved;
}
function moveResultHtml(job) {
  const hasErrors = !!job.error || job.failed.length > 0;
  return `<div class="move-result ${hasErrors ? "move-result-error" : ""}">
    <div class="move-result-header"><strong>${esc(moveResultSummary(job))}</strong><button class="secondary" id="move-dismiss">Fermer</button></div>
    ${hasErrors ? `<details class="move-result-details"><summary>Afficher les détails</summary><ul>${job.error ? `<li>${esc(job.error)}</li>` : ""}${job.failed.map(f => `<li><strong>${esc(visiblePath(f.path))}</strong> : ${esc(f.error)}</li>`).join("")}</ul></details>` : ""}
    </div>`;
}
function renderMoveStatus() {
  const job = state.moveJob, running = job?.state === "running", extracting = job?.operation === "extract";
  if ($("explorer-move-status")) $("explorer-move-status").textContent = running ? (extracting ? "Décompression en cours : " : "Déplacement en cours : ") + (job.moved.length + job.failed.length) + "/" + job.total : "";
  const result = $("explorer-move-result");
  if (result) {
    const show = job?.state === "done" && state.moveDismissed !== job.id;
    result.classList.toggle("hidden", !show);
    if (show && result.dataset.jobId !== job.id) {
      result.innerHTML = moveResultHtml(job);
      result.dataset.jobId = job.id;
    }
  }
  if ($("global-move-status")) { $("global-move-status").classList.toggle("hidden",!running); $("global-move-status").textContent = running ? (extracting ? "▤ " : "↪ ") + visiblePath(job.current || job.destination) + " · " + (job.moved.length + job.failed.length) + "/" + job.total : ""; }
  if (state.route === "storage") syncExplorerChecks();
}
async function pollMove(initial = false) {
  if (state.movePolling) return;
  state.movePolling = true;
  try {
    const previous = state.moveJob;
    const data = await api("/api/storage/move-status"); state.moveJob = data.job;
    renderMoveStatus();
    if (state.moveJob?.state === "done" && previous?.state === "running") {
      const job = state.moveJob, error = !!job.error || job.failed.length > 0;
      toast(moveResultSummary(job) + (error ? " — voir les détails dans l’explorateur." : ""),error);
      if (state.route === "storage") storageView(state.folder,state.scope);
    } else if (!initial && previous?.state === "running" && !state.moveJob) {
      toast("Le serveur a redémarré pendant l’opération. Vérifie la source et la destination.",true);
    }
  } catch(error) {
    if (state.moveJob?.state === "running") toast("Suivi de l’opération momentanément indisponible.",true);
  } finally {
    state.movePolling = false;
    if (state.moveJob?.state === "running") setTimeout(pollMove,1800);
  }
}

app.addEventListener("click", event => {
  if (handleRowClick(event)) return;
  const button = event.target.closest("button");
  if (button && !button.disabled) {
    if (copyLabelGesture(event,button)) return;
    if (button.dataset.go) return navigate(button.dataset.go);
    if (button.hasAttribute("data-local-folder")) { $("location-path").value = button.dataset.localFolder; return browseLocal(); }
    if (button.dataset.locationOpen || button.dataset.locationRename || button.dataset.locationRemove) return locationAction(button);
    if (button.id === "batch-download") return openFolder(selectionBatch());
    if (button.id === "batch-delete") return deleteRemoteSelection();
    if (button.id === "clear-selection") return clearSelection();
    if (button.dataset.expand) return toggleTorrent(button.dataset.expand);
    if (button.dataset.retryFiles) { const rec = state.torrents.get(button.dataset.retryFiles); rec.error = ""; return loadTorrentFiles(rec, state.scope); }
    if (button.dataset.downloadAction || button.dataset.queueAction) return performDownloadAction(button);
    if (button.hasAttribute("data-storage-path")) return storageView(button.dataset.storagePath);
    if (button.hasAttribute("data-explorer-expand")) return toggleExplorerDirectory(button.dataset.explorerExpand);
    if (button.hasAttribute("data-explorer-retry")) return toggleExplorerDirectory(button.dataset.explorerRetry, true);
    if (button.hasAttribute("data-explorer-open")) return storageView(button.dataset.explorerOpen);
    if (button.id === "explorer-clear") { state.selectionAnchor = null; state.explorerSelection.clear(); return syncExplorerChecks(); }
    if (button.id === "explorer-move") return openMovePicker();
    if (button.id === "explorer-extract") return openMovePicker("extract");
    if (button.id === "move-dismiss") { state.moveDismissed = state.moveJob?.id; return renderMoveStatus(); }
    if (button.id === "download-clear") { state.selectionAnchor = null; state.downloadSelection.clear(); return syncDownloadChecks(); }
    if (button.dataset.batchAction) return performDownloadBatch(button.dataset.batchAction);
    if (button.id === "explorer-rename") return renameSelectedEntry();
    if (button.id === "explorer-delete") return deleteSelectedEntries();
  }
});
app.addEventListener("dblclick", handleRowDoubleClick);
app.addEventListener("change", event => {
  const box = event.target;
  if (box.id === "download-all") {
    state.selectionAnchor = null;
    state.downloadSelection = box.checked ? new Set(state.downloadItems.keys()) : new Set();
    return syncDownloadChecks();
  }
  if (box.id === "explorer-all" || box.id === "select-all") state.selectionAnchor = null;
  if (rowKey(box)) state.selectionAnchor = rowKey(box);
  if (box.hasAttribute("data-download-check")) {
    if (box.checked) state.downloadSelection.add(box.dataset.downloadCheck); else state.downloadSelection.delete(box.dataset.downloadCheck);
    return syncDownloadChecks();
  }
  if (box.id === "explorer-all") {
    if (state.explorerBusy) return;
    state.explorerSelection.clear();
    if (box.checked) state.explorerRoots.forEach(entry => state.explorerSelection.add(entry.path));
    return syncExplorerChecks();
  }
  if (box.hasAttribute("data-explorer-check")) {
    if (!state.explorerBusy) setExplorerSelection(box.dataset.explorerCheck, box.checked);
    return syncExplorerChecks();
  }
  if (box.id === "select-all") {
    if (state.route === "magnets") for (const rec of state.torrents.values()) { if (torrentMatch(rec)) { setTorrent(rec, box.checked); syncTorrentChecks(rec); } }
    else { for (const link of state.links.filter(linkMatch)) box.checked ? state.linkSelection.add(link.link) : state.linkSelection.delete(link.link); syncLinkChecks(); }
  } else if (box.hasAttribute("data-check-torrent")) {
    const rec = state.torrents.get(box.dataset.checkTorrent); setTorrent(rec, box.checked); syncTorrentChecks(rec);
  } else if (box.hasAttribute("data-file-select") || box.hasAttribute("data-folder-select")) {
    const rec = state.torrents.get(box.dataset.owner);
    const indices = box.hasAttribute("data-file-select") ? [Number(box.dataset.fileSelect)] : descendants(rec, box.dataset.folderSelect);
    setFiles(rec, indices, box.checked); syncTorrentChecks(rec);
  } else if (box.hasAttribute("data-link-index")) {
    const link = state.links[Number(box.dataset.linkIndex)];
    box.checked ? state.linkSelection.add(link.link) : state.linkSelection.delete(link.link); syncLinkChecks();
  }
  updateSelection();
});
app.addEventListener("input", event => {
  if (event.target.id !== "selection-search") return;
  state.selectionAnchor = null;
  if (state.route === "magnets") { state.torrentFilter = event.target.value; applyTorrentFilter(); }
  else { state.linkFilter = event.target.value; applyLinkFilter(); }
});
app.addEventListener("submit", async event => {
  if (event.target.id === "location-form") { event.preventDefault(); return addLocation(event.target); }
  if (event.target.id !== "explorer-create") return; event.preventDefault();
  if (state.explorerBusy) return;
  const scope = state.scope, body = new FormData(); body.append("parent", state.folder); body.append("name", $("explorer-name").value);
  try { await api("/api/storage/directories", {method:"POST", body}); if (alive(scope)) storageView(state.folder, scope); toast("Dossier créé"); } catch (error) { toast(error.message, true); }
});

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
  const dark = document.documentElement.dataset.theme === "dark";
  $("theme-toggle").textContent = dark ? "☀ Thème clair" : "☾ Thème sombre";
  $("theme-toggle").setAttribute("aria-pressed", String(dark));
}
applyTheme(localStorage.getItem("debrid-theme") || "light");
$("theme-toggle").onclick = () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("debrid-theme", theme); applyTheme(theme);
};
$("refresh-view").onclick = () => navigate(state.route, true);
document.querySelectorAll("[data-route]").forEach(button => button.onclick = () => navigate(button.dataset.route));
$("folder-modal").addEventListener("click", event => {
  const button = event.target.closest("[data-picker-path]"); if (button && !button.disabled && !state.submitting && !copyLabelGesture(event,button)) browse(button.dataset.pickerPath);
});
$("folder-close").onclick = $("folder-close-backdrop").onclick = $("folder-cancel").onclick = closeFolder;
$("folder-parent").onclick = () => browse(parentPath(state.pickerPath));
$("folder-create-form").onsubmit = async event => {
  event.preventDefault(); if (!state.pickerValid || !isNamedDestination(state.pickerPath) || state.submitting) return;
  const path = state.pickerPath, body = new FormData(); body.append("parent", path); body.append("name", $("folder-name").value);
  try { await api("/api/storage/directories", {method:"POST", body}); $("folder-name").value = ""; if (state.pendingBatch) browse(path); toast("Dossier créé"); } catch (error) { toast(error.message, true); }
};
$("folder-choose").onclick = submitBatch;
$("folder-pc").onclick = submitBrowser;
$("move-modal").addEventListener("click", event => {
  const button = event.target.closest("[data-move-path]");
  if (button && !button.disabled && !copyLabelGesture(event,button)) browseMove(button.dataset.movePath);
});
$("move-close").onclick = $("move-backdrop").onclick = $("move-cancel").onclick = closeMovePicker;
$("move-parent").onclick = () => browseMove(parentPath(state.movePath));
$("move-create-form").onsubmit = event => { event.preventDefault(); createMoveFolder(); };
$("move-choose").onclick = submitMove;
$("browser-close").onclick = $("browser-backdrop").onclick = closeBrowser;
$("browser-all").onclick = downloadBrowserAll;
$("browser-zip").onclick = downloadBrowserZip;
$("browser-stop").onclick = () => state.browserAbort?.abort();
$("browser-select-all").onchange = event => {
  state.browserSelection = event.target.checked ? new Set(state.browserFiles.map((_,i)=>i)) : new Set();
  state.browserAnchor=null; syncBrowserChecks();
};
$("browser-files").addEventListener("change", event => {
  if (!event.target.matches("[data-browser-check]")) return;
  const box=event.target,index=Number(box.dataset.browserCheck);
  box.checked ? state.browserSelection.add(index) : state.browserSelection.delete(index);
  state.browserAnchor=rowKey(box); syncBrowserChecks();
});
$("browser-files").addEventListener("click", handleBrowserRowClick);
document.addEventListener("keydown", event => {
  if (event.key === "Escape") { if (state.confirmResolve) closeConfirm(false); else if (!$("browser-modal").classList.contains("hidden")) closeBrowser(); else if (state.movePaths) closeMovePicker(); else closeFolder(); }
});
$("confirm-cancel").onclick = $("confirm-backdrop").onclick = () => closeConfirm(false);
$("confirm-ok").onclick = () => closeConfirm(true);
document.addEventListener("visibilitychange", () => { clearTimeout(state.pollTimer); if (!document.hidden && state.route === "downloads") pollDownloads(state.scope); });
window.addEventListener("hashchange", () => navigate(location.hash.replace("#/", "") || "dashboard"));
health();
pollMove(true);
navigate(location.hash.replace("#/", "") || "dashboard");
