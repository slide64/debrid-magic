"use strict";

const $ = id => document.getElementById(id);
const app = $("app");
const state = {
  route: "", scope: null, pollTimer: null, pollPromise: null,
  destination: localStorage.getItem("bebrid-destination") || "",
  folder: "", explorerEntry: null, favorites: [], favoriteLoaded: false,
  explorerRequest: null, pickerRequest: null, pickerPath: "", pickerValid: false,
  pendingBatch: null, submitting: false, confirmResolve: null,
  torrents: new Map(), torrentAt: 0, torrentFilter: "",
  links: [], linkAt: 0, linkSelection: new Set(), linkFilter: "", linkSource: "all", linkWarnings: [],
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
const parentPath = path => path.split("/").filter(Boolean).slice(0, -1).join("/");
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
    <label class="check-label">${checkBox("Tout sélectionner dans la liste", 'id="select-all"')} Tout cocher</label>
    <span id="selection-count" class="selection-count">0 sélection</span>
    <button class="secondary clear-selection" id="clear-selection" disabled>Effacer</button>
    ${kind === "links" ? '<div class="source-tabs" aria-label="Source"><button data-source="all">Tous</button><button data-source="saved">Sauvegardés</button><button data-source="history">Historique</button></div>' : ''}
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
      ${checkBox("Sélectionner " + name, `data-check-torrent="${id}" ${ready(rec) ? "" : "disabled"}`)}
      <button class="expand-toggle" data-expand="${id}" aria-label="Afficher les fichiers de ${esc(name)}" aria-expanded="${rec.open}" ${ready(rec) ? "" : "disabled"}>${rec.open ? "⌄" : "›"}</button>
      <span class="item-symbol">⬡</span>
      <button class="torrent-name grow" data-expand="${id}" ${ready(rec) ? "" : "disabled"}>${esc(name)}</button>
      <span class="item-size">${fmt(rec.info.size)}</span>
      <span class="badge ${code === 4 ? "ready" : code >= 5 ? "failed" : "active"}">${esc(status)}</span>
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
      <span class="tree-icon">📁</span><strong>${esc(folder.name)}</strong></summary>
      <div class="tree-children">${walk(folder)}</div></details>`).join("") +
      node.files.map(({file, index}) => `<div class="tree-file">
        ${checkBox("Sélectionner " + file.name, `data-file-select="${index}" data-owner="${id}"`)}
        <span class="tree-icon">▤</span><span class="grow">${esc(file.name)}</span><span class="item-size">${fmt(file.size)}</span>
      </div>`).join("");
  }
  return `<div class="file-tree">${walk(treeFor(rec.files))}</div>`;
}
function getTorrentRow(id) { return app.querySelector('[data-torrent="' + CSS.escape(String(id)) + '"]'); }
function syncTorrentChecks(rec, row = getTorrentRow(rec.info.id)) {
  if (!row) return;
  const master = row.querySelector("[data-check-torrent]");
  master.checked = rec.all; master.indeterminate = !rec.all && rec.selected.size > 0;
  row.classList.toggle("is-selected", torrentSelected(rec));
  row.querySelectorAll("[data-file-select]").forEach(box => { box.checked = selectedFile(rec, Number(box.dataset.fileSelect)); });
  row.querySelectorAll("[data-folder-select]").forEach(box => {
    const ids = descendants(rec, box.dataset.folderSelect), count = ids.filter(i => selectedFile(rec, i)).length;
    box.checked = ids.length > 0 && count === ids.length; box.indeterminate = count > 0 && count < ids.length;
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
  setHeader("Torrents", "Sélectionne les torrents, dossiers ou fichiers à télécharger.");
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
      if (!ready(rec)) { setTorrent(rec, false); rec.files = null; rec.groups = null; rec.open = false; }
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
  const source = state.linkSource;
  return (source === "all" || link.sources.includes(source)) &&
    (linkName(link) + " " + (link.host || "")).toLowerCase().includes(state.linkFilter.toLowerCase());
}
function renderLinks() {
  app.innerHTML = selectionToolbar("links", state.linkFilter) +
    (state.linkWarnings.length ? `<div class="notice">${esc(state.linkWarnings.join(" · "))}</div>` : "") +
    `<div id="link-list" class="selection-list">${state.links.map((link, index) =>
      `<article class="link-row torrent-row" data-link-row="${index}" ${linkMatch(link) ? "" : "hidden"}>
        ${checkBox("Sélectionner " + linkName(link), `data-link-index="${index}"`)}
        <span class="item-symbol">↗</span><div class="grow"><strong>${esc(linkName(link))}</strong><div class="meta">${esc(link.host || "—")} · ${dateTime(link.date)}</div></div>
        <span class="item-size">${link.size ? fmt(link.size) : "—"}</span>
        <span class="badge ${link.sources.includes("saved") ? "ready" : "active"}">${link.sources.includes("saved") ? "Sauvegardé" : "Historique"}</span>
      </article>`).join("")}</div><div id="list-empty" class="empty hidden">Aucun lien. Les liens sauvegardés et l’historique activé sur AllDebrid apparaîtront ici.</div>`;
  applyLinkFilter(); syncLinkChecks();
}
function applyLinkFilter() {
  app.querySelectorAll("[data-link-row]").forEach(row => row.hidden = !linkMatch(state.links[Number(row.dataset.linkRow)]));
  app.querySelectorAll("[data-source]").forEach(button => button.classList.toggle("active", button.dataset.source === state.linkSource));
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
  setHeader("Liens débridés", "Liens sauvegardés et historique AllDebrid.");
  if (state.linkAt) renderLinks(); else loading();
  if (!force && Date.now() - state.linkAt < 20000) return;
  try {
    const data = await routeApi(scope, "/api/links");
    if (!alive(scope)) return;
    state.links = (data.links || []).map(item => ({...item, sources: item.sources || []}));
    const urls = new Set(state.links.map(link => link.link));
    state.linkSelection = new Set([...state.linkSelection].filter(url => urls.has(url)));
    state.linkWarnings = data.warnings || []; state.linkAt = Date.now(); renderLinks();
  } catch (error) { if (alive(scope) && !abortError(error)) state.linkAt ? toast(error.message, true) : errorView(error); }
}
function selectionBatch() {
  if (state.route === "links") {
    const items = state.links.filter(link => state.linkSelection.has(link.link)).map(link => ({source_link: link.link, filename: link.filename || "", relative_dir: ""}));
    return {kind: "links", items, torrents: [], summary: plural(items.length, "lien")};
  }
  const items = [], torrents = [];
  let fullCount = 0;
  for (const rec of state.torrents.values()) {
    if (!ready(rec)) continue;
    if (rec.all) {
      torrents.push(String(rec.info.id));
      fullCount += 1;
    } else for (const index of rec.selected) {
      const f = rec.files?.[index];
      if (f) items.push({source_link: f.source_link, filename: f.name, relative_dir: f.relative_dir || ""});
    }
  }
  return {kind: "magnets", items, torrents, summary: [fullCount ? plural(fullCount, "torrent entier", "torrents entiers") : "", items.length ? plural(items.length, "fichier") : ""].filter(Boolean).join(" + ") || "0 fichier"};
}
function updateSelection() {
  if (!$("batch-download") || !["magnets", "links"].includes(state.route)) return;
  const batch = selectionBatch(), count = batch.items.length + batch.torrents.length;
  $("selection-count").textContent = count ? batch.summary : "0 sélection";
  $("batch-download").disabled = !count || state.submitting;
  $("clear-selection").disabled = !count;
  const selectAll = $("select-all");
  const visible = state.route === "magnets" ? [...state.torrents.values()].filter(rec => ready(rec) && torrentMatch(rec)) : state.links.filter(linkMatch);
  const checked = state.route === "magnets" ? visible.filter(rec => rec.all).length : visible.filter(link => state.linkSelection.has(link.link)).length;
  const partial = state.route === "magnets" && visible.some(rec => !rec.all && torrentSelected(rec));
  selectAll.checked = visible.length > 0 && checked === visible.length;
  selectAll.indeterminate = partial || (checked > 0 && checked < visible.length);
  selectAll.disabled = !visible.length;
}
function clearSelection(kind = state.route) {
  if (kind === "magnets") {
    for (const rec of state.torrents.values()) { setTorrent(rec, false); if (state.route === kind) syncTorrentChecks(rec); }
  } else {
    state.linkSelection.clear(); if (state.route === kind) syncLinkChecks();
  }
  updateSelection();
}

function breadcrumbs(path, attr, rootLabel = "Stockage") {
  let accumulated = "";
  return `<button class="crumb" ${attr}="">${rootLabel}</button>` +
    path.split("/").filter(Boolean).map(part => {
      accumulated = accumulated ? accumulated + "/" + part : part;
      return `<span>›</span><button class="crumb" ${attr}="${esc(accumulated)}">${esc(part)}</button>`;
    }).join("");
}
async function openFolder(batch) {
  if (!batch.items.length && !batch.torrents.length) return;
  state.pendingBatch = batch; state.pickerValid = false;
  $("batch-summary").textContent = batch.summary;
  $("folder-modal").classList.remove("hidden"); $("folder-modal").setAttribute("aria-hidden", "false");
  $("recent-destinations").classList.add("hidden");
  $("folder-choose").disabled = true;
  const pending = batch;
  api("/api/storage/recent").then(data => {
    if (state.pendingBatch !== pending) return;
    $("recent-list").innerHTML = (data.recent || []).map(path => `<button class="recent-chip" data-picker-path="${esc(path)}">◷ /${esc(path)}</button>`).join("");
    $("recent-destinations").classList.toggle("hidden", !(data.recent || []).length);
  }).catch(() => {});
  await browse(state.destination, true);
}
async function browse(path = "", fallback = false) {
  state.pickerRequest?.abort();
  const controller = new AbortController(); state.pickerRequest = controller;
  state.pickerValid = false; $("folder-choose").disabled = true; $("folder-parent").disabled = true;
  $("folder-list").innerHTML = '<div class="inline-loading">Chargement…</div>';
  try {
    const data = await api(`/api/storage?folders_only=true&path=${encodeURIComponent(path)}`, {signal: controller.signal});
    if (state.pickerRequest !== controller || !state.pendingBatch) return;
    state.pickerPath = data.path; state.pickerValid = true;
    $("folder-path").textContent = "/" + data.path;
    $("folder-crumbs").innerHTML = breadcrumbs(data.path, "data-picker-path");
    $("folder-parent").disabled = !data.path;
    $("folder-choose").disabled = state.submitting;
    $("folder-list").innerHTML = (data.folders || []).map(folder => `<button class="folder-card" data-picker-path="${esc(folder.path)}"><span>📁</span><strong>${esc(folder.name)}</strong></button>`).join("") || '<div class="empty">Aucun sous-dossier.</div>';
  } catch (error) {
    if (abortError(error) || !state.pendingBatch || state.pickerRequest !== controller) return;
    if (fallback && path) return browse("");
    $("folder-list").innerHTML = `<div class="empty error">${esc(error.message)}</div>`;
    $("folder-parent").disabled = !state.pickerPath;
  }
}
function closeFolder() {
  if (state.submitting) return;
  state.pickerRequest?.abort(); state.pendingBatch = null;
  $("folder-modal").classList.add("hidden"); $("folder-modal").setAttribute("aria-hidden", "true");
}
async function submitBatch() {
  if (!state.pendingBatch || !state.pickerValid || state.submitting) return;
  const batch = state.pendingBatch, destination = state.pickerPath;
  state.submitting = true; $("folder-choose").disabled = true; $("folder-choose").textContent = "Envoi…";
  try {
    const data = await jsonPost("/api/downloads/batch", {destination, items: batch.items, torrents: batch.torrents});
    state.destination = destination; localStorage.setItem("bebrid-destination", destination);
    clearSelection(batch.kind);
    toast(`${plural(data.queued, "sélection")} ajoutée(s) à la file serveur.`);
    state.submitting = false; closeFolder();
  } catch (error) { toast(error.message, true); }
  finally {
    state.submitting = false; $("folder-choose").textContent = "⇩ Télécharger ici";
    $("folder-choose").disabled = !state.pickerValid; updateSelection();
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
  return `<div class="grow"><strong>${esc(name)}</strong><div class="meta">${fmt(done)} / ${fmt(total)} · ${fmt(d.downloadSpeed)}/s · ${esc(statusLabel[d.status] || d.status)}</div>
    <div class="progress" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent}%"></span></div>
    ${d.errorMessage ? `<div class="error-text">${esc(d.errorMessage)}</div>` : ""}</div><span class="percent">${percent}%</span><div class="actions">${downloadActions(d)}</div>`;
}
function queueHtml(job) {
  const label = job.state === "processing" ? "Préparation…" : job.state === "error" ? "Erreur" : "En attente de préparation";
  return `<div class="grow"><strong>${esc(job.filename || "Lien à débrider")}</strong><div class="meta">/${esc([job.destination, job.relative_dir].filter(Boolean).join("/"))} · ${label}</div>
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
    if (node._lastHtml !== item.html && !node.dataset.busy) { node.innerHTML = item.html; node._lastHtml = item.html; }
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    existing.delete(item.key); index++;
  }
  for (const node of existing.values()) if (!node.dataset.busy) node.remove();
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
  setHeader("Téléchargements", "Préparation des liens et progression aria2.");
  app.innerHTML = '<div id="download-warning" class="notice hidden"></div><div id="download-list"></div><div id="download-empty" class="empty hidden">Aucun téléchargement.</div>';
  pollDownloads(scope);
}
async function performDownloadAction(button) {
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
  if (["zip","rar","7z","gz"].includes(e)) return "🗜";
  if (["mp3","flac","wav","m4a"].includes(e)) return "🎵";
  return "▤";
}
async function loadFavorites(force = false) {
  if (state.favoriteLoaded && !force) return;
  try { const data = await api("/api/storage/favorites"); state.favorites = data.favorites || []; state.favoriteLoaded = true; }
  catch { state.favorites = []; }
}
function favoritesHtml() {
  return state.favorites.length ? `<section class="favorite-bar"><span>Favoris</span>${state.favorites.map(favorite => `<button class="favorite-chip" data-storage-path="${esc(favorite.path)}" title="/${esc(favorite.path)}">★ ${esc(favorite.label)}</button>`).join("")}</section>` : "";
}
function selectStorageRow(row) {
  app.querySelectorAll(".explorer-row.selected").forEach(el => el.classList.remove("selected"));
  state.explorerEntry = row ? JSON.parse(row.dataset.entry) : null;
  if (row) row.classList.add("selected");
  if ($("explorer-delete")) $("explorer-delete").disabled = !state.explorerEntry;
  if ($("explorer-rename")) $("explorer-rename").disabled = !state.explorerEntry;
}
async function storageView(path = "", scope = state.scope) {
  if (!alive(scope) || state.route !== "storage") return;
  setHeader("Explorateur", "Double-clique un dossier ou sélectionne un élément.");
  state.explorerRequest?.abort(); const controller = new AbortController(); state.explorerRequest = controller;
  selectStorageRow(null); loading();
  try {
    const [data] = await Promise.all([
      api(`/api/storage?path=${encodeURIComponent(path)}`, {signal: controller.signal}), loadFavorites()
    ]);
    if (!alive(scope) || state.explorerRequest !== controller) return;
    state.folder = data.path;
    app.innerHTML = favoritesHtml() + `<div class="toolbar explorer-toolbar">
      <button class="secondary" data-storage-path="${esc(parentPath(data.path))}" ${data.path ? "" : "disabled"}>↑ Parent</button>
      <div class="breadcrumbs">${breadcrumbs(data.path, "data-storage-path")}</div>
      <button class="secondary" id="explorer-destination">Utiliser comme destination</button>
      <button class="secondary" id="explorer-favorite" ${data.path ? "" : "disabled"}>${state.favorites.some(f => f.path === data.path) ? "★ Retirer des favoris" : "☆ Ajouter aux favoris"}</button>
    </div>
    <div class="toolbar explorer-actions"><button class="secondary" id="explorer-rename" disabled>Renommer</button><button class="danger" id="explorer-delete" disabled>Supprimer</button></div>
    <section class="explorer-table"><div class="explorer-head"><span>Nom</span><span>Taille</span><span>Modifié</span></div>
      <div id="explorer-entries">${(data.entries || []).map(entry => `<article class="explorer-row" tabindex="0" data-entry='${esc(JSON.stringify(entry))}'>
      <div class="entry-name"><span class="entry-icon">${entryIcon(entry)}</span><strong title="${esc(entry.name)}">${esc(entry.name)}</strong></div><span>${entry.type === "directory" ? "—" : fmt(entry.size)}</span><span>${dateTime(entry.modified)}</span></article>`).join("") || '<div class="empty">Ce dossier est vide.</div>'}</div>
    </section><form id="explorer-create" class="create-folder panel"><input id="explorer-name" placeholder="Nouveau dossier" required><button>Créer ici</button></form>`;
  } catch (error) { if (alive(scope) && state.explorerRequest === controller && !abortError(error)) errorView(error); }
}
function useDestination(path) {
  state.destination = path; localStorage.setItem("bebrid-destination", path); toast("Destination : /" + path);
}
async function favoritePath(path, remove = false) {
  const scope = state.scope;
  try {
    if (remove) await api(`/api/storage/favorites?path=${encodeURIComponent(path)}`, {method:"DELETE"});
    else { const body = new FormData(); body.append("path", path); await api("/api/storage/favorites", {method:"POST", body}); }
    await loadFavorites(true);
    if (alive(scope)) storageView(state.folder, scope);
    toast(remove ? "Favori retiré" : "Favori ajouté");
  } catch (error) { toast(error.message, true); }
}
function openEntryMenu(x, y) {
  const menu = $("entry-menu"), entry = state.explorerEntry;
  if (!entry) return;
  for (const id of ["menu-open","menu-destination","menu-favorite"]) $(id).classList.toggle("hidden", entry.type !== "directory");
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - 230))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - 260))}px`;
  menu.classList.remove("hidden");
}
function closeEntryMenu() { $("entry-menu").classList.add("hidden"); }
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
  const entry = state.explorerEntry, scope = state.scope;
  if (!entry) return;
  const name = window.prompt("Nouveau nom :", entry.name);
  if (!name || name === entry.name) return;
  try {
    await api("/api/storage/entries", {method:"PATCH", headers:{"Content-Type":"application/json"}, body:JSON.stringify({path:entry.path, new_name:name})});
    toast("Élément renommé"); if (alive(scope)) storageView(state.folder, scope);
  } catch (error) { toast(error.message, true); }
}
async function deleteSelectedEntry() {
  const entry = state.explorerEntry, scope = state.scope;
  if (!entry) return;
  if (!(await askConfirm("Supprimer cet élément ?", `« ${entry.name} » sera supprimé définitivement.`))) return;
  const url = `/api/storage/entries?path=${encodeURIComponent(entry.path)}`;
  try {
    await api(url, {method:"DELETE"});
  } catch (error) {
    if (entry.type !== "directory" || !error.message.includes("pas vide")) { toast(error.message, true); return; }
    if (!(await askConfirm("Dossier non vide", `Supprimer « ${entry.name} » et tout son contenu définitivement ?`))) return;
    try { await api(url + "&recursive=true", {method:"DELETE"}); }
    catch (secondError) { toast(secondError.message, true); return; }
  }
  toast("Élément supprimé"); if (alive(scope)) storageView(state.folder, scope);
}

function navigate(route, force = false) {
  const handlers = {dashboard, magnets, links, downloads, storage: scope => storageView(state.folder, scope)};
  if (!Object.hasOwn(handlers, route)) route = "dashboard";
  state.scope?.controller.abort(); state.explorerRequest?.abort();
  clearTimeout(state.pollTimer); state.pollPromise = null;
  closeEntryMenu();
  state.route = route; state.scope = {controller: new AbortController()};
  if (location.hash !== "#/" + route) history.replaceState(null, "", "#/" + route);
  document.querySelectorAll("[data-route]").forEach(btn => btn.classList.toggle("active", btn.dataset.route === route));
  handlers[route](state.scope, force);
}

app.addEventListener("click", event => {
  if (event.target.matches("[data-folder-select]")) event.stopPropagation();
  const button = event.target.closest("button");
  if (button && !button.disabled) {
    if (button.dataset.go) return navigate(button.dataset.go);
    if (button.id === "batch-download") return openFolder(selectionBatch());
    if (button.id === "clear-selection") return clearSelection();
    if (button.dataset.expand) return toggleTorrent(button.dataset.expand);
    if (button.dataset.retryFiles) { const rec = state.torrents.get(button.dataset.retryFiles); rec.error = ""; return loadTorrentFiles(rec, state.scope); }
    if (button.dataset.source) { state.linkSource = button.dataset.source; return applyLinkFilter(); }
    if (button.dataset.downloadAction || button.dataset.queueAction) return performDownloadAction(button);
    if (button.hasAttribute("data-storage-path")) return storageView(button.dataset.storagePath);
    if (button.id === "explorer-destination") return useDestination(state.folder);
    if (button.id === "explorer-favorite") return favoritePath(state.folder, state.favorites.some(f => f.path === state.folder));
    if (button.id === "explorer-rename") return renameSelectedEntry();
    if (button.id === "explorer-delete") return deleteSelectedEntry();
  }
  const row = event.target.closest(".explorer-row");
  if (row) selectStorageRow(row);
});
app.addEventListener("change", event => {
  const box = event.target;
  if (box.id === "select-all") {
    if (state.route === "magnets") for (const rec of state.torrents.values()) { if (ready(rec) && torrentMatch(rec)) { setTorrent(rec, box.checked); syncTorrentChecks(rec); } }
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
  if (state.route === "magnets") { state.torrentFilter = event.target.value; applyTorrentFilter(); }
  else { state.linkFilter = event.target.value; applyLinkFilter(); }
});
app.addEventListener("dblclick", event => {
  const row = event.target.closest(".explorer-row");
  if (row) { const entry = JSON.parse(row.dataset.entry); if (entry.type === "directory") storageView(entry.path); }
});
app.addEventListener("contextmenu", event => {
  const row = event.target.closest(".explorer-row");
  if (row) { event.preventDefault(); selectStorageRow(row); openEntryMenu(event.clientX, event.clientY); }
});
app.addEventListener("keydown", event => {
  const row = event.target.closest(".explorer-row");
  if (!row) return;
  if (event.key === "Enter") { selectStorageRow(row); const entry = state.explorerEntry; if (entry.type === "directory") storageView(entry.path); }
  if (event.key === "Delete") { selectStorageRow(row); deleteSelectedEntry(); }
});
app.addEventListener("submit", async event => {
  if (event.target.id !== "explorer-create") return; event.preventDefault();
  const scope = state.scope, body = new FormData(); body.append("parent", state.folder); body.append("name", $("explorer-name").value);
  try { await api("/api/storage/directories", {method:"POST", body}); if (alive(scope)) storageView(state.folder, scope); toast("Dossier créé"); } catch (error) { toast(error.message, true); }
});

$("refresh-view").onclick = () => navigate(state.route, true);
document.querySelectorAll("[data-route]").forEach(button => button.onclick = () => navigate(button.dataset.route));
$("folder-modal").addEventListener("click", event => {
  const button = event.target.closest("[data-picker-path]"); if (button) browse(button.dataset.pickerPath);
});
$("folder-close").onclick = $("folder-close-backdrop").onclick = $("folder-cancel").onclick = closeFolder;
$("folder-parent").onclick = () => browse(parentPath(state.pickerPath));
$("folder-create-form").onsubmit = async event => {
  event.preventDefault(); if (!state.pickerValid || state.submitting) return;
  const path = state.pickerPath, body = new FormData(); body.append("parent", path); body.append("name", $("folder-name").value);
  try { await api("/api/storage/directories", {method:"POST", body}); $("folder-name").value = ""; if (state.pendingBatch) browse(path); toast("Dossier créé"); } catch (error) { toast(error.message, true); }
};
$("folder-choose").onclick = submitBatch;
document.addEventListener("click", event => { if (!event.target.closest("#entry-menu")) closeEntryMenu(); });
document.addEventListener("keydown", event => {
  if (event.key === "Escape") { closeEntryMenu(); if (state.confirmResolve) closeConfirm(false); else closeFolder(); }
});
$("menu-open").onclick = () => { const entry = state.explorerEntry; closeEntryMenu(); if (entry?.type === "directory") storageView(entry.path); };
$("menu-destination").onclick = () => { const entry = state.explorerEntry; closeEntryMenu(); if (entry?.type === "directory") useDestination(entry.path); };
$("menu-favorite").onclick = () => { const entry = state.explorerEntry; closeEntryMenu(); if (entry?.type === "directory") favoritePath(entry.path); };
$("menu-rename").onclick = () => { closeEntryMenu(); renameSelectedEntry(); };
$("menu-delete").onclick = () => { closeEntryMenu(); deleteSelectedEntry(); };
$("confirm-cancel").onclick = $("confirm-backdrop").onclick = () => closeConfirm(false);
$("confirm-ok").onclick = () => closeConfirm(true);
document.addEventListener("visibilitychange", () => { clearTimeout(state.pollTimer); if (!document.hidden && state.route === "downloads") pollDownloads(state.scope); });
window.addEventListener("hashchange", () => navigate(location.hash.replace("#/", "") || "dashboard"));
health();
navigate(location.hash.replace("#/", "") || "dashboard");
