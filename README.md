# KeySnap

Utilidad de escritorio nativa para **captura rápida de texto**: atajo global → escribes/pegas → se aplica el pipeline → se pega en la app activa.  
Inspirada en el flujo de productividad de herramientas como [Hex](https://github.com/anomalyco/hex), pero **100% nativa, sin IA y sin modelos**.

> Proyecto personal, independiente. Licencia MIT.

## Por qué

En algunos entornos corporativos no es viable instalar herramientas que dependen de modelos/servicios externos. KeySnap funciona **completamente local**:
- Sin IA, sin modelos, sin red.
- Sin telemetría.
- Historial y configuración guardados solo en tu equipo.

## MVP 1 (actual)

- Atajo global para abrir un **overlay de captura rápida**.
- Pegar el texto capturado en la app activa (o copiarlo).
- **Historial local** con retención configurable.
- **Bandeja del sistema** (abrir / captura rápida / salir).
- Atajo para **pegar la última captura**.
- Ajustes básicos (atajos, retención, iniciar con el sistema).
- Empaquetado como app de escritorio con Tauri (instalador).

## Roadmap

- **MVP 2:** pipeline de salida (reemplazos, limpieza, plantillas, perfiles por app).
- **MVP 3:** transformar portapapeles por atajo, scripts locales (sin red), exportar historial.
- **MVP 4:** CLI, diagnósticos locales, pulido UX/i18n, hardening.
- **MVP 5:** snippets, empaquetado multi-plataforma y releases.

## Stack

- [Tauri v2](https://tauri.app/) + Rust (nativo, instalador liviano)
- Frontend: Vite + TypeScript (UI simple)
- Almacenamiento local: JSON en el directorio de datos de la app

## Desarrollo (Windows)

Requisitos:
- Rust (MSVC toolchain) + Cargo
- Node.js + npm
- WebView2 (incluido en Windows 10/11 modernos)

```bash
npm install
npm run tauri dev
```

## Build / instalador

```bash
npm run tauri build
```

Genera instaladores (NSIS/MSI) en `src-tauri/target/release/bundle/`.

## Estructura

```
keysnap/
  src/                 # Frontend (UI)
  src-tauri/           # Backend Rust (atajos, portapapeles, pegado, historial)
  src-tauri/tauri.conf.json
```

## Privacidad

KeySnap no realiza conexiones de red, no incluye IA/modelos y no recolecta datos. Todo queda en tu máquina.

## Licencia

[MIT](./LICENSE)
