const app = document.getElementById("app");

const state = {
  route: "dashboard",
  magnetId: null,
  destination: localStorage.getItem("bebrid-destination") || "",
  folder: "",
  timers: [],
  explorerEntry: null,
  favorites: [],
  confirmResolve: null
};

const esc = value =>
  String(value ?? "").replace(
    /[&<>"']/g,
    char =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;",
        "'": "&#39;"
      })[char]
  );

const fmt = bytes => {
  let number = Number(bytes || 0);
  const units = ["o", "Ko", "Mo", "Go", "To"];

  for (const unit of units) {
    if (number < 1024 || unit === units.at(-1)) {
      return unit === "o"
        ? `${Math.round(number)} o`
        : `${number.toFixed(1)} ${unit}`;
    }
    number /= 1024;
  }
};

const dateTime = timestamp => {
  if (!timestamp) return "—";
  return new Date(Number(timestamp) * 1000).toLocaleString("fr-FR");
};

async function api(url, options = {}) {
  const response = await fetch(url, {
    cache: "no-store",
    ...options
  });

  let data;

  try {
    data = await response.json();
  } catch {
    throw new Error(`Réponse invalide (${response.status})`);
  }

  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `Erreur HTTP ${response.status}`);
  }

  return data;
}

function toast(message, bad = false) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.className = `toast ${bad ? "bad" : ""}`;

  window.setTimeout(
    () => element.classList.add("hidden"),
    2800
  );
}

function stopTimers() {
  state.timers.forEach(clearInterval);
  state.timers = [];
}

function setHeader(title, subtitle) {
  document.getElementById("view-title").textContent = title;
  document.getElementById("view-subtitle").textContent = subtitle;
}

function loading() {
  app.innerHTML = '<div class="loading">Chargement…</div>';
}

function errorView(error) {
  app.innerHTML =
    `<div class="empty error">${esc(error.message || error)}</div>`;
}

async function health() {
  try {
    const data = await api("/api/health");
    document.getElementById("health").innerHTML = `
      <span class="dot ok"></span>
      AllDebrid ${esc(data.alldebrid)}
      <br>
      <span class="dot ok"></span>
      aria2 ${esc(data.aria2)}
      <br>
      <small>v${esc(data.version)}</small>
    `;
  } catch (error) {
    document.getElementById("health").textContent = error.message;
  }
}

async function dashboard() {
  setHeader(
    "Tableau de bord",
    "Vue d’ensemble du compte et des téléchargements."
  );
  loading();

  try {
    const data = await api("/api/dashboard");

    app.innerHTML = `
      <section class="stats">
        <article>
          <span>Magnets</span>
          <strong>${data.magnets}</strong>
          <small>${esc(data.magnet_size)}</small>
        </article>
        <article>
          <span>Prêts</span>
          <strong>${data.ready}</strong>
          <small>disponibles</small>
        </article>
        <article>
          <span>Téléchargements</span>
          <strong>${data.active_downloads}</strong>
          <small>actifs ou en attente</small>
        </article>
        <article class="accent">
          <span>Vitesse</span>
          <strong>${esc(data.download_speed)}</strong>
          <small>total aria2</small>
        </article>
      </section>

      <section class="panel">
        <h2>Accès rapide</h2>
        <div class="quick">
          <button onclick="navigate('magnets')">
            Parcourir les magnets
          </button>
          <button
            onclick="navigate('downloads')"
            class="secondary"
          >
            Voir les téléchargements
          </button>
          <button
            onclick="navigate('storage')"
            class="secondary"
          >
            Explorer le SSD
          </button>
        </div>
      </section>
    `;
  } catch (error) {
    errorView(error);
  }
}

