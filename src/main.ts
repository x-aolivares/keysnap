import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type View = "home" | "history" | "output" | "replacements" | "settings";

type HistoryItem = {
  id: string;
  text: string;
  createdAt: string;
  appName?: string;
  mode: "pasted" | "copied";
};

type Config = {
  hotkey: string;
  pasteLastHotkey: string;
  retentionDays: number;
  autostart: boolean;
  theme: "light" | "dark" | "system";
};

const DEFAULT_CONFIG: Config = {
  hotkey: "CommandOrControl+Shift+Space",
  pasteLastHotkey: "CommandOrControl+Shift+V",
  retentionDays: 7,
  autostart: false,
  theme: "light",
};

const isTauri = () => "__TAURI_INTERNALS__" in window;

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error("not-tauri");
  return invoke<T>(cmd, args);
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function fmtDate(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = d.toDateString() === yesterday.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return `Hoy, ${time}`;
  if (isYesterday) return `Ayer, ${time}`;
  return d.toLocaleDateString([], { day: "2-digit", month: "short" }) + `, ${time}`;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function toast(msg: string) {
  let el = document.querySelector<HTMLDivElement>(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  setTimeout(() => el!.classList.remove("show"), 1800);
}

// ---------- storage fallback (browser preview) ----------
function loadLocalHistory(): HistoryItem[] {
  try { return JSON.parse(localStorage.getItem("keysnap_history") || "[]"); } catch { return []; }
}
function saveLocalHistory(items: HistoryItem[]) {
  localStorage.setItem("keysnap_history", JSON.stringify(items));
}
function loadLocalConfig(): Config {
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(localStorage.getItem("keysnap_config") || "{}") }; } catch { return { ...DEFAULT_CONFIG }; }
}
function saveLocalConfig(cfg: Config) {
  localStorage.setItem("keysnap_config", JSON.stringify(cfg));
}

// ---------- data layer ----------
async function getHistory(): Promise<HistoryItem[]> {
  if (isTauri()) {
    try { return await tauriInvoke<HistoryItem[]>("get_history"); } catch { return []; }
  }
  return loadLocalHistory();
}
async function addHistory(text: string, mode: "pasted" | "copied", appName?: string): Promise<HistoryItem> {
  const item: HistoryItem = { id: uid(), text, createdAt: new Date().toISOString(), mode, appName };
  if (isTauri()) {
    try { return await tauriInvoke<HistoryItem>("add_history_item", { item }); } catch { /* fallthrough */ }
  }
  const items = loadLocalHistory();
  items.unshift(item);
  saveLocalHistory(items.slice(0, 500));
  return item;
}
async function deleteHistoryItem(id: string): Promise<void> {
  if (isTauri()) {
    try { await tauriInvoke("delete_history_item", { id }); return; } catch { /* fallthrough */ }
  }
  saveLocalHistory(loadLocalHistory().filter((x) => x.id !== id));
}
async function clearHistory(): Promise<void> {
  if (isTauri()) {
    try { await tauriInvoke("clear_history"); return; } catch { /* fallthrough */ }
  }
  saveLocalHistory([]);
}
async function getConfig(): Promise<Config> {
  if (isTauri()) {
    try { return { ...DEFAULT_CONFIG, ...(await tauriInvoke<Partial<Config>>("get_config")) }; } catch { return { ...DEFAULT_CONFIG }; }
  }
  return loadLocalConfig();
}
async function saveConfig(cfg: Config): Promise<void> {
  if (isTauri()) {
    try { await tauriInvoke("save_config", { config: cfg }); return; } catch { /* fallthrough */ }
  }
  saveLocalConfig(cfg);
}

