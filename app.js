(function () {
      const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      const toggleBtn = document.getElementById('toggleBtn');
      const copyBtn = document.getElementById('copyBtn');
      const copyLastBtn = document.getElementById('copyLastBtn');
      const downloadBtn = document.getElementById('downloadBtn');
      const clearBtn = document.getElementById('clearBtn');
      const finalText = document.getElementById('finalText');
      const interimText = document.getElementById('interimText');
      const statusText = document.getElementById('statusText');
      const dot = document.getElementById('dot');
      const langSelect = document.getElementById('lang');
      const customLang = document.getElementById('customLang');
      const modeSelect = document.getElementById('mode');
      const autoPunct = document.getElementById('autoPunct');
      const autoCopy = document.getElementById('autoCopy');
      const soundFx = document.getElementById('soundFx');
      const saveHistory = document.getElementById('saveHistory');
      const applyRules = document.getElementById('applyRules');
      const rulesArea = document.getElementById('rules');
      const saveRulesBtn = document.getElementById('saveRulesBtn');
      const resetRulesBtn = document.getElementById('resetRulesBtn');
      const historyList = document.getElementById('historyList');
      const historyCount = document.getElementById('historyCount');
      const exportHistoryBtn = document.getElementById('exportHistoryBtn');
      const clearHistoryBtn = document.getElementById('clearHistoryBtn');
      const statChars = document.getElementById('statChars');
      const statWords = document.getElementById('statWords');
      const statLast = document.getElementById('statLast');
      const toast = document.getElementById('toast');

      const STORAGE_KEY = 'voz-a-texto-v1';
      const DEFAULT_RULES = [
        'nueva linea => \\n',
        'nueva línea => \\n',
        'nuevo parrafo => \\n\\n',
        'nuevo párrafo => \\n\\n',
        'punto y coma => ;',
        'dos puntos => :',
        'coma => ,',
        'punto => .',
        'signo de interrogacion => ?',
        'signo de interrogación => ?',
        'signo de exclamacion => !',
        'signo de exclamación => !'
      ].join('\n');

      let recognition = null;
      let listening = false;
      let manualStop = false;
      let lastDictation = '';
      let sessionText = '';
      let holdActive = false;
      let audioCtx = null;

      function loadState() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return { rules: DEFAULT_RULES, history: [], settings: {} };
          const parsed = JSON.parse(raw);
          return {
            rules: typeof parsed.rules === 'string' ? parsed.rules : DEFAULT_RULES,
            history: Array.isArray(parsed.history) ? parsed.history : [],
            settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}
          };
        } catch (e) {
          return { rules: DEFAULT_RULES, history: [], settings: {} };
        }
      }

      function saveState(patch) {
        const current = loadState();
        const next = { ...current, ...patch };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        return next;
      }

      function getState() { return loadState(); }

      function showToast(msg) {
        toast.textContent = msg;
        toast.classList.add('show');
        setTimeout(() => toast.classList.remove('show'), 1800);
      }

      function setStatus(text, on) {
        statusText.textContent = text;
        dot.classList.toggle('on', !!on);
      }

      function getLang() {
        const custom = customLang.value.trim();
        return custom || langSelect.value || 'es-PA';
      }

      function updateStats() {
        const text = finalText.value;
        statChars.textContent = text.length + ' caracteres';
        const words = text.trim() ? text.trim().split(/\s+/).length : 0;
        statWords.textContent = words + ' palabras';
      }

      function beep(kind) {
        if (!soundFx.checked) return;
        try {
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) return;
          if (!audioCtx) audioCtx = new Ctx();
          if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
          const o = audioCtx.createOscillator();
          const g = audioCtx.createGain();
          o.type = 'sine';
          o.frequency.value = kind === 'start' ? 660 : 360;
          g.gain.value = 0.0001;
          o.connect(g);
          g.connect(audioCtx.destination);
          const now = audioCtx.currentTime;
          g.gain.exponentialRampToValueAtTime(0.06, now + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
          o.start(now);
          o.stop(now + 0.13);
        } catch (e) { /* sin sonido, no pasa nada */ }
      }

      function parseRules(text) {
        const rules = [];
        const lines = (text || '').split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const idx = trimmed.indexOf('=>');
          if (idx === -1) continue;
          const from = trimmed.slice(0, idx).trim();
          let to = trimmed.slice(idx + 2);
          // Permitir \n en las reglas
          to = to.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
          if (!from) continue;
          rules.push({ from, to });
        }
        // Reglas más largas primero para evitar reemplazos parciales raros
        rules.sort((a, b) => b.from.length - a.from.length);
        return rules;
      }

      function escapeRegExp(s) {
        return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }

      function applyReplacements(text) {
        if (!applyRules.checked) return text;
        let out = text;
        const rules = parseRules(rulesArea.value);
        for (const rule of rules) {
          const re = new RegExp(escapeRegExp(rule.from), 'gi');
          out = out.replace(re, rule.to);
        }
        // Limpieza de espacios antes de puntuación común
        out = out.replace(/\s+([,.;:!?])/g, '$1');
        return out;
      }

      function ensureSupported() {
        if (!SpeechRecognition) {
          setStatus('No compatible', false);
          toggleBtn.disabled = true;
          toggleBtn.textContent = 'No compatible';
          interimText.textContent = 'Tu navegador no soporta la API de reconocimiento de voz. Abre este archivo con Microsoft Edge o Google Chrome.';
          return false;
        }
        return true;
      }

      function buildRecognition() {
        const r = new SpeechRecognition();
        r.lang = getLang();
        r.continuous = true;
        r.interimResults = true;
        r.maxAlternatives = 1;

        r.onstart = function () {
          listening = true;
          toggleBtn.textContent = modeSelect.value === 'hold' ? 'Escuchando (suelta para parar)' : 'Detener';
          toggleBtn.classList.add('listening');
          setStatus('Escuchando...', true);
          interimText.textContent = '';
          beep('start');
        };

        r.onresult = function (event) {
          let interim = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            const transcript = result[0].transcript;
            if (result.isFinal) {
              appendFinal(transcript);
            } else {
              interim += transcript;
            }
          }
          interimText.textContent = interim ? ('Escuchando: ' + interim) : '';
        };

        r.onerror = function (event) {
          console.warn('Speech error:', event.error);
          if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
            setStatus('Permiso de micrófono denegado', false);
            interimText.textContent = 'Permite el acceso al micrófono en el navegador y vuelve a intentar.';
            manualStop = true;
          } else if (event.error === 'no-speech') {
            interimText.textContent = 'No se detectó voz. Sigue escuchando...';
          } else if (event.error === 'audio-capture') {
            setStatus('No se encontró micrófono', false);
            interimText.textContent = 'No se detectó un micrófono. Conéctalo y vuelve a intentar.';
            manualStop = true;
          } else if (event.error === 'network') {
            setStatus('Error de red', false);
            interimText.textContent = 'Hubo un problema de red con el servicio de reconocimiento. Verifica tu conexión.';
          } else if (event.error !== 'aborted') {
            interimText.textContent = 'Error: ' + event.error;
          }
        };

        r.onend = function () {
          const wasManual = manualStop;
          listening = false;
          toggleBtn.textContent = modeSelect.value === 'hold' ? 'Mantener para hablar' : 'Empezar a escuchar';
          toggleBtn.classList.remove('listening');
          if (!wasManual && !holdActive) {
            // Algunos navegadores cortan la sesión; reiniciamos si el usuario no la detuvo.
            try {
              setStatus('Reconectando...', true);
              recognition = buildRecognition();
              recognition.start();
              return;
            } catch (e) { /* caer a listo */ }
          }
          finalizeSession();
          setStatus('Listo', false);
          interimText.textContent = '';
          beep('stop');
        };

        return r;
      }

      function appendFinal(text) {
        let clean = (text || '').trim();
        if (!clean) return;
        clean = applyReplacements(clean);
        if (!clean.trim()) return;
        const needsSpace = autoPunct.checked && finalText.value && !/\s$/.test(finalText.value) && !/^\n/.test(clean);
        finalText.value += (needsSpace ? ' ' : '') + clean;
        sessionText += (sessionText && needsSpace ? ' ' : '') + clean;
        lastDictation = clean;
        statLast.textContent = 'Última dictación: ' + (lastDictation.length > 40 ? lastDictation.slice(0, 40) + '…' : lastDictation);
        finalText.scrollTop = finalText.scrollHeight;
        updateStats();
      }

      function start() {
        if (!ensureSupported() || listening) return;
        manualStop = false;
        sessionText = '';
        try {
          recognition = buildRecognition();
          recognition.start();
        } catch (e) {
          console.error(e);
          setStatus('Error al iniciar', false);
          interimText.textContent = 'No se pudo iniciar el reconocimiento: ' + (e && e.message ? e.message : e);
        }
      }

      function stop() {
        if (!listening) return;
        manualStop = true;
        holdActive = false;
        try { recognition && recognition.stop(); } catch (e) {}
      }

      function finalizeSession() {
        const text = sessionText.trim();
        if (!text) return;
        if (saveHistory.checked) addToHistory(text);
        if (autoCopy.checked) copyText(text, true);
        sessionText = '';
      }

      function copyText(text, silent) {
        if (!text) { if (!silent) showToast('No hay texto para copiar'); return; }
        navigator.clipboard.writeText(text).then(() => {
          if (!silent) showToast('Copiado al portapapeles');
        }).catch(() => {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); if (!silent) showToast('Copiado al portapapeles'); } catch (e) {}
          document.body.removeChild(ta);
        });
      }

      function addToHistory(text) {
        const state = getState();
        const entry = {
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
          text: text,
          lang: getLang(),
          at: new Date().toISOString()
        };
        state.history.unshift(entry);
        state.history = state.history.slice(0, 100);
        saveState({ history: state.history });
        renderHistory();
      }

      function renderHistory() {
        const state = getState();
        const items = state.history || [];
        historyCount.textContent = String(items.length);
        if (!items.length) {
          historyList.innerHTML = '<div class="empty">No hay dictados guardados todavía.</div>';
          return;
        }
        historyList.innerHTML = items.map(item => {
          const date = new Date(item.at);
          const when = isNaN(date.getTime()) ? item.at : date.toLocaleString();
          const safe = escapeHtml(item.text);
          return '<div class="history-item">' +
            '<div class="history-top">' +
              '<div class="history-time">' + escapeHtml(when) + ' · ' + escapeHtml(item.lang || '') + '</div>' +
            '</div>' +
            '<div class="history-text">' + safe + '</div>' +
            '<div class="history-actions">' +
              '<button class="small" data-action="copy" data-id="' + item.id + '">Copiar</button>' +
              '<button class="small" data-action="use" data-id="' + item.id + '">Llevar al editor</button>' +
              '<button class="small ghost" data-action="delete" data-id="' + item.id + '">Borrar</button>' +
            '</div>' +
          '</div>';
        }).join('');
      }

      function escapeHtml(s) {
        return String(s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function getHistoryItem(id) {
        return (getState().history || []).find(x => x.id === id);
      }

      function persistSettings() {
        const state = getState();
        state.settings = {
          lang: langSelect.value,
          customLang: customLang.value,
          mode: modeSelect.value,
          autoCopy: autoCopy.checked,
          autoPunct: autoPunct.checked,
          soundFx: soundFx.checked,
          saveHistory: saveHistory.checked,
          applyRules: applyRules.checked
        };
        saveState({ settings: state.settings, rules: rulesArea.value });
      }

      function loadSettings() {
        const state = getState();
        rulesArea.value = state.rules || DEFAULT_RULES;
        const s = state.settings || {};
        if (s.lang) langSelect.value = s.lang;
        if (typeof s.customLang === 'string') customLang.value = s.customLang;
        if (s.mode) modeSelect.value = s.mode;
        if (typeof s.autoCopy === 'boolean') autoCopy.checked = s.autoCopy;
        if (typeof s.autoPunct === 'boolean') autoPunct.checked = s.autoPunct;
        if (typeof s.soundFx === 'boolean') soundFx.checked = s.soundFx;
        if (typeof s.saveHistory === 'boolean') saveHistory.checked = s.saveHistory;
        if (typeof s.applyRules === 'boolean') applyRules.checked = s.applyRules;
        syncModeUi();
      }

      function syncModeUi() {
        if (modeSelect.value === 'hold') {
          toggleBtn.textContent = listening ? 'Escuchando (suelta para parar)' : 'Mantener para hablar';
        } else {
          toggleBtn.textContent = listening ? 'Detener' : 'Empezar a escuchar';
        }
      }

      // UI events
      toggleBtn.addEventListener('click', function () {
        if (modeSelect.value === 'hold') {
          // En modo hold, click funciona como toggle también (accesible)
          if (listening) { holdActive = false; stop(); } else { start(); }
          return;
        }
        if (listening) stop(); else start();
      });

      // Hold-to-talk por puntero en el botón
      function holdStart(e) {
        if (modeSelect.value !== 'hold') return;
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        holdActive = true;
        if (!listening) start();
      }
      function holdEnd(e) {
        if (modeSelect.value !== 'hold') return;
        if (!holdActive) return;
        e.preventDefault();
        holdActive = false;
        stop();
      }
      toggleBtn.addEventListener('pointerdown', holdStart);
      toggleBtn.addEventListener('pointerup', holdEnd);
      toggleBtn.addEventListener('pointerleave', holdEnd);
      toggleBtn.addEventListener('pointercancel', holdEnd);

      copyBtn.addEventListener('click', function () {
        copyText(finalText.value, false);
      });

      copyLastBtn.addEventListener('click', function () {
        if (!lastDictation) { showToast('No hay última dictación'); return; }
        copyText(lastDictation, false);
      });

      downloadBtn.addEventListener('click', function () {
        const text = finalText.value;
        if (!text.trim()) { showToast('No hay texto para descargar'); return; }
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const stamp = new Date().toISOString().slice(0,19).replace(/[T:]/g, '-');
        a.href = url;
        a.download = 'transcripcion-' + stamp + '.txt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('Descargado');
      });

      clearBtn.addEventListener('click', function () {
        if (finalText.value.trim() && !confirm('¿Borrar toda la transcripción?')) return;
        finalText.value = '';
        interimText.textContent = '';
        updateStats();
        showToast('Limpiado');
      });

      // Atajos de teclado
      let f2Holding = false;
      document.addEventListener('keydown', function (e) {
        if (e.ctrlKey && e.code === 'Space') {
          e.preventDefault();
          if (listening) { holdActive = false; stop(); } else { start(); }
          return;
        }
        if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
          e.preventDefault();
          copyText(finalText.value, false);
          return;
        }
        // Hold con F2 (sin repetir)
        if (e.code === 'F2' && modeSelect.value === 'hold' && !e.repeat) {
          const tag = (document.activeElement && document.activeElement.tagName) || '';
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
          e.preventDefault();
          f2Holding = true;
          holdActive = true;
          if (!listening) start();
        }
      });
      document.addEventListener('keyup', function (e) {
        if (e.code === 'F2' && f2Holding) {
          e.preventDefault();
          f2Holding = false;
          holdActive = false;
          stop();
        }
      });

      // Tabs
      document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', function () {
          document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
          document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
          tab.classList.add('active');
          document.getElementById('tab-' + tab.dataset.tab).classList.add('active');
        });
      });

      // Historial acciones
      historyList.addEventListener('click', function (e) {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.getAttribute('data-id');
        const action = btn.getAttribute('data-action');
        const item = getHistoryItem(id);
        if (!item) return;
        if (action === 'copy') {
          copyText(item.text, false);
        } else if (action === 'use') {
          const needsSpace = finalText.value && !/\s$/.test(finalText.value);
          finalText.value += (needsSpace ? '\n' : '') + item.text;
          updateStats();
          showToast('Agregado al editor');
        } else if (action === 'delete') {
          const state = getState();
          state.history = (state.history || []).filter(x => x.id !== id);
          saveState({ history: state.history });
          renderHistory();
        }
      });

      exportHistoryBtn.addEventListener('click', function () {
        const items = getState().history || [];
        if (!items.length) { showToast('No hay historial'); return; }
        const lines = items.slice().reverse().map(item => {
          const when = new Date(item.at).toLocaleString();
          return '[' + when + '] (' + (item.lang || '') + ')\n' + item.text + '\n';
        });
        const blob = new Blob([lines.join('\n---\n\n')], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'historial-dictados.txt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('Historial exportado');
      });

      clearHistoryBtn.addEventListener('click', function () {
        const state = getState();
        if (!(state.history || []).length) { showToast('El historial ya está vacío'); return; }
        if (!confirm('¿Borrar todo el historial de dictados?')) return;
        saveState({ history: [] });
        renderHistory();
        showToast('Historial borrado');
      });

      saveRulesBtn.addEventListener('click', function () {
        persistSettings();
        showToast('Reglas guardadas');
      });
      resetRulesBtn.addEventListener('click', function () {
        rulesArea.value = DEFAULT_RULES;
        persistSettings();
        showToast('Reglas restauradas');
      });

      // Persistir ajustes
      [langSelect, customLang, modeSelect, autoCopy, autoPunct, soundFx, saveHistory, applyRules].forEach(el => {
        el.addEventListener('change', function () {
          persistSettings();
          if (el === modeSelect) syncModeUi();
          if ((el === langSelect || el === customLang) && listening) { stop(); setTimeout(start, 250); }
        });
      });
      rulesArea.addEventListener('blur', persistSettings);
      finalText.addEventListener('input', updateStats);

      // Init
      loadSettings();
      renderHistory();
      updateStats();
      ensureSupported();

      // --- Puente Tauri (desktop): hotkey global + auto-paste ---
      const isTauri = () => !!(window.__TAURI__ && window.__TAURI__.core);
      if (isTauri()) {
        (async () => {
          const { invoke } = window.__TAURI__.core;
          const { listen } = window.__TAURI__.event;
          const { getCurrentWindow } = window.__TAURI__.window;

          // al finalizar: guardar historial y pegar en app activa
          const _origFinalize = finalizeSession;
          finalizeSession = async function() {
            const text = sessionText.trim();
            if (!text) {
              sessionText = '';
              try { await invoke('set_recording_state', { value: false }); } catch {}
              return;
            }
            sessionText = '';
            try {
              await invoke('submit_capture', { text: text, mode: 'pasted' });
              finalText.value = '';
              updateStats();
              try { await invoke('set_recording_state', { value: false }); } catch {}
            } catch (e) {
              console.error('paste error', e);
              if (saveHistory.checked) addToHistory(text);
              copyText(text, true);
              try { await invoke('set_recording_state', { value: false }); } catch {}
              showToast('Guardado en historial (no se pudo pegar)');
            }
          };

          await listen('start-recording', async () => {
            if (!listening) {
              try { await getCurrentWindow().show(); await getCurrentWindow().unminimize(); } catch {}
              start();
            }
          });
          await listen('stop-recording', async () => {
            if (listening) {
              stop();
            } else {
              try { await invoke('set_recording_state', { value: false }); } catch {}
            }
          });
        })();
      }
    })();