async function magnets() {
  setHeader("Magnets", "Contenu actuellement présent dans AllDebrid.");
  loading();

  try {
    const data = await api("/api/magnets");

    const rows = data.magnets.map(magnet => {
      const ready = Number(magnet.statusCode || 0) === 4;

      return `
        <article class="list-row">
          <div class="icon">⬡</div>
          <div class="grow">
            <strong>${esc(magnet.filename || "Sans nom")}</strong>
            <div class="meta">
              ${esc(magnet.status || "")} · ${fmt(magnet.size)}
            </div>
          </div>
          <span class="badge ${ready ? "ready" : "active"}">
            ${ready ? "Prêt" : "En cours"}
          </span>
          <button
            ${ready ? "" : "disabled"}
            onclick="magnetFiles('${esc(magnet.id)}')"
          >
            Fichiers
          </button>
        </article>
      `;
    }).join("");

    app.innerHTML = `
      <div class="toolbar">
        <input id="magnet-filter" placeholder="Filtrer par nom…">
      </div>
      <section id="magnet-list" class="list">
        ${rows || '<div class="empty">Aucun magnet.</div>'}
      </section>
    `;

    document.getElementById("magnet-filter").oninput = event => {
      const query = event.target.value.toLowerCase();

      document
        .querySelectorAll("#magnet-list .list-row")
        .forEach(row => {
          row.classList.toggle(
            "hidden",
            !row.textContent.toLowerCase().includes(query)
          );
        });
    };
  } catch (error) {
    errorView(error);
  }
}

async function magnetFiles(id) {
  state.magnetId = id;

  setHeader(
    "Fichiers du magnet",
    "Choisis un fichier et sa destination."
  );
  loading();

  try {
    const data = await api(
      `/api/magnets/${encodeURIComponent(id)}/files`
    );

    app.innerHTML = `
      <div class="toolbar sticky">
        <button
          class="secondary"
          onclick="navigate('magnets')"
        >
          ← Retour
        </button>

        <button onclick="openFolder()">
          Destination :
          <span id="dest-label">/${esc(state.destination)}</span>
        </button>

        <input
          id="file-filter"
          placeholder="Nom ou extension…"
        >
      </div>

      <section id="file-list" class="list">
        ${
          data.files.map(file => `
            <article class="list-row">
              <div class="icon file">▤</div>
              <div class="grow">
                <strong>${esc(file.name)}</strong>
                <div class="meta">
                  ${esc(file.display_path)} · ${fmt(file.size)}
                </div>
              </div>
              <span class="ext">${esc(file.extension || "—")}</span>
              <button
                data-download
                data-link="${esc(file.source_link)}"
                data-name="${esc(file.name)}"
              >
                Télécharger
              </button>
            </article>
          `).join("") ||
          '<div class="empty">Aucun fichier.</div>'
        }
      </section>
    `;

    document.getElementById("file-filter").oninput = event => {
      const query = event.target.value.toLowerCase();

      document
        .querySelectorAll("#file-list .list-row")
        .forEach(row => {
          row.classList.toggle(
            "hidden",
            !row.textContent.toLowerCase().includes(query)
          );
        });
    };

    document.querySelectorAll("[data-download]").forEach(button => {
      button.onclick = () =>
        queue(button.dataset.link, button.dataset.name);
    });
  } catch (error) {
    errorView(error);
  }
}

async function queue(sourceLink, filename) {
  try {
    await api("/api/downloads", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        source_link: sourceLink,
        filename,
        destination: state.destination
      })
    });

    toast(`${filename} envoyé à aria2`);
  } catch (error) {
    toast(error.message, true);
  }
}

function downloadActions(download) {
  if (download.status === "active") {
    return `
      <button
        class="secondary"
        onclick="downloadAction('${download.gid}', 'pause')"
      >
        Pause
      </button>
      <button
        class="danger"
        onclick="downloadAction('${download.gid}', 'remove')"
      >
        Arrêter
      </button>
    `;
  }

  if (download.status === "paused") {
    return `
      <button
        onclick="downloadAction('${download.gid}', 'resume')"
      >
        Reprendre
      </button>
      <button
        class="danger"
        onclick="downloadAction('${download.gid}', 'remove')"
      >
        Arrêter
      </button>
    `;
  }

  return `
    <button
      class="secondary"
      onclick="downloadAction('${download.gid}', 'purge')"
    >
      Retirer
    </button>
  `;
}