// ---------- capture window ----------
async function renderCapture() {
  const app = document.getElementById("app")!;
  document.body.style.background = "transparent";
  app.innerHTML = `
    <div class="capture-shell">
      <div class="capture">
        <div class="capture-top">
          <div class="capture-title"><span class="logo" style="width:18px;height:18px;font-size:9px;border-radius:5px">K</span> Captura rápida <span class="pill">listo para pegar</span></div>
          <div style="font-size:11px;color:var(--muted)">Perfil: <strong style="color:#555">General</strong></div>
        </div>
        <div class="capture-body">
          <textarea id="captureInput" class="capture-input" placeholder="Escribe o pega texto aquí… se pegará en la app activa." autofocus></textarea>
        </div>
        <div class="capture-foot">
          <div class="capture-hint">
            <span><span class="kbd">Enter</span> pegar</span>
            <span><span class="kbd">Shift+Enter</span> salto de línea</span>
            <span><span class="kbd">Esc</span> cancelar</span>
          </div>
          <div class="capture-actions">
            <button class="small-btn" id="btnCopy">Copiar</button>
            <button class="small-btn primary" id="btnPaste">Pegar en app</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const input = document.getElementById("captureInput") as HTMLTextAreaElement;
  input.focus();

  const closeWindow = async () => {
    if (isTauri()) {
      try { await getCurrentWindow().hide(); input.value = ""; return; } catch { /* noop */ }
    }
    input.value = "";
  };

  const submit = async (mode: "pasted" | "copied") => {
    const text = input.value;
    if (!text.trim()) { await closeWindow(); return; }
    if (isTauri()) {
      try {
        await tauriInvoke("submit_capture", { text, mode });
        input.value = "";
        await getCurrentWindow().hide();
        return;
      } catch (e) {
        console.error(e);
        toast("No se pudo pegar. Texto copiado al historial.");
      }
    }
    await addHistory(text, mode, "Navegador (preview)");
    input.value = "";
    toast(mode === "pasted" ? "Captura guardada (preview)" : "Copiado (preview)");
    await closeWindow();
  };

  document.getElementById("btnPaste")!.addEventListener("click", () => submit("pasted"));
  document.getElementById("btnCopy")!.addEventListener("click", () => submit("copied"));

  input.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") { e.preventDefault(); await closeWindow(); }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); await submit("pasted"); }
  });

  // When window is shown again, focus input
  if (isTauri()) {
    try {
      const win = getCurrentWindow();
      await win.onFocusChanged(({ payload: focused }) => { if (focused) { input.focus(); input.select(); } });
    } catch { /* noop */ }
  }
}

// ---------- dashboard ----------
let currentView: View = "home";
let historyCache: HistoryItem[] = [];
let configCache: Config = { ...DEFAULT_CONFIG };
let searchQuery = "";

function navItems(): { id: View; icon: string; label: string }[] {
  return [
    { id: "home", icon: "⌂", label: "Inicio" },
    { id: "history", icon: "◷", label: "Historial" },
    { id: "output", icon: "≡", label: "Salida" },
    { id: "replacements", icon: "⇄", label: "Reemplazos" },
    { id: "settings", icon: "⚙", label: "Ajustes" },
  ];
}

function renderShell(content: string) {
  const app = document.getElementById("app")!;
  document.body.style.background = "var(--bg)";
  app.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <div class="logo">K</div>
          <div><div class="brand-name">KeySnap</div><small>v0.1.0 · local</small></div>
        </div>
        <ul class="nav">
          ${navItems().map((n) => `
            <li class="${currentView === n.id ? "active" : ""}" data-view="${n.id}">
              <span class="ico">${n.icon}</span>${n.label}
            </li>`).join("")}
        </ul>
        <div class="spacer"></div>
        <div class="meta"><span class="dot"></span>Listo · atajo activo<br>Todo local · sin red</div>
      </aside>
      <main class="main">${content}</main>
    </div>
  `;
  app.querySelectorAll<HTMLElement>("[data-view]").forEach((el) => {
    el.addEventListener("click", () => {
      currentView = el.dataset.view as View;
      void renderDashboard();
    });
  });
}

async function renderDashboard() {
  historyCache = await getHistory();
  configCache = await getConfig();

  if (currentView === "home") return renderHome();
  if (currentView === "history") return renderHistory();
  if (currentView === "settings") return renderSettings();
  if (currentView === "output") return renderOutput();
  if (currentView === "replacements") return renderReplacements();
}

function renderHome() {
  const today = new Date().toDateString();
  const todayCount = historyCache.filter((h) => new Date(h.createdAt).toDateString() === today).length;
  const total = historyCache.length;
  renderShell(`
    <div class="topbar">
      <div>
        <h2>Inicio</h2>
        <p>Captura, transforma y pega texto donde esté tu cursor.</p>
      </div>
      <button class="btn primary" id="btnOpenCapture">Abrir captura</button>
    </div>

    <div class="cards">
      <div class="card"><div class="k">Capturas hoy</div><div class="v">${todayCount}</div><div class="s">en este equipo</div></div>
      <div class="card"><div class="k">En historial</div><div class="v">${total}</div><div class="s">Retención: ${configCache.retentionDays} días</div></div>
      <div class="card"><div class="k">Pipeline</div><div class="v">MVP 1</div><div class="s">Passthrough (transformaciones en MVP 2)</div></div>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>Atajos</h3><p>Funcionan aunque la ventana esté minimizada en la bandeja.</p></div></div>
      <div class="panel-b">
        <div class="hotkey-row">
          <div><div class="hk-name">Abrir captura rápida</div><div class="hk-desc">Abre el overlay para escribir o pegar texto y procesarlo.</div></div>
          <div class="kbd">${escapeHtml(configCache.hotkey)}</div>
        </div>
        <div class="hotkey-row">
          <div><div class="hk-name">Pegar última captura</div><div class="hk-desc">Vuelve a pegar el último resultado sin abrir el overlay.</div></div>
          <div class="kbd">${escapeHtml(configCache.pasteLastHotkey)}</div>
        </div>
        <div class="hotkey-row">
          <div><div class="hk-name">Transformar portapapeles</div><div class="hk-desc">Aplica el pipeline al texto copiado y lo pega. (MVP 3)</div></div>
          <div class="kbd" style="opacity:.55">Próximamente</div>
        </div>
      </div>
    </div>

    <div class="note"><strong>Nota de privacidad:</strong> KeySnap no usa red, no usa modelos de IA y no envía datos. El historial y la configuración se guardan localmente en tu equipo. Licencia MIT.</div>
  `);

  document.getElementById("btnOpenCapture")?.addEventListener("click", async () => {
    if (isTauri()) {
      try { await tauriInvoke("show_capture_window"); } catch (e) { console.error(e); toast("No se pudo abrir la captura"); }
    } else {
      currentView = "home";
      toast("En preview web: usa la ventana de captura real en la app.");
      // quick inline demo
      const text = prompt("Captura rápida (preview):");
      if (text && text.trim()) { await addHistory(text, "copied", "Preview"); toast("Guardado en historial (preview)"); await renderDashboard(); }
    }
  });
}

