use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{Mutex, atomic::{AtomicBool, AtomicU64, Ordering}},
    thread,
    time::Duration,
};

static DOUBLE_ALT_ENABLED: AtomicBool = AtomicBool::new(false);
static LAST_ALT_PRESS_MS: AtomicU64 = AtomicU64::new(0);
static IS_RECORDING: AtomicBool = AtomicBool::new(false);

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    hotkey: String,
    paste_last_hotkey: String,
    retention_days: u32,
    autostart: bool,
    theme: String,
    #[serde(default = "default_language")]
    language: String,
    #[serde(default)]
    mic_device_id: String,
    #[serde(default)]
    mic_device_label: String,
}

fn default_language() -> String {
    "es-ES".to_string()
}

impl Default for Config {
    fn default() -> Self {
        Self {
            hotkey: "CommandOrControl+Shift+Space".to_string(),
            paste_last_hotkey: "CommandOrControl+Shift+V".to_string(),
            retention_days: 7,
            autostart: false,
            theme: "light".to_string(),
            language: default_language(),
            mic_device_id: String::new(),
            mic_device_label: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryItem {
    id: String,
    text: String,
    created_at: String,
    #[serde(default)]
    app_name: Option<String>,
    mode: String, // "pasted" | "copied"
}

#[derive(Default)]
struct AppState {
    config: Mutex<Config>,
    history: Mutex<Vec<HistoryItem>>,
    previous_hwnd: Mutex<Option<isize>>,
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No se pudo resolver app_data_dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear app_data_dir: {e}"))?;
    Ok(dir)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("config.json"))
}

fn history_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("history.json"))
}

fn load_config(app: &AppHandle) -> Config {
    let path = match config_path(app) {
        Ok(p) => p,
        Err(_) => return Config::default(),
    };
    match fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str::<Config>(&s).unwrap_or_default(),
        Err(_) => Config::default(),
    }
}

fn save_config_to_disk(app: &AppHandle, config: &Config) -> Result<(), String> {
    let path = config_path(app)?;
    let data = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    fs::write(path, data).map_err(|e| e.to_string())
}