async function downloads(silent = false) {
  setHeader(
    "Téléchargements",
    "Progression aria2 mise à jour automatiquement."
  );

  if (!silent) loading();

  try {
    const data = await api("/api/downloads");

    app.innerHTML = `
      <section class="list">
        ${
          data.downloads.map(download => {
            const file =
              download.files?.[0]?.path?.split("/").pop() ||
              download.gid;

            const total = Number(download.totalLength || 0);
            const done = Number(download.completedLength || 0);
            const percent = total
              ? Math.round(done / total * 100)
              : 0;

            return `
              <article class="download-card">
                <div class="grow">
                  <strong>${esc(file)}</strong>
                  <div class="meta">
                    ${fmt(done)} / ${fmt(total)}
                    · ${fmt(download.downloadSpeed)}/s
                    · ${esc(download.status)}
                  </div>
                  <div class="progress">
                    <span style="width:${percent}%"></span>
                  </div>
                  ${
                    download.errorMessage
                      ? `<div class="error-text">
                           ${esc(download.errorMessage)}
                         </div>`
                      : ""
                  }
                </div>
                <div class="actions">
                  ${downloadActions(download)}
                </div>
              </article>
            `;
          }).join("") ||
          '<div class="empty">Aucun téléchargement.</div>'
        }
      </section>
    `;
  } catch (error) {
    if (!silent) errorView(error);
  }
}

async function downloadAction(gid, action) {
  try {
    await api(
      `/api/downloads/${encodeURIComponent(gid)}/${action}`,
      {method: "POST"}
    );
    await downloads(true);
  } catch (error) {
    toast(error.message, true);
  }
}

function breadcrumbHtml(path) {
  const parts = path.split("/").filter(Boolean);
  const crumbs = [
    `<button class="crumb" onclick="storageView('')">SSD</button>`
  ];

  let accumulated = "";

  for (const part of parts) {
    accumulated = accumulated
      ? `${accumulated}/${part}`
      : part;

    crumbs.push(
      `<span>›</span>
       <button
         class="crumb"
         onclick="storageView('${esc(accumulated)}')"
       >
         ${esc(part)}
       </button>`
    );
  }

  return crumbs.join("");
}

function entryIcon(entry) {
  if (entry.type === "directory") return "📁";

  const extension = String(entry.extension || "").toLowerCase();

  if (["iso", "img", "bin", "cue"].includes(extension)) return "💿";
  if (["mkv", "mp4", "avi", "mov"].includes(extension)) return "🎬";
  if (["zip", "rar", "7z", "gz"].includes(extension)) return "🗜";
  if (["mp3", "flac", "wav", "m4a"].includes(extension)) return "🎵";
  if (["pdf", "epub", "txt"].includes(extension)) return "📄";

  return "▤";
}

async function loadFavorites() {
  try {
    const data = await api("/api/storage/favorites");
    state.favorites = data.favorites || [];
  } catch {
    state.favorites = [];
  }
}

function favoritesHtml() {
  if (!state.favorites.length) return "";

  return `
    <section class="favorite-bar">
      <span>Favoris</span>
      ${state.favorites.map(favorite => `
        <button
          class="favorite-chip"
          onclick="storageView('${esc(favorite.path)}')"
          title="/${esc(favorite.path)}"
        >
          ★ ${esc(favorite.label)}
        </button>
      `).join("")}
    </section>
  `;
}