function renderHistory() {
  const filtered = historyCache.filter((h) => {
    if (!searchQuery.trim()) return true;
    return h.text.toLowerCase().includes(searchQuery.toLowerCase());
  });

  renderShell(`
    <div class="topbar">
      <div>
        <h2>Historial</h2>
        <p>Tus capturas recientes, guardadas solo en este equipo.</p>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <input class="search" id="historySearch" placeholder="Buscar en el historial…" value="${escapeHtml(searchQuery)}" />
        <button class="btn danger small" id="btnClearHistory">Limpiar</button>
      </div>
    </div>

    <div class="panel" style="padding:0;overflow:hidden">
      <div class="history-list" id="historyList">
        ${filtered.length === 0 ? `<div class="empty">${searchQuery ? "No hay resultados para esta búsqueda." : "Aún no hay capturas. Usa el atajo global para crear la primera."}</div>` :
          filtered.map((h) => `
            <div class="h-item">
              <div>
                <div class="h-text">${escapeHtml(h.text)}</div>
                <div class="h-meta">
                  <span>${fmtDate(h.createdAt)}</span>
                  <span>·</span>
                  <span>${h.mode === "pasted" ? "Pegado" : "Copiado"}</span>
                  ${h.appName ? `<span>·</span><span>${escapeHtml(h.appName)}</span>` : ""}
                </div>
              </div>
              <div class="h-actions">
                <button class="icon-btn" data-copy="${h.id}" title="Copiar">⧉</button>
                <button class="icon-btn danger" data-del="${h.id}" title="Eliminar">✕</button>
              </div>
            </div>`).join("")}
      </div>
    </div>
  `);

  const search = document.getElementById("historySearch") as HTMLInputElement;
  search?.addEventListener("input", () => { searchQuery = search.value; void renderDashboard(); });
  search?.focus();
  const pos = search?.value.length || 0;
  search?.setSelectionRange(pos, pos);

  document.getElementById("btnClearHistory")?.addEventListener("click", async () => {
    if (!confirm("¿Borrar todo el historial? Esta acción no se puede deshacer.")) return;
    await clearHistory();
    toast("Historial borrado");
    await renderDashboard();
  });

  document.querySelectorAll<HTMLElement>("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.copy!;
      const item = historyCache.find((x) => x.id === id);
      if (!item) return;
      try {
        if (isTauri()) await tauriInvoke("copy_to_clipboard", { text: item.text });
        else await navigator.clipboard.writeText(item.text);
        toast("Copiado al portapapeles");
      } catch { toast("No se pudo copiar"); }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await deleteHistoryItem(btn.dataset.del!);
      await renderDashboard();
    });
  });
}

function renderOutput() {
  renderShell(`
    <div class="topbar">
      <div><h2>Salida</h2><p>Pipeline de transformaciones aplicadas antes de pegar.</p></div>
    </div>
    <div class="panel">
      <div class="panel-b">
        <div class="empty" style="text-align:left; padding:8px 0;">
          <strong style="color:var(--ink)">MVP 2 (próximo)</strong><br><br>
          Aquí vas a poder configurar pasos deterministas (sin IA), por ejemplo:
          <ul style="margin:10px 0 0 18px; color:var(--muted); line-height:1.8">
            <li>Reemplazos de palabras / diccionario personal</li>
            <li>Limpieza de espacios y saltos de línea</li>
            <li>Prefijo / sufijo / plantilla</li>
            <li>Mayúsculas/minúsculas y formato</li>
            <li>Script local (PowerShell/JS) sin red</li>
          </ul>
          <p style="margin-top:12px;color:var(--muted)">En MVP 1 el texto se pega tal cual lo capturas (passthrough).</p>
        </div>
      </div>
    </div>
  `);
}

