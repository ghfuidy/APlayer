# AGENTS.md

Guide for AI coding agents in this Tauri v2 video player project.

## Build & Development

### Rust (run from `src-tauri/`)
```bash
cargo check              # Type check (run after any Rust change)
cargo clippy             # Lint
cargo fmt                # Format
cargo build              # Build
cargo run                # Dev mode
cargo build --release    # Release build
cargo test -p aplayer_lib                    # All Rust tests
cargo test -p aplayer_lib test_name_here     # Single test by name
```

### Frontend & Tauri (run from project root)
```bash
npm install              # Install deps
npm run dev              # Vite dev server only (port 1420)
npm run tauri:dev        # Tauri dev (starts Vite + Rust)
npm run build            # Frontend build → outputs to src-tauri/dist/
npm run tauri:build      # Tauri production build
```

### Testing
```bash
npm test                 # Run vitest (watch mode)
npm run test:run         # Run vitest once
```

Tests use `vitest` + `jsdom` (frontend) and `#[cfg(test)]` modules (Rust).
Frontend tests are in `src/__tests__/` (cache, folder tests).

## Architecture

**Tauri v2** app: **Solid.js** frontend + Rust backend.

```
src-tauri/
  src/lib.rs             # Tauri commands: log_message, get_video_path
  src/main.rs            # Entry point → aplayer_lib::run()
  capabilities/          # Permission definitions
  tauri.conf.json        # Tauri config
src/
  index.html             # Root HTML, loads index.jsx
  index.jsx              # Solid.js entry point (render <App />)
  App.jsx                # Root component (~900 lines), all event handlers
  stores/index.js        # Global state (Solid.js createStore), all business logic
  components/
    Controls.jsx         # Playback control bar
    Playlist.jsx         # Playlist sidebar
    Settings.jsx         # Settings modal
    CropOverlay.jsx      # Crop selection overlay
  styles.less            # Dark theme styles
  __tests__/             # Vitest tests
```

**Important**: Frontend is Solid.js (not vanilla JS). Uses `solid-js` and `solid-js/store` with JSX. Vite is configured with `vite-plugin-solid`.

## Code Style

### Rust
- Edition 2021, `snake_case` functions/vars, `PascalCase` types
- Commands: `#[tauri::command]`, return `Result<T, String>`
- Data structs: `#[derive(Clone, Serialize, Deserialize)]`
- Logging: `log` macros (`info!`, `error!`) + `env_logger`

### JavaScript (Solid.js + JSX)
- Solid.js reactivity: `createSignal` (component-local), `createStore` (global state)
- Tauri API: `window.__TAURI__` (destructure `core`, `window`, `path`, `fs`, `dpi`)
- Commands: `await invoke('command_name', { param })`
- Dialog: `invoke('plugin:dialog|open', { options })`
- DOM refs: `ref={el => varName = el}` (Solid.js ref syntax)
- All global state and business logic lives in `stores/index.js`
- `App.jsx` contains event handlers that wire stores to the DOM/video element

### Less
- Use `@variables`, not CSS custom properties
- Nesting mirrors DOM structure, mixins via `.mixin-name()`

## Key Patterns

1. **File loading**: `convertFileSrc(path)` from `window.__TAURI__.core` → set as `video.src`
2. **HLS (m3u8)**: `hls.js` with content rewriting (relative `.ts` → absolute `convertFileSrc` URLs)
3. **Logging**: `env_logger` (backend), `invoke('log_message', ...)` (frontend)
4. **File selection**: `invoke('plugin:dialog|open', { multiple, filters })`
5. **State persistence**: `localStorage` (key: `aplayer_cache`) + optional file cache (`aplayer_cache.json` in appData)
6. **Settings**: `localStorage` under `aplayer_settings` key
7. **Fullscreen**: `getCurrentWindow().setFullscreen(bool)`
8. **Window resize**: `win.setSize(new PhysicalSize(w, h))` with `isResizingWindow` guard to prevent resize loops
9. **Crop transform**: `CSS transform: scale() + translate()` with `transform-origin: 50% 50%`
10. **Drag-drop**: Tauri event listeners (`tauri://drag-drop`), recursive folder scanning via `plugin:fs|read_dir`

## Tauri v2 Gotchas

- `convertFileSrc` is in `window.__TAURI__.core` (not `.asset`)
- Path permissions use `core:path:default` (not `path:default`)
- `setSize` requires `new PhysicalSize(w, h)` from `window.__TAURI__.dpi`
- Asset protocol enabled, CSP disabled in `tauri.conf.json`
- `withGlobalTauri: true` (access Tauri APIs via `window.__TAURI__`)

## Changelog

After making changes, summarize the modification and append it to `CHANGELOG.md` in the project root.

## Supported Formats

mp4, webm, ogg, avi, mkv, mov, wmv, flv, m3u8

## Keyboard Shortcuts

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| Space | Play/Pause | M | Toggle mute |
| ←/→ | Seek (configurable, default ±5s) | F | Toggle fullscreen |
| ↑/↓ | Volume ±10 | H | Hide/show controls |
| P | Toggle playlist | C | Toggle crop mode |

UI text is Chinese (`lang="zh-CN"`).