async function storageView(path = "") {
  setHeader(
    "Explorateur",
    "Double-clique un dossier ou utilise le menu contextuel."
  );
  loading();

  try {
    await loadFavorites();

    const data = await api(
      `/api/storage?path=${encodeURIComponent(path)}`
    );

    state.folder = data.path;

    const parent = state.folder
      .split("/")
      .filter(Boolean);
    parent.pop();

    app.innerHTML = `
      ${favoritesHtml()}

      <div class="toolbar explorer-toolbar">
        <button
          class="secondary"
          onclick="storageView('${esc(parent.join("/"))}')"
          ${state.folder ? "" : "disabled"}
        >
          ↑ Parent
        </button>

        <div class="breadcrumbs">
          ${breadcrumbHtml(state.folder)}
        </div>

        <button onclick="selectExplorerFolder()">
          Utiliser comme destination
        </button>

        <button
          class="secondary"
          onclick="toggleCurrentFavorite()"
          ${state.folder ? "" : "disabled"}
        >
          ${
            state.favorites.some(item => item.path === state.folder)
              ? "★ Retirer des favoris"
              : "☆ Ajouter aux favoris"
          }
        </button>
      </div>

      <section class="explorer-table">
        <div class="explorer-head">
          <span>Nom</span>
          <span>Taille</span>
          <span>Modifié</span>
        </div>

        <div id="explorer-entries">
          ${
            data.entries.map(entry => `
              <article
                class="explorer-row"
                data-entry='${esc(JSON.stringify(entry))}'
                ondblclick="${
                  entry.type === "directory"
                    ? `storageView('${esc(entry.path)}')`
                    : ""
                }"
              >
                <div class="entry-name">
                  <span class="entry-icon">
                    ${entryIcon(entry)}
                  </span>
                  <strong>${esc(entry.name)}</strong>
                </div>
                <span>
                  ${entry.type === "directory" ? "—" : fmt(entry.size)}
                </span>
                <span>${dateTime(entry.modified)}</span>
              </article>
            `).join("") ||
            '<div class="empty">Ce dossier est vide.</div>'
          }
        </div>
      </section>

      <form id="explorer-create" class="create-folder panel">
        <input
          id="explorer-name"
          placeholder="Nouveau dossier"
          required
        >
        <button>Créer ici</button>
      </form>
    `;

    document.querySelectorAll(".explorer-row").forEach(row => {
      row.addEventListener("click", () => {
        document
          .querySelectorAll(".explorer-row.selected")
          .forEach(item => item.classList.remove("selected"));

        row.classList.add("selected");
        state.explorerEntry = JSON.parse(row.dataset.entry);
      });

      row.addEventListener("contextmenu", event => {
        event.preventDefault();

        document
          .querySelectorAll(".explorer-row.selected")
          .forEach(item => item.classList.remove("selected"));

        row.classList.add("selected");
        state.explorerEntry = JSON.parse(row.dataset.entry);

        openEntryMenu(event.clientX, event.clientY);
      });
    });

    document.getElementById("explorer-create").onsubmit =
      async event => {
        event.preventDefault();

        const body = new FormData();
        body.append("parent", state.folder);
        body.append(
          "name",
          document.getElementById("explorer-name").value
        );

        try {
          await api("/api/storage/directories", {
            method: "POST",
            body
          });

          await storageView(state.folder);
          toast("Dossier créé");
        } catch (error) {
          toast(error.message, true);
        }
      };
  } catch (error) {
    errorView(error);
  }
}

function selectExplorerFolder() {
  state.destination = state.folder;
  localStorage.setItem(
    "bebrid-destination",
    state.destination
  );

  toast(
    `Destination : /${state.destination}`
  );
}

async function toggleCurrentFavorite() {
  const existing = state.favorites.find(
    item => item.path === state.folder
  );

  try {
    if (existing) {
      await api(
        `/api/storage/favorites?path=${encodeURIComponent(state.folder)}`,
        {method: "DELETE"}
      );
      toast("Favori retiré");
    } else {
      const body = new FormData();
      body.append("path", state.folder);

      await api("/api/storage/favorites", {
        method: "POST",
        body
      });
      toast("Favori ajouté");
    }

    await storageView(state.folder);
  } catch (error) {
    toast(error.message, true);
  }
}