function renderReplacements() {
  renderShell(`
    <div class="topbar">
      <div><h2>Reemplazos</h2><p>Diccionario personal de reemplazos (determinista, local).</p></div>
    </div>
    <div class="panel">
      <div class="panel-b">
        <div class="empty" style="text-align:left; padding:8px 0;">
          <strong style="color:var(--ink)">MVP 2 (próximo)</strong><br><br>
          <p style="color:var(--muted); line-height:1.7; margin:0">
            Aquí podrás definir pares <code>buscar → reemplazar</code> (por ejemplo correcciones, firmas, expansiones).
            Se aplicarán como paso del pipeline antes de pegar. Sin IA, sin nube.
          </p>
        </div>
      </div>
    </div>
  `);
}

function renderSettings() {
  renderShell(`
    <div class="topbar">
      <div><h2>Ajustes</h2><p>Configuración local de KeySnap.</p></div>
      <button class="btn primary" id="btnSaveSettings">Guardar</button>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>General</h3><p>Comportamiento básico de la aplicación.</p></div></div>
      <div class="panel-b">
        <div class="setting-row">
          <div>
            <div class="set-name">Atajo de captura rápida</div>
            <div class="set-desc">Atajo global para abrir el overlay. Formato Tauri, ej: <code>CommandOrControl+Shift+Space</code>.</div>
          </div>
          <input class="text-input" id="cfgHotkey" value="${escapeHtml(configCache.hotkey)}" />
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Atajo de pegar último</div>
            <div class="set-desc">Pega la última captura guardada en el historial.</div>
          </div>
          <input class="text-input" id="cfgPasteLast" value="${escapeHtml(configCache.pasteLastHotkey)}" />
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Retención del historial</div>
            <div class="set-desc">Las capturas más antiguas se eliminan automáticamente.</div>
          </div>
          <select class="select" id="cfgRetention">
            ${[1,7,30,90,0].map((d) => {
              const label = d === 0 ? "Para siempre" : `${d} día${d === 1 ? "" : "s"}`;
              return `<option value="${d}" ${configCache.retentionDays === d ? "selected" : ""}>${label}</option>`;
            }).join("")}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Iniciar con el sistema</div>
            <div class="set-desc">Abre KeySnap en la bandeja al iniciar sesión.</div>
          </div>
          <select class="select" id="cfgAutostart">
            <option value="false" ${!configCache.autostart ? "selected" : ""}>No</option>
            <option value="true" ${configCache.autostart ? "selected" : ""}>Sí</option>
          </select>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>Acerca de</h3></div></div>
      <div class="panel-b">
        <p style="margin:0; color:var(--muted); line-height:1.7">
          <strong style="color:var(--ink)">KeySnap</strong> v0.1.0 — utilidad de escritorio nativa para captura rápida de texto.<br>
          Sin IA, sin modelos, sin red. Datos locales.<br>
          Licencia MIT.
        </p>
      </div>
    </div>
  `);

  document.getElementById("btnSaveSettings")?.addEventListener("click", async () => {
    const next: Config = {
      ...configCache,
      hotkey: (document.getElementById("cfgHotkey") as HTMLInputElement).value.trim() || DEFAULT_CONFIG.hotkey,
      pasteLastHotkey: (document.getElementById("cfgPasteLast") as HTMLInputElement).value.trim() || DEFAULT_CONFIG.pasteLastHotkey,
      retentionDays: parseInt((document.getElementById("cfgRetention") as HTMLSelectElement).value, 10),
      autostart: (document.getElementById("cfgAutostart") as HTMLSelectElement).value === "true",
    };
    await saveConfig(next);
    configCache = next;
    if (isTauri()) {
      try { await tauriInvoke("apply_config"); toast("Ajustes guardados"); }
      catch (e) { console.error(e); toast("Guardado, pero no se pudo aplicar el atajo"); }
    } else {
      toast("Ajustes guardados (preview)");
    }
  });
}

// ---------- boot ----------
async function boot() {
  let label = "main";
  if (isTauri()) {
    try { label = getCurrentWindow().label; } catch { label = "main"; }
  } else {
    const params = new URLSearchParams(location.search);
    label = params.get("window") || "main";
  }

  if (label === "capture") {
    await renderCapture();
  } else {
    currentView = "home";
    await renderDashboard();
  }
}

boot().catch((e) => {
  console.error(e);
  const app = document.getElementById("app");
  if (app) app.innerHTML = `<div style="padding:24px;font-family:Segoe UI,sans-serif;color:#a33">Error al iniciar: ${String(e)}</div>`;
});