fn load_history(app: &AppHandle) -> Vec<HistoryItem> {
    let path = match history_path(app) {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    match fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str::<Vec<HistoryItem>>(&s).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn save_history_to_disk(app: &AppHandle, items: &[HistoryItem]) -> Result<(), String> {
    let path = history_path(app)?;
    let data = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    fs::write(path, data).map_err(|e| e.to_string())
}

fn prune_history(items: &mut Vec<HistoryItem>, retention_days: u32) {
    if retention_days == 0 {
        return;
    }
    let cutoff = Utc::now() - chrono::Duration::days(retention_days as i64);
    items.retain(|item| {
        chrono::DateTime::parse_from_rfc3339(&item.created_at)
            .map(|d| d.with_timezone(&Utc) >= cutoff)
            .unwrap_or(true)
    });
    if items.len() > 500 {
        items.truncate(500);
    }
}

#[cfg(target_os = "windows")]
fn get_foreground_hwnd() -> Option<isize> {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            None
        } else {
            Some(hwnd as isize)
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn get_foreground_hwnd() -> Option<isize> {
    None
}

#[cfg(target_os = "windows")]
fn focus_hwnd(hwnd: isize) {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow;
    unsafe {
        let _ = SetForegroundWindow(hwnd as windows_sys::Win32::Foundation::HWND);
    }
}

#[cfg(not(target_os = "windows"))]
fn focus_hwnd(_hwnd: isize) {}

fn simulate_paste() -> Result<(), String> {
    use enigo::{Direction, Enigo, Key, Keyboard, Settings};
    let mut enigo = Enigo::new(&Settings::default()).map_err(|e| format!("No se pudo iniciar Enigo: {e}"))?;
    // Small delay to let focus settle
    thread::sleep(Duration::from_millis(60));
    enigo.key(Key::Control, Direction::Press).map_err(|e| e.to_string())?;
    enigo.key(Key::Unicode('v'), Direction::Click).map_err(|e| e.to_string())?;
    enigo.key(Key::Control, Direction::Release).map_err(|e| e.to_string())?;
    Ok(())
}

fn set_clipboard_text(text: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("No se pudo abrir portapapeles: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("No se pudo escribir portapapeles: {e}"))
}

fn show_capture_window(app: &AppHandle) {
    // capture foreground before showing our window
    let prev = get_foreground_hwnd();
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut slot) = state.previous_hwnd.lock() {
            *slot = prev;
        }
    }
    if let Some(win) = app.get_webview_window("capture") {
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
        // tell frontend to focus input
        let _ = win.emit("capture-shown", ());
    }
}

fn trigger_capture_hotkey(app: &AppHandle) {
    let was_recording = IS_RECORDING.load(Ordering::SeqCst);
    if !was_recording {
        // capture foreground before starting
        let prev = get_foreground_hwnd();
        if let Some(state) = app.try_state::<AppState>() {
            if let Ok(mut slot) = state.previous_hwnd.lock() {
                *slot = prev;
            }
        }
        // show small HUD so webview is active (required for Web Speech / mic)
        if let Some(win) = app.get_webview_window("capture") {
            let _ = win.show();
            let _ = win.set_focus();
        }
        IS_RECORDING.store(true, Ordering::SeqCst);
        let _ = app.emit("start-recording", ());
    } else {
        IS_RECORDING.store(false, Ordering::SeqCst);
        let _ = app.emit("stop-recording", ());
    }
}

fn hide_capture_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("capture") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn get_config(state: State<'_, AppState>) -> Config {
    state.config.lock().map(|c| c.clone()).unwrap_or_default()
}

#[tauri::command]
fn save_config(app: AppHandle, state: State<'_, AppState>, config: Config) -> Result<(), String> {
    save_config_to_disk(&app, &config)?;
    if let Ok(mut c) = state.config.lock() {
        *c = config;
    }
    Ok(())
}

#[tauri::command]
fn apply_config(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let config = state.config.lock().map(|c| c.clone()).unwrap_or_default();
    register_shortcuts(&app, &config)?;

    // autostart
    use tauri_plugin_autostart::ManagerExt;
    let autolaunch = app.autolaunch();
    let enabled = autolaunch.is_enabled().unwrap_or(false);
    if config.autostart && !enabled {
        let _ = autolaunch.enable();
    } else if !config.autostart && enabled {
        let _ = autolaunch.disable();
    }
    Ok(())
}

#[tauri::command]
fn get_history(state: State<'_, AppState>) -> Vec<HistoryItem> {
    state.history.lock().map(|h| h.clone()).unwrap_or_default()
}

#[tauri::command]
fn add_history_item(app: AppHandle, state: State<'_, AppState>, mut item: HistoryItem) -> Result<HistoryItem, String> {
    if item.id.trim().is_empty() {
        item.id = uuid::Uuid::new_v4().to_string();
    }
    if item.created_at.trim().is_empty() {
        item.created_at = Utc::now().to_rfc3339();
    }
    let retention = state.config.lock().map(|c| c.retention_days).unwrap_or(7);
    let mut items = state.history.lock().map_err(|_| "No se pudo bloquear historial".to_string())?;
    items.insert(0, item.clone());
    prune_history(&mut items, retention);
    save_history_to_disk(&app, &items)?;
    Ok(item)
}

#[tauri::command]
fn delete_history_item(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut items = state.history.lock().map_err(|_| "No se pudo bloquear historial".to_string())?;
    items.retain(|x| x.id != id);
    save_history_to_disk(&app, &items)?;
    Ok(())
}

#[tauri::command]
fn clear_history(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let mut items = state.history.lock().map_err(|_| "No se pudo bloquear historial".to_string())?;
    items.clear();
    save_history_to_disk(&app, &items)?;
    Ok(())
}

#[tauri::command]
fn show_capture_window_cmd(app: AppHandle) {
    show_capture_window(&app);
}

#[tauri::command]
fn copy_to_clipboard(text: String) -> Result<(), String> {
    set_clipboard_text(&text)
}

#[tauri::command]
fn submit_capture(app: AppHandle, state: State<'_, AppState>, text: String, mode: String) -> Result<(), String> {
    let text = text.trim_end().to_string();
    if text.trim().is_empty() {
        hide_capture_window(&app);
        return Ok(());
    }

    // Save to history
    let item = HistoryItem {
        id: uuid::Uuid::new_v4().to_string(),
        text: text.clone(),
        created_at: Utc::now().to_rfc3339(),
        app_name: None,
        mode: mode.clone(),
    };
    {
        let retention = state.config.lock().map(|c| c.retention_days).unwrap_or(7);
        let mut items = state.history.lock().map_err(|_| "No se pudo bloquear historial".to_string())?;
        items.insert(0, item);
        prune_history(&mut items, retention);
        save_history_to_disk(&app, &items)?;
    }

    // Always copy to clipboard
    set_clipboard_text(&text)?;

    // Hide our capture window
    hide_capture_window(&app);

    if mode == "pasted" {
        // Restore focus to previous window then paste
        let prev = state.previous_hwnd.lock().ok().and_then(|p| *p);
        if let Some(hwnd) = prev {
            focus_hwnd(hwnd);
        }
        // give target window a moment to gain focus
        thread::sleep(Duration::from_millis(120));
        if let Err(e) = simulate_paste() {
            eprintln!("No se pudo simular pegado: {e}. El texto quedó en portapapeles e historial.");
            // no fallar: ya está en portapapeles e historial
        }
    }

    // notify main window to refresh
    let _ = app.emit("history-updated", ());
    Ok(())
}

fn decode_base64(data: &str) -> Result<Vec<u8>, String> {
    // minimal base64 decoder (no extra dep)
    const TABLE: [i8; 256] = {
        let mut t = [-1i8; 256];
        let mut i: u8 = 0;
        while i < 26 { t[(b'A' + i) as usize] = i as i8; i += 1; }
        i = 0;
        while i < 26 { t[(b'a' + i) as usize] = (i + 26) as i8; i += 1; }
        i = 0;
        while i < 10 { t[(b'0' + i) as usize] = (i + 52) as i8; i += 1; }
        t[b'+' as usize] = 62; t[b'/' as usize] = 63;
        t
    };
    let bytes: Vec<u8> = data.bytes().filter(|b| !b" \n\r\t".contains(b)).collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut i = 0;
    while i + 3 < bytes.len() {
        let a = TABLE[bytes[i] as usize]; let b = TABLE[bytes[i+1] as usize];
        let c = if bytes[i+2] == b'=' { -2 } else { TABLE[bytes[i+2] as usize] };
        let d = if bytes[i+3] == b'=' { -2 } else { TABLE[bytes[i+3] as usize] };
        if a < 0 || b < 0 || c == -1 || d == -1 { return Err("base64 inválido".into()); }
        let n: u32 = ((a as u32) << 18) | ((b as u32) << 12) | (((c.max(0)) as u32) << 6) | ((d.max(0)) as u32);
        out.push(((n >> 16) & 0xFF) as u8);
        if c != -2 { out.push(((n >> 8) & 0xFF) as u8); }
        if d != -2 { out.push((n & 0xFF) as u8); }
        i += 4;
    }
    // handle remaining 2 or 3 chars
    let rem = bytes.len() - i;
    if rem == 2 {
        let a = TABLE[bytes[i] as usize]; let b = TABLE[bytes[i+1] as usize];
        if a < 0 || b < 0 { return Err("base64 inválido".into()); }
        let n: u32 = ((a as u32) << 18) | ((b as u32) << 12);
        out.push(((n >> 16) & 0xFF) as u8);
    } else if rem == 3 {
        let a = TABLE[bytes[i] as usize]; let b = TABLE[bytes[i+1] as usize];
        let c = if bytes[i+2] == b'=' { -2 } else { TABLE[bytes[i+2] as usize] };
        if a < 0 || b < 0 || c == -1 { return Err("base64 inválido".into()); }
        let n: u32 = ((a as u32) << 18) | ((b as u32) << 12) | (((c.max(0)) as u32) << 6);
        out.push(((n >> 16) & 0xFF) as u8);
        if c != -2 { out.push(((n >> 8) & 0xFF) as u8); }
    }
    Ok(out)
}

#[tauri::command]
fn transcribe_wav_base64(app: AppHandle, wav_base64: String, language: Option<String>) -> Result<String, String> {
    let bytes = decode_base64(&wav_base64)?;
    if bytes.len() < 44 {
        return Err("Audio vacío o inválido".into());
    }
    let dir = app_data_dir(&app)?;
    let wav_path = dir.join("last_capture.wav");
    fs::write(&wav_path, &bytes).map_err(|e| format!("No se pudo guardar audio temporal: {e}"))?;

    let lang = language.unwrap_or_else(|| "es-ES".to_string());
    // PowerShell script using System.Speech (local, offline, no download)
    let ps = format!(r#"
Add-Type -AssemblyName System.Speech
$culture = [System.Globalization.CultureInfo]::GetCultureInfo('{lang}')
$engine = $null
try {{
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($culture)
}} catch {{
  # fallback: try installed recognizers
  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  if ($installed.Count -eq 0) {{
    Write-Output '__KEYSNAP_ERR__:No hay reconocedores de voz instalados en Windows.'
    exit 0
  }}
  $match = $installed | Where-Object {{ $_.Culture.Name -eq '{lang}' }} | Select-Object -First 1
  if (-not $match) {{ $match = $installed | Where-Object {{ $_.Culture.TwoLetterISOLanguageName -eq $culture.TwoLetterISOLanguageName }} | Select-Object -First 1 }}
  if (-not $match) {{ $match = $installed | Select-Object -First 1 }}
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($match.Culture)
}}
$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
$engine.SetInputToWaveFile('{wav}')
$engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(3)
$engine.BabbleTimeout = [TimeSpan]::FromSeconds(2)
$engine.EndSilenceTimeout = [TimeSpan]::FromSeconds(1)
$engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromSeconds(1.5)
$sb = New-Object System.Text.StringBuilder
while ($true) {{
  $result = $engine.Recognize([TimeSpan]::FromSeconds(8))
  if ($null -eq $result) {{ break }}
  if ($sb.Length -gt 0) {{ [void]$sb.Append(' ') }}
  [void]$sb.Append($result.Text)
}}
$engine.Dispose()
Write-Output ('__KEYSNAP_OK__:' + $sb.ToString())
"#, lang = lang.replace("'", "''"), wav = wav_path.to_string_lossy().replace("'", "''"));

    // write script to temp file to avoid quoting hell
    let ps_path = dir.join("transcribe_tmp.ps1");
    fs::write(&ps_path, &ps).map_err(|e| format!("No se pudo escribir script temporal: {e}"))?;

    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&ps_path)
        .output()
        .map_err(|e| format!("No se pudo ejecutar PowerShell: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    // cleanup
    let _ = fs::remove_file(&ps_path);

    if let Some(err) = stdout.strip_prefix("__KEYSNAP_ERR__:") {
        return Err(err.to_string());
    }
    if let Some(text) = stdout.strip_prefix("__KEYSNAP_OK__:") {
        let t = text.trim().to_string();
        if t.is_empty() {
            return Err("No se reconoció texto. Revisa el micrófono y el idioma configurado.".into());
        }
        return Ok(t);
    }

    // Sometimes powershell emits extra lines; look for marker
    for line in stdout.lines() {
        if let Some(text) = line.strip_prefix("__KEYSNAP_OK__:") {
            let t = text.trim().to_string();
            if t.is_empty() { return Err("No se reconoció texto. Revisa el micrófono y el idioma configurado.".into()); }
            return Ok(t);
        }
        if let Some(err) = line.strip_prefix("__KEYSNAP_ERR__:") {
            return Err(err.to_string());
        }
    }

    if !stderr.is_empty() {
        return Err(format!("Error de reconocimiento: {stderr}"));
    }
    Err("No se obtuvo resultado del motor de reconocimiento.".into())
}

#[tauri::command]
fn set_recording_state(value: bool) {
    IS_RECORDING.store(value, Ordering::SeqCst);
}

#[tauri::command]
fn suspend_shortcuts(app: AppHandle) -> Result<(), String> {
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(|e| e.to_string())?;
    DOUBLE_ALT_ENABLED.store(false, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn resume_shortcuts(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let config = state.config.lock().map(|c| c.clone()).unwrap_or_default();
    register_shortcuts(&app, &config)
}

#[tauri::command]
fn paste_last(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let last = {
        let items = state.history.lock().map_err(|_| "No se pudo bloquear historial".to_string())?;
        items.first().cloned()
    };
    let Some(item) = last else {
        return Err("No hay capturas en el historial".to_string());
    };
    set_clipboard_text(&item.text)?;
    // We are likely in hotkey context; previous foreground is the target
    let prev = state.previous_hwnd.lock().ok().and_then(|p| *p);
    if let Some(hwnd) = prev {
        focus_hwnd(hwnd);
    }
    thread::sleep(Duration::from_millis(120));
    simulate_paste()?;
    let _ = app.emit("history-updated", ());
    Ok(())
}

static APP_HANDLE: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "windows")]
fn start_double_alt_hook(app: AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    // only start once
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(|| {
        use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CallNextHookEx, GetMessageW, SetWindowsHookExW, KBDLLHOOKSTRUCT, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN,
        };
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LMENU, VK_RMENU, VK_MENU};

        unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
            unsafe {
                if code >= 0 && DOUBLE_ALT_ENABLED.load(Ordering::SeqCst) {
                    let msg = wparam as u32;
                    if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
                        let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
                        let vk = kb.vkCode as u16;
                        if vk == VK_MENU as u16 || vk == VK_LMENU || vk == VK_RMENU {
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_millis() as u64;
                            let last = LAST_ALT_PRESS_MS.load(Ordering::SeqCst);
                            LAST_ALT_PRESS_MS.store(now, Ordering::SeqCst);
                            if now.saturating_sub(last) < 450 {
                                LAST_ALT_PRESS_MS.store(0, Ordering::SeqCst);
                                if let Some(app) = APP_HANDLE.get() {
                                    let app = app.clone();
                                    // run on tauri thread context is not required for show_capture_window
                                    std::thread::spawn(move || {
                                        trigger_capture_hotkey(&app);
                                    });
                                }
                            }
                        } else {
                            // any other key resets double-alt sequence
                            LAST_ALT_PRESS_MS.store(0, Ordering::SeqCst);
                        }
                    }
                }
                CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
            }
        }

        unsafe {
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), std::ptr::null_mut(), 0);
            if hook.is_null() {
                eprintln!("No se pudo instalar hook de teclado para DoubleAlt");
                return;
            }
            let mut msg = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                // message loop keeps hook alive
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn start_double_alt_hook(_app: AppHandle) {}

fn register_shortcuts(app: &AppHandle, config: &Config) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    // Capture hotkey
    let capture_hotkey = config.hotkey.trim().to_string();
    if !capture_hotkey.is_empty() {
        if capture_hotkey.eq_ignore_ascii_case("DoubleAlt") {
            DOUBLE_ALT_ENABLED.store(true, Ordering::SeqCst);
            start_double_alt_hook(app.clone());
        } else {
            DOUBLE_ALT_ENABLED.store(false, Ordering::SeqCst);
            let shortcut: Shortcut = capture_hotkey
                .parse()
                .map_err(|e| format!("Atajo de captura inválido '{}': {e}", capture_hotkey))?;
            let app_handle = app.clone();
            gs.on_shortcut(shortcut, move |_app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    // store foreground window before showing ours
                    let prev = get_foreground_hwnd();
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        if let Ok(mut slot) = state.previous_hwnd.lock() {
                            *slot = prev;
                        }
                    }
                    trigger_capture_hotkey(&app_handle);
                }
            })
            .map_err(|e| format!("No se pudo registrar atajo de captura: {e}"))?;
        }
    } else {
        DOUBLE_ALT_ENABLED.store(false, Ordering::SeqCst);
    }

    // Paste-last hotkey
    let paste_hotkey = config.paste_last_hotkey.clone();
    if !paste_hotkey.trim().is_empty() {
        let shortcut: Shortcut = paste_hotkey
            .parse()
            .map_err(|e| format!("Atajo de pegar último inválido '{}': {e}", paste_hotkey))?;
        let app_handle = app.clone();
        gs.on_shortcut(shortcut, move |_app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                // capture foreground
                let prev = get_foreground_hwnd();
                if let Some(state) = app_handle.try_state::<AppState>() {
                    if let Ok(mut slot) = state.previous_hwnd.lock() {
                        *slot = prev;
                    }
                }
                let ah = app_handle.clone();
                // run in thread to avoid blocking shortcut handler
                thread::spawn(move || {
                    if let Some(state) = ah.try_state::<AppState>() {
                        let _ = paste_last(ah.clone(), state);
                    }
                });
            }
        })
        .map_err(|e| format!("No se pudo registrar atajo pegar último: {e}"))?;
    }

    Ok(())
}