function openEntryMenu(x, y) {
  const menu = document.getElementById("entry-menu");
  const entry = state.explorerEntry;

  if (!entry) return;

  document.getElementById("menu-open").classList.toggle(
    "hidden",
    entry.type !== "directory"
  );

  document.getElementById("menu-destination").classList.toggle(
    "hidden",
    entry.type !== "directory"
  );

  document.getElementById("menu-favorite").classList.toggle(
    "hidden",
    entry.type !== "directory"
  );

  menu.style.left = `${Math.min(x, window.innerWidth - 230)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 260)}px`;
  menu.classList.remove("hidden");
}

function closeEntryMenu() {
  document.getElementById("entry-menu").classList.add("hidden");
}

function askConfirm(title, message) {
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-message").textContent = message;
  document.getElementById("confirm-modal").classList.remove("hidden");

  return new Promise(resolve => {
    state.confirmResolve = resolve;
  });
}

function closeConfirm(result) {
  document.getElementById("confirm-modal").classList.add("hidden");

  if (state.confirmResolve) {
    state.confirmResolve(result);
    state.confirmResolve = null;
  }
}

async function renameSelectedEntry() {
  const entry = state.explorerEntry;
  if (!entry) return;

  const newName = window.prompt(
    "Nouveau nom :",
    entry.name
  );

  if (!newName || newName === entry.name) return;

  try {
    await api("/api/storage/entries", {
      method: "PATCH",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        path: entry.path,
        new_name: newName
      })
    });

    toast("Élément renommé");
    await storageView(state.folder);
  } catch (error) {
    toast(error.message, true);
  }
}

async function deleteSelectedEntry() {
  const entry = state.explorerEntry;
  if (!entry) return;

  const confirmed = await askConfirm(
    "Supprimer cet élément ?",
    `${entry.name} sera supprimé du SSD.`
  );

  if (!confirmed) return;

  try {
    await api(
      `/api/storage/entries?path=${encodeURIComponent(entry.path)}`,
      {method: "DELETE"}
    );

    toast("Élément supprimé");
    await storageView(state.folder);
  } catch (error) {
    if (
      entry.type === "directory" &&
      error.message.includes("pas vide")
    ) {
      const recursive = await askConfirm(
        "Dossier non vide",
        `Supprimer ${entry.name} et tout son contenu ?`
      );

      if (!recursive) return;

      try {
        await api(
          `/api/storage/entries?path=${encodeURIComponent(entry.path)}&recursive=true`,
          {method: "DELETE"}
        );

        toast("Dossier supprimé");
        await storageView(state.folder);
      } catch (secondError) {
        toast(secondError.message, true);
      }

      return;
    }

    toast(error.message, true);
  }
}

async function favoriteSelectedEntry() {
  const entry = state.explorerEntry;

  if (!entry || entry.type !== "directory") return;

  try {
    const body = new FormData();
    body.append("path", entry.path);

    await api("/api/storage/favorites", {
      method: "POST",
      body
    });

    toast("Favori ajouté");
    await storageView(state.folder);
  } catch (error) {
    toast(error.message, true);
  }
}

function useSelectedAsDestination() {
  const entry = state.explorerEntry;

  if (!entry || entry.type !== "directory") return;

  state.destination = entry.path;
  localStorage.setItem(
    "bebrid-destination",
    state.destination
  );

  toast(`Destination : /${state.destination}`);
}

function openFolder() {
  document
    .getElementById("folder-modal")
    .classList.remove("hidden");

  browse(state.destination);
}

