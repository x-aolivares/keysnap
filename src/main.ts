import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";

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
  language: string;
  micDeviceId: string;
  micDeviceLabel: string;
  engine: "webspeech" | "sapi";
};

const DEFAULT_CONFIG: Config = {
  hotkey: "DoubleAlt",
  pasteLastHotkey: "CommandOrControl+Shift+V",
  retentionDays: 7,
  autostart: false,
  theme: "light",
  language: "es-ES",
  micDeviceId: "",
  micDeviceLabel: "",
  engine: "webspeech",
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
  const cfg = await getConfig();
  app.innerHTML = `
    <div class="capture-shell">
      <div class="capture">
        <div class="capture-top">
          <div class="capture-title"><span class="logo" style="width:18px;height:18px;font-size:9px;border-radius:5px">K</span> KeySnap <span class="pill" id="capStatus">listo</span></div>
          <div style="font-size:11px;color:var(--muted)" id="micLabel">Mic: ${escapeHtml((cfg as any).micDeviceLabel || "Predeterminado del sistema")}</div>
        </div>
        <div class="capture-body">
          <div style="display:flex;gap:10px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
            <button class="btn primary" id="btnRecord">● Grabar</button>
            <button class="btn" id="btnStopRec" disabled>■ Detener</button>
            <span style="font-size:12px;color:var(--muted)" id="recHint">Doble Alt para iniciar/detener. Auto-pega al finalizar.</span>
          </div>
          <textarea id="captureInput" class="capture-input" placeholder="Aquí aparecerá lo que digas… también puedes editar manualmente."></textarea>
          <div id="interimText" style="margin-top:8px;min-height:18px;font-size:12px;color:#6a8f86;font-style:italic"></div>
        </div>
        <div class="capture-foot">
          <div class="capture-hint">
            <span><span class="kbd">Enter</span> pegar</span>
            <span><span class="kbd">Shift+Enter</span> salto de línea</span>
            <span><span class="kbd">Esc</span> cerrar</span>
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
  const statusEl = document.getElementById("capStatus") as HTMLElement;
  const recHint = document.getElementById("recHint") as HTMLElement;
  const interimText = document.getElementById("interimText") as HTMLElement;
  const btnRecord = document.getElementById("btnRecord") as HTMLButtonElement;
  const btnStop = document.getElementById("btnStopRec") as HTMLButtonElement;
  input.focus();

  // --- core de transcripción (tomado del HTML que funciona) ---
  const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  let recognition: any = null;
  let listening = false;
  let manualStop = false;
  let sessionText = "";

  function beep(kind: "start" | "stop" | "ok") {
    try {
      const Ctx = (window.AudioContext || (window as any).webkitAudioContext);
      if (!Ctx) return;
      const ctx = new Ctx();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "sine";
      o.frequency.value = kind === "start" ? 660 : kind === "ok" ? 520 : 360;
      g.gain.value = 0.0001;
      o.connect(g);
      g.connect(ctx.destination);
      const now = ctx.currentTime;
      g.gain.exponentialRampToValueAtTime(0.06, now + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
      o.start(now);
      o.stop(now + 0.13);
      setTimeout(() => { try { ctx.close(); } catch {} }, 400);
    } catch {}
  }

  function setStatus(text: string, on: boolean) {
    statusEl.textContent = text;
    statusEl.style.background = on ? "#fdeceb" : "";
    statusEl.style.color = on ? "#a33" : "";
  }

  function getLang() {
    return (cfg as any).language || "es-ES";
  }

  function ensureSupported() {
    if (!SpeechRecognition) {
      setStatus("No compatible", false);
      btnRecord.disabled = true;
      interimText.textContent = "Este WebView no soporta reconocimiento de voz.";
      return false;
    }
    return true;
  }

  function appendFinal(text: string) {
    let clean = (text || "").trim();
    if (!clean) return;
    clean = clean.replace(/\s+([,.;:!?])/g, "$1");
    const needsSpace = input.value && !/\s$/.test(input.value) && !/^\n/.test(clean);
    input.value += (needsSpace ? " " : "") + clean;
    sessionText += (sessionText && needsSpace ? " " : "") + clean;
    input.scrollTop = input.scrollHeight;
  }

  function buildRecognition() {
    const r = new SpeechRecognition();
    r.lang = getLang();
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;

    r.onstart = function () {
      listening = true;
      btnRecord.disabled = true;
      btnStop.disabled = false;
      setStatus("Escuchando...", true);
      recHint.textContent = "Escuchando… habla ahora. Doble Alt para detener.";
      interimText.textContent = "";
      beep("start");
    };

    r.onresult = function (event: any) {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0].transcript;
        if (result.isFinal) {
          appendFinal(transcript);
        } else {
          interim += transcript;
        }
      }
      interimText.textContent = interim ? ("Escuchando: " + interim) : "";
    };

    r.onerror = function (event: any) {
      console.warn("Speech error:", event.error);
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setStatus("Permiso denegado", false);
        interimText.textContent = "Permite el acceso al micrófono y vuelve a intentar.";
        manualStop = true;
      } else if (event.error === "no-speech") {
        interimText.textContent = "No se detectó voz. Sigue escuchando...";
      } else if (event.error === "audio-capture") {
        setStatus("Sin micrófono", false);
        interimText.textContent = "No se detectó un micrófono. Conéctalo y vuelve a intentar.";
        manualStop = true;
      } else if (event.error === "network") {
        setStatus("Error de red", false);
        interimText.textContent = "Problema de red con el servicio de reconocimiento.";
      } else if (event.error !== "aborted") {
        interimText.textContent = "Error: " + event.error;
      }
    };

    r.onend = function () {
      const wasManual = manualStop;
      listening = false;
      btnRecord.disabled = false;
      btnStop.disabled = true;
      if (!wasManual) {
        // Algunos navegadores cortan la sesión; reiniciamos si el usuario no la detuvo.
        try {
          setStatus("Reconectando...", true);
          recognition = buildRecognition();
          recognition.start();
          return;
        } catch (e) { /* caer a listo */ }
      }
      finalizeSession();
      setStatus("Listo", false);
      recHint.textContent = "Doble Alt para iniciar/detener. Auto-pega al finalizar.";
      interimText.textContent = "";
      beep("stop");
    };

    return r;
  }

  async function finalizeSession() {
    const text = sessionText.trim();
    sessionText = "";
    if (!text) {
      if (isTauri()) { try { await tauriInvoke("set_recording_state", { value: false }); } catch {} }
      return;
    }
    setStatus("Pegando...", false);
    recHint.textContent = "Texto reconocido. Pegando...";
    try {
      if (isTauri()) {
        await tauriInvoke("submit_capture", { text, mode: "pasted" });
        input.value = "";
        try { await tauriInvoke("set_recording_state", { value: false }); } catch {}
        try { await getCurrentWindow().hide(); } catch {}
      } else {
        await addHistory(text, "pasted", "Navegador (preview)");
        input.value = "";
        toast("Guardado (preview)");
      }
    } catch (e) {
      console.error(e);
      try { await addHistory(text, "copied", "Error al pegar"); } catch {}
      if (isTauri()) { try { await tauriInvoke("set_recording_state", { value: false }); } catch {} }
      toast("Texto guardado en historial (no se pudo pegar)");
    }
  }

  function start() {
    if (!ensureSupported() || listening) return;
    manualStop = false;
    sessionText = "";
    input.value = "";
    try {
      recognition = buildRecognition();
      recognition.start();
    } catch (e) {
      console.error(e);
      setStatus("Error al iniciar", false);
      interimText.textContent = "No se pudo iniciar: " + String(e);
    }
  }

  function stop() {
    if (!listening) return;
    manualStop = true;
    try { recognition && recognition.stop(); } catch (e) {}
  }

  const closeWindow = async () => {
    try { if (listening) { manualStop = true; recognition && recognition.stop(); } } catch {}
    if (isTauri()) { try { await tauriInvoke("set_recording_state", { value: false }); } catch {} }
    if (isTauri()) { try { await getCurrentWindow().hide(); } catch {} }
  };

  const submit = async (mode: "pasted" | "copied") => {
    const text = input.value.trim();
    if (!text) { await closeWindow(); return; }
    if (isTauri()) {
      try {
        await tauriInvoke("submit_capture", { text, mode });
        input.value = "";
        try { await tauriInvoke("set_recording_state", { value: false }); } catch {}
        await getCurrentWindow().hide();
        return;
      } catch (e) {
        console.error(e);
        toast("No se pudo pegar. Texto guardado.");
      }
    }
    await addHistory(text, mode, "Navegador (preview)");
    input.value = "";
    toast(mode === "pasted" ? "Guardado (preview)" : "Copiado (preview)");
    await closeWindow();
  };

  btnRecord.addEventListener("click", () => { if (listening) stop(); else start(); });
  btnStop.addEventListener("click", () => stop());
  document.getElementById("btnPaste")!.addEventListener("click", () => submit("pasted"));
  document.getElementById("btnCopy")!.addEventListener("click", () => submit("copied"));

  input.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") { e.preventDefault(); await closeWindow(); }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); await submit("pasted"); }
  });

  // Integración desktop: eventos desde Rust (doble Alt)
  if (isTauri()) {
    try {
      const win = getCurrentWindow();
      await win.onFocusChanged(({ payload: focused }) => { if (focused) { input.focus(); } });
      await listen("start-recording", async () => {
        if (!listening) start();
      });
      await listen("stop-recording", async () => {
        if (listening) stop();
        else { if (input.value.trim()) await submit("pasted"); }
      });
    } catch { /* noop */ }
  }

  const params = new URLSearchParams(location.search);
  if (params.get("autorecord") === "1") {
    setTimeout(() => { start(); }, 300);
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
        <p>Dictado por voz local: selecciona tu micrófono, habla y pega el texto en la app activa.</p>
      </div>
      <button class="btn primary" id="btnOpenCapture">Abrir captura</button>
    </div>

    <div class="cards">
      <div class="card"><div class="k">Capturas hoy</div><div class="v">${todayCount}</div><div class="s">en este equipo</div></div>
      <div class="card"><div class="k">En historial</div><div class="v">${total}</div><div class="s">Retención: ${configCache.retentionDays} días</div></div>
      <div class="card"><div class="k">Motor</div><div class="v">${escapeHtml(((configCache as any).engine||"webspeech") === "sapi" ? "SAPI" : "Web Speech")}</div><div class="s">Configurable en Ajustes</div></div>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>Atajos</h3><p>Funcionan aunque la ventana esté minimizada en la bandeja.</p></div></div>
      <div class="panel-b">
        <div class="hotkey-row">
          <div><div class="hk-name">Abrir captura / dictado</div><div class="hk-desc">Abre el overlay para grabar voz (micrófono) o escribir/pegar texto.</div></div>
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

    <div class="note"><strong>Privacidad:</strong> KeySnap no usa red ni nube. El audio se transcribe con el motor nativo de Windows instalado en tu equipo y no se envía a ningún servicio. Historial y configuración quedan locales. Licencia MIT.</div>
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

async function getAudioInputs(): Promise<MediaDeviceInfo[]> {
  try {
    // request permission so labels are visible
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
  } catch { /* may fail if no permission; still try enumerate */ }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(d => d.kind === "audioinput");
  } catch {
    return [];
  }
}

async function renderSettings() {
  const mics = await getAudioInputs();
  renderShell(`
    <div class="topbar">
      <div><h2>Ajustes</h2><p>Configuración local de KeySnap.</p></div>
      <button class="btn primary" id="btnSaveSettings">Guardar</button>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>Micrófono y voz</h3><p>Selecciona la fuente de entrada y el idioma de reconocimiento (local, sin nube).</p></div></div>
      <div class="panel-b">
        <div class="setting-row">
          <div>
            <div class="set-name">Micrófono de entrada</div>
            <div class="set-desc">Elige el dispositivo que capturará tu voz. Igual que en Hex: seleccionas la fuente correcta para que te entienda bien.</div>
          </div>
          <select class="select" id="cfgMic" style="min-width:320px;max-width:420px">
            <option value="">Predeterminado del sistema</option>
            ${mics.map(m => `<option value="${escapeHtml(m.deviceId)}" ${configCache.micDeviceId === m.deviceId ? "selected" : ""}>${escapeHtml(m.label || "Micrófono (" + m.deviceId.slice(0,8) + "...)")}</option>`).join("")}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Idioma de reconocimiento</div>
            <div class="set-desc">Idioma usado por el motor nativo de Windows (SAPI). Debe estar instalado en el equipo. Si no está, se usará el reconocedor disponible.</div>
          </div>
          <select class="select" id="cfgLang">
            ${[["es-ES","Español (España)"],["es-MX","Español (México)"],["es-CO","Español (Colombia)"],["en-US","English (US)"],["en-GB","English (UK)"]].map(([v,l]) =>
              `<option value="${v}" ${configCache.language === v ? "selected" : ""}>${l}</option>`).join("")}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Motor de reconocimiento</div>
            <div class="set-desc"><strong>Web Speech</strong>: usa el motor de voz del WebView (suele reconocer muy bien español, pero puede usar servicio online según el sistema). <strong>SAPI (local)</strong>: 100% offline, usa reconocedores instalados en Windows (solo idiomas instalados).</div>
          </div>
          <select class="select" id="cfgEngine">
            <option value="webspeech" ${(configCache as any).engine !== "sapi" ? "selected" : ""}>Web Speech (recomendado)</option>
            <option value="sapi" ${(configCache as any).engine === "sapi" ? "selected" : ""}>Windows SAPI (100% local/offline)</option>
          </select>
        </div>
        <div class="note" style="margin-top:8px"><strong>Nota:</strong> si tu prioridad es máxima privacidad/offline, usa SAPI y verifica que el idioma esté instalado en Windows. Si tu prioridad es que entienda bien español ya, usa Web Speech.</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-h"><div><h3>Atajos y comportamiento</h3><p>Control global, incluso fuera de la app.</p></div></div>
      <div class="panel-b">
        <div class="setting-row">
          <div>
            <div class="set-name">Atajo de captura / dictado</div>
            <div class="set-desc">Presiona "Capturar" y luego pulsa la combinación que quieras (ej. doble Alt). La app la detecta sola.</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <input class="text-input" id="cfgHotkey" value="${escapeHtml(configCache.hotkey)}" readonly placeholder="Presiona Capturar..." />
            <button class="btn small" id="btnCaptureHotkey" type="button">Capturar</button>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="set-name">Atajo de pegar último</div>
            <div class="set-desc">Presiona "Capturar" y pulsa la combinación.</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <input class="text-input" id="cfgPasteLast" value="${escapeHtml(configCache.pasteLastHotkey)}" readonly placeholder="Presiona Capturar..." />
            <button class="btn small" id="btnCaptureHotkey2" type="button">Capturar</button>
          </div>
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
          <strong style="color:var(--ink)">KeySnap</strong> v0.1.0 — dictado/captura de texto nativa para escritorio.<br>
          Sin nube, sin modelos descargados, sin telemetría. Usa el motor de voz nativo de Windows.<br>
          Licencia MIT.
        </p>
      </div>
    </div>
  `);

  function captureHotkey(inputId: string, btnId: string) {
    const input = document.getElementById(inputId) as HTMLInputElement;
    const btn = document.getElementById(btnId) as HTMLButtonElement;
    if (!input || !btn) return;
    btn.addEventListener("click", async () => {
      if (isTauri()) { try { await tauriInvoke("suspend_shortcuts"); } catch {} }
      input.value = "Presiona teclas...";
      btn.textContent = "Escuchando...";
      let lastTapKey = "";
      let lastTapTime = 0;
      let sawNonModifier = false;
      let pendingModifier: string | null = null;

      const onKeyDown = (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const ignore = ["Control", "Shift", "Alt", "Meta"];
        const isModifier = ignore.includes(e.key);

        if (isModifier) {
          pendingModifier = e.key === "Alt" ? "Alt" : e.key === "Control" ? "Ctrl" : e.key === "Shift" ? "Shift" : "Meta";
          // show current modifiers being held
          const parts: string[] = [];
          if (e.ctrlKey || e.metaKey || pendingModifier === "Ctrl") parts.push("Ctrl");
          if (e.shiftKey || pendingModifier === "Shift") parts.push("Shift");
          if (e.altKey || pendingModifier === "Alt") parts.push("Alt");
          // dedupe
          const uniq = [...new Set(parts)];
          input.value = uniq.join("+") + "+...";
          return;
        }

        // non-modifier: capture full combo
        sawNonModifier = true;
        const parts: string[] = [];
        if (e.ctrlKey || e.metaKey) parts.push("CommandOrControl");
        if (e.shiftKey) parts.push("Shift");
        if (e.altKey) parts.push("Alt");
        const map: Record<string,string> = { " ":"Space", "Escape":"Escape", "ArrowUp":"Up", "ArrowDown":"Down", "ArrowLeft":"Left", "ArrowRight":"Right" };
        const k = map[e.key] || (e.key.length === 1 ? e.key.toUpperCase() : e.key);
        parts.push(k);
        input.value = parts.join("+");
        cleanup();
      };

      const onKeyUp = (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const ignore = ["Control", "Shift", "Alt", "Meta"];
        if (!ignore.includes(e.key)) return;
        if (sawNonModifier) return; // combo already handled
        // modifier was tapped alone (no non-modifier pressed)
        const modName = e.key === "Alt" ? "Alt" : e.key === "Control" ? "Ctrl" : e.key === "Shift" ? "Shift" : "Meta";
        const now = Date.now();
        if (lastTapKey === modName && (now - lastTapTime) < 500) {
          const label = modName === "Alt" ? "DoubleAlt" : modName === "Ctrl" ? "DoubleCtrl" : modName === "Shift" ? "DoubleShift" : "DoubleMeta";
          input.value = label;
          cleanup();
          return;
        }
        lastTapKey = modName;
        lastTapTime = now;
        input.value = `${modName} (pulsa otra vez para doble ${modName.toLowerCase()}, o combina con otra tecla)...`;
      };

      const cleanup = async () => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
        btn.textContent = "Capturar";
        if (isTauri()) { try { await tauriInvoke("resume_shortcuts"); } catch {} }
      };
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
      setTimeout(() => {
        if (btn.textContent === "Escuchando...") {
          cleanup();
          if (input.value.startsWith("Presiona") || input.value.includes("pulsa otra vez") || input.value.endsWith("+...")) {
            input.value = configCache.hotkey;
          }
        }
      }, 6000);
    });
  }
  captureHotkey("cfgHotkey", "btnCaptureHotkey");
  captureHotkey("cfgPasteLast", "btnCaptureHotkey2");

  document.getElementById("btnSaveSettings")?.addEventListener("click", async () => {
    const micSel = document.getElementById("cfgMic") as HTMLSelectElement;
    const next: Config = {
      ...configCache,
      hotkey: (document.getElementById("cfgHotkey") as HTMLInputElement).value.trim() || DEFAULT_CONFIG.hotkey,
      pasteLastHotkey: (document.getElementById("cfgPasteLast") as HTMLInputElement).value.trim() || DEFAULT_CONFIG.pasteLastHotkey,
      retentionDays: parseInt((document.getElementById("cfgRetention") as HTMLSelectElement).value, 10),
      autostart: (document.getElementById("cfgAutostart") as HTMLSelectElement).value === "true",
      language: (document.getElementById("cfgLang") as HTMLSelectElement).value,
      micDeviceId: micSel.value,
      micDeviceLabel: micSel.options[micSel.selectedIndex]?.text || "",
      engine: ((document.getElementById("cfgEngine") as HTMLSelectElement).value as any) || "webspeech",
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
