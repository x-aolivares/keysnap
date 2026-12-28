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
          <div style="font-size:11px;color:var(--muted)" id="micLabel">Mic: ${escapeHtml(cfg.micDeviceLabel || "Predeterminado del sistema")}</div>
        </div>
        <div class="capture-body">
          <div style="display:flex;gap:10px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
            <button class="btn primary" id="btnRecord">● Grabar</button>
            <button class="btn" id="btnStopRec" disabled>■ Detener y transcribir</button>
            <span style="font-size:12px;color:var(--muted)" id="recHint">Graba tu voz, transcribe localmente y pega donde quieras.</span>
          </div>
          <textarea id="captureInput" class="capture-input" placeholder="Habla y transcribe aquí… o escribe/pega texto manualmente."></textarea>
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
  const btnRecord = document.getElementById("btnRecord") as HTMLButtonElement;
  const btnStop = document.getElementById("btnStopRec") as HTMLButtonElement;
  input.focus();

  let mediaStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let chunks: Float32Array[] = [];
  let recording = false;
  let sampleRate = 16000;
  let recognition: any = null;
  let webSpeechFinal = "";

  function beep(freq=880, dur=0.08) {
    try {
      const Ctx = (window.AudioContext || (window as any).webkitAudioContext);
      const ctx = new Ctx();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "sine"; o.frequency.value = freq;
      g.gain.value = 0.04;
      o.connect(g); g.connect(ctx.destination);
      const now = ctx.currentTime;
      o.start(now); o.stop(now + dur);
      setTimeout(() => { try { ctx.close(); } catch {} }, 500);
    } catch {}
  }

  function setStatus(text: string, busy=false) {
    statusEl.textContent = text;
    statusEl.style.background = busy ? "#fdeceb" : "";
    statusEl.style.color = busy ? "#a33" : "";
  }

  const closeWindow = async () => {
    try { if (recording) await stopRecording(false); } catch {}
    if (isTauri()) {
      try { await getCurrentWindow().hide(); return; } catch { /* noop */ }
    }
  };

  function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
    const targetRate = 16000;
    let resampled: Float32Array;
    if (rate === targetRate) {
      resampled = samples;
    } else {
      const ratio = rate / targetRate;
      const newLen = Math.round(samples.length / ratio);
      resampled = new Float32Array(newLen);
      for (let i = 0; i < newLen; i++) {
        const idx = i * ratio;
        const lo = Math.floor(idx);
        const hi = Math.min(lo + 1, samples.length - 1);
        const t = idx - lo;
        resampled[i] = samples[lo] * (1 - t) + samples[hi] * t;
      }
    }
    const buffer = new ArrayBuffer(44 + resampled.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off: number, str: string) => { for (let i=0;i<str.length;i++) view.setUint8(off+i, str.charCodeAt(i)); };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + resampled.length * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, resampled.length * 2, true);
    let offset = 44;
    for (let i = 0; i < resampled.length; i++, offset += 2) {
      let sv = Math.max(-1, Math.min(1, resampled[i]));
      view.setInt16(offset, sv < 0 ? sv * 0x8000 : sv * 0x7FFF, true);
    }
    return buffer;
  }

  function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function startRecording() {
    if (recording) return;
    const engine = (cfg as any).engine || "webspeech";

    if (engine === "webspeech") {
      const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SR) {
        setStatus("no soportado");
        recHint.textContent = "Web Speech no está disponible en este WebView. Cambia el motor a SAPI en Ajustes.";
        return;
      }
      webSpeechFinal = "";
      recognition = new SR();
      recognition.lang = cfg.language || "es-ES";
      recognition.continuous = true;
      recognition.interimResults = true;
      let sessionFinal = "";
      recognition.onresult = (event: any) => {
        let interim = "";
        let finalText = "";
        for (let i = 0; i < event.results.length; i++) {
          const r = event.results[i];
          if (r.isFinal) finalText += r[0].transcript;
          else interim += r[0].transcript;
        }
        webSpeechFinal = (sessionFinal + " " + finalText).trim();
        const display = (webSpeechFinal + (interim ? " " + interim : "")).trim();
        input.value = display;
      };
      recognition.onerror = (event: any) => {
        console.error("speech error", event.error);
        if (event.error === "no-speech") {
          // silence/no speech - we'll restart in onend if still recording
          recHint.textContent = "Silencio detectado, sigo escuchando...";
          return;
        }
        if (event.error === "aborted") return; // expected on manual stop
        if (event.error === "audio-capture") { recHint.textContent = "No se detectó micrófono."; setStatus("error mic"); }
        else if (event.error === "not-allowed") { recHint.textContent = "Permiso de micrófono denegado."; setStatus("sin permiso"); }
        else { recHint.textContent = "Error de reconocimiento: " + event.error; }
      };
      recognition.onend = async () => {
        if (!recording) return;
        // ended unexpectedly (silence/timeout) but user hasn't stopped -> restart
        sessionFinal = (webSpeechFinal || input.value || "").trim();
        try {
          if (recognition) {
            // create a fresh recognizer session to keep listening
            const SR2 = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
            const rec2 = new SR2();
            rec2.lang = cfg.language || "es-ES";
            rec2.continuous = true;
            rec2.interimResults = true;
            rec2.onresult = recognition.onresult;
            rec2.onerror = recognition.onerror;
            rec2.onend = recognition.onend;
            recognition = rec2;
            rec2.start();
            setStatus("grabando...", true);
            recHint.textContent = "Escuchando… habla ahora.";
            return;
          }
        } catch (e) {
          console.error("restart failed", e);
        }
        // if restart failed, finalize
        recording = false;
        btnRecord.disabled = false;
        btnStop.disabled = true;
        beep(660, 0.07);
        const text = (webSpeechFinal || input.value).trim();
        if (text) {
          input.value = text;
          setStatus("pegando...");
          recHint.textContent = "Texto reconocido. Pegando...";
          await submit("pasted");
        } else {
          setStatus("sin resultado");
          recHint.textContent = "No se reconoció texto.";
        }
      };
      try {
        recognition.start();
        recording = true;
        btnRecord.disabled = true;
        btnStop.disabled = false;
        setStatus("grabando...", true);
        recHint.textContent = "Escuchando… habla ahora.";
        beep(880, 0.09);
      } catch (e) {
        console.error(e);
        setStatus("error");
        recHint.textContent = "No se pudo iniciar reconocimiento de voz.";
      }
      return;
    }

    // SAPI/WAV path (local, offline, usa mic seleccionado)
    try {
      const constraints: MediaStreamConstraints = {
        audio: cfg.micDeviceId ? { deviceId: { exact: cfg.micDeviceId } } : true
      };
      mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
      audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      sampleRate = audioCtx.sampleRate;
      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      processor = audioCtx.createScriptProcessor(4096, 1, 1);
      chunks = [];
      processor.onaudioprocess = (e) => {
        if (!recording) return;
        chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
      sourceNode.connect(processor);
      processor.connect(audioCtx.destination);
      recording = true;
      btnRecord.disabled = true;
      btnStop.disabled = false;
      setStatus("grabando...", true);
      recHint.textContent = "Escuchando… habla ahora.";
      beep(880, 0.09);
    } catch (e) {
      console.error(e);
      setStatus("error de micrófono");
      recHint.textContent = "No se pudo acceder al micrófono. Revisa permisos y el dispositivo seleccionado.";
      toast("No se pudo abrir el micrófono");
    }
  }

  async function stopRecording(transcribe: boolean) {
    if (!recording) return;
    const engine = (cfg as any).engine || "webspeech";

    if (engine === "webspeech" && recognition) {
      recording = false;
      btnRecord.disabled = false;
      btnStop.disabled = true;
      const rec = recognition;
      recognition = null;
      if (!transcribe) {
        try { rec.abort(); } catch {}
        setStatus("listo"); recHint.textContent = "Grabación cancelada."; beep(440,0.06); return;
      }
      beep(660, 0.07);
      try { rec.stop(); } catch {}
      // esperar a que llegue el resultado final
      await new Promise(r => setTimeout(r, 600));
      const text = (webSpeechFinal || input.value).trim();
      if (text) {
        input.value = text;
        setStatus("pegando...");
        recHint.textContent = "Texto reconocido. Pegando...";
        await submit("pasted");
      } else {
        setStatus("sin resultado");
        recHint.textContent = "No se reconoció texto.";
        beep(220, 0.08);
      }
      return;
    }

    // SAPI/WAV path
    recording = false;
    btnRecord.disabled = false;
    btnStop.disabled = true;
    try { processor?.disconnect(); } catch {}
    try { sourceNode?.disconnect(); } catch {}
    try { mediaStream?.getTracks().forEach(t => t.stop()); } catch {}
    const ctx = audioCtx;
    audioCtx = null; processor = null; sourceNode = null; mediaStream = null;
    if (ctx) try { await ctx.close(); } catch {}

    if (!transcribe) { setStatus("listo"); recHint.textContent = "Grabación cancelada."; beep(440,0.06); return; }

    const total = chunks.reduce((a, c) => a + c.length, 0);
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    chunks = [];
    if (total < sampleRate * 0.3) {
      setStatus("muy corto");
      recHint.textContent = "La grabación fue muy corta.";
      return;
    }

    setStatus("transcribiendo...");
    recHint.textContent = "Convirtiendo audio a texto con el motor local de Windows…";
    beep(660, 0.07);
    try {
      const wav = encodeWav(merged, sampleRate);
      const b64 = arrayBufferToBase64(wav);
      if (isTauri()) {
        const text = await tauriInvoke<string>("transcribe_wav_base64", { wavBase64: b64, language: cfg.language || "es-ES" });
        if (text && text.trim()) {
          input.value = (input.value.trim() ? input.value.trimEnd() + " " : "") + text.trim();
          setStatus("pegando...");
          recHint.textContent = "Texto reconocido. Pegando...";
          await submit("pasted");
          return;
        } else {
          setStatus("sin resultado");
          recHint.textContent = "No se reconoció texto.";
        }
      } else {
        setStatus("preview");
        recHint.textContent = "Preview web: la transcripción local funciona en la app de escritorio (Tauri).";
        input.value = (input.value.trim() ? input.value.trimEnd() + " " : "") + "[audio capturado - transcripción disponible en la app de escritorio]";
      }
    } catch (e: any) {
      console.error(e);
      setStatus("error");
      recHint.textContent = String(e?.message || e || "Error al transcribir");
      beep(220, 0.12);
      if (isTauri()) { try { await getCurrentWindow().show(); await getCurrentWindow().setFocus(); } catch {} }
      toast("Error al transcribir");
    }
  }

  const submit = async (mode: "pasted" | "copied") => {
    const text = input.value;
    if (!text.trim()) { if (isTauri()) { try { await tauriInvoke("set_recording_state", { value: false }); } catch {} } await closeWindow(); return; }
    if (isTauri()) {
      try {
        await tauriInvoke("submit_capture", { text, mode });
        input.value = "";
        try { await tauriInvoke("set_recording_state", { value: false }); } catch {}
        await getCurrentWindow().hide();
        return;
      } catch (e) {
        console.error(e);
        toast("No se pudo pegar. Texto copiado al historial.");
      }
    }
    await addHistory(text, mode, "Navegador (preview)");
    input.value = "";
    try { if (isTauri()) await tauriInvoke("set_recording_state", { value: false }); } catch {}
    toast(mode === "pasted" ? "Captura guardada (preview)" : "Copiado (preview)");
    await closeWindow();
  };

  btnRecord.addEventListener("click", () => startRecording());
  btnStop.addEventListener("click", () => stopRecording(true));
  document.getElementById("btnPaste")!.addEventListener("click", () => submit("pasted"));
  document.getElementById("btnCopy")!.addEventListener("click", () => submit("copied"));

  input.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") { e.preventDefault(); await closeWindow(); }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); await submit("pasted"); }
  });

  if (isTauri()) {
    try {
      const win = getCurrentWindow();
      await win.onFocusChanged(({ payload: focused }) => { if (focused) { input.focus(); } });
      await listen("start-recording", async () => {
        if (!recording) {
          input.value = "";
          await startRecording();
        }
      });
      await listen("stop-recording", async () => {
        if (recording) {
          await stopRecording(true);
        }
        try { await tauriInvoke("set_recording_state", { value: false }); } catch {}
      });
    } catch { /* noop */ }
  }

  // If opened directly and auto-record is desired, allow query param
  const params = new URLSearchParams(location.search);
  if (params.get("autorecord") === "1") {
    setTimeout(() => { void startRecording(); }, 300);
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