async function browse(path = "") {
  try {
    const data = await api(
      `/api/storage?path=${encodeURIComponent(path)}`
    );

    state.folder = data.path;
    document.getElementById("folder-path").textContent =
      "/" + state.folder;

    document.getElementById("folder-parent").disabled =
      !state.folder;

    document.getElementById("folder-list").innerHTML =
      data.entries
        .filter(entry => entry.type === "directory")
        .map(folder => `
          <button
            class="folder-card"
            onclick="browse('${esc(folder.path)}')"
          >
            <span>📁</span>
            <strong>${esc(folder.name)}</strong>
            <small>/${esc(folder.path)}</small>
          </button>
        `).join("") ||
      '<div class="empty">Aucun sous-dossier.</div>';
  } catch (error) {
    toast(error.message, true);
  }
}

function closeFolder() {
  document
    .getElementById("folder-modal")
    .classList.add("hidden");
}

function navigate(route) {
  stopTimers();
  closeEntryMenu();

  state.route = route;
  history.replaceState(null, "", `#/${route}`);

  document.querySelectorAll("[data-route]").forEach(button => {
    button.classList.toggle(
      "active",
      button.dataset.route === route
    );
  });

  const handlers = {
    dashboard,
    magnets,
    downloads,
    storage: () => storageView("")
  };

  (handlers[route] || dashboard)();

  if (route === "downloads") {
    state.timers.push(
      setInterval(() => downloads(true), 3000)
    );
  }
}

document.getElementById("refresh-view").onclick =
  () => navigate(state.route);

document.querySelectorAll("[data-route]").forEach(button => {
  button.onclick = () => navigate(button.dataset.route);
});

document.getElementById("folder-close").onclick = closeFolder;
document.getElementById("folder-close-backdrop").onclick = closeFolder;

document.getElementById("folder-parent").onclick = () => {
  const parts = state.folder.split("/").filter(Boolean);
  parts.pop();
  browse(parts.join("/"));
};

document.getElementById("folder-create-form").onsubmit =
  async event => {
    event.preventDefault();

    const body = new FormData();
    body.append("parent", state.folder);
    body.append(
      "name",
      document.getElementById("folder-name").value
    );

    try {
      await api("/api/storage/directories", {
        method: "POST",
        body
      });

      document.getElementById("folder-name").value = "";
      browse(state.folder);
    } catch (error) {
      toast(error.message, true);
    }
  };

document.getElementById("folder-choose").onclick = () => {
  state.destination = state.folder;
  localStorage.setItem(
    "bebrid-destination",
    state.destination
  );

  const label = document.getElementById("dest-label");

  if (label) {
    label.textContent = "/" + state.destination;
  }

  closeFolder();
  toast(`Destination : /${state.destination}`);
};

document.addEventListener("click", event => {
  if (!event.target.closest("#entry-menu")) {
    closeEntryMenu();
  }
});

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closeEntryMenu();
    closeConfirm(false);
  }
});

document.getElementById("menu-open").onclick = () => {
  const entry = state.explorerEntry;
  closeEntryMenu();

  if (entry?.type === "directory") {
    storageView(entry.path);
  }
};

document.getElementById("menu-destination").onclick = () => {
  closeEntryMenu();
  useSelectedAsDestination();
};

document.getElementById("menu-favorite").onclick = () => {
  closeEntryMenu();
  favoriteSelectedEntry();
};

document.getElementById("menu-rename").onclick = () => {
  closeEntryMenu();
  renameSelectedEntry();
};

document.getElementById("menu-delete").onclick = () => {
  closeEntryMenu();
  deleteSelectedEntry();
};

document.getElementById("confirm-cancel").onclick =
  () => closeConfirm(false);

document.getElementById("confirm-ok").onclick =
  () => closeConfirm(true);

document.getElementById("confirm-backdrop").onclick =
  () => closeConfirm(false);

health();
navigate(
  location.hash.replace("#/", "") || "dashboard"
);