fn build_tray(app: &AppHandle) -> Result<(), String> {
    let open_i = MenuItem::with_id(app, "open", "Abrir KeySnap", true, None::<&str>).map_err(|e| e.to_string())?;
    let capture_i = MenuItem::with_id(app, "capture", "Captura rápida", true, None::<&str>).map_err(|e| e.to_string())?;
    let quit_i = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&open_i, &capture_i, &quit_i]).map_err(|e| e.to_string())?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("KeySnap")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
            "capture" => {
                show_capture_window(app);
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
        });

    // Use default window icon if available
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();

            // Load state
            let config = load_config(&handle);
            let mut history = load_history(&handle);
            prune_history(&mut history, config.retention_days);
            let _ = save_history_to_disk(&handle, &history);

            app.manage(AppState {
                config: Mutex::new(config.clone()),
                history: Mutex::new(history),
                previous_hwnd: Mutex::new(None),
            });

            // Tray
            if let Err(e) = build_tray(&handle) {
                eprintln!("Error creando tray: {e}");
            }

            // Shortcuts
            if let Err(e) = register_shortcuts(&handle, &config) {
                eprintln!("Error registrando atajos: {e}");
            }

            // Ensure capture window starts hidden
            if let Some(win) = handle.get_webview_window("capture") {
                let _ = win.hide();
            }

            // Start minimized if launched by autostart
            let args: Vec<String> = std::env::args().collect();
            if args.iter().any(|a| a == "--minimized") {
                if let Some(win) = handle.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Hide main window to tray on close instead of quitting
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
            // Hide capture window on close
            if window.label() == "capture" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            save_config,
            apply_config,
            get_history,
            add_history_item,
            delete_history_item,
            clear_history,
            show_capture_window_cmd,
            submit_capture,
            copy_to_clipboard,
            paste_last,
            transcribe_wav_base64,
            suspend_shortcuts,
            resume_shortcuts,
            set_recording_state
        ])
        .run(tauri::generate_context!())
        .expect("error al ejecutar KeySnap");
}
