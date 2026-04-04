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
npm run dev              # Vite dev server only
npm run tauri:dev        # Tauri dev (starts Vite)
npm run build            # Frontend build
npm run tauri:build      # Tauri production build
```

### Testing
```bash
npm test                 # Run vitest (watch mode)
npm run test:run         # Run vitest once
```

Tests use `vitest` + `jsdom` (frontend) and `#[cfg(test)]` modules (Rust).

## Architecture

**Tauri v2** app: vanilla JS frontend + Rust backend.

```
src-tauri/           # Rust backend
  src/lib.rs         # Tauri commands: log_message, get_video_path
  src/main.rs        # Entry point → aplayer_lib::run()
  capabilities/      # Permission definitions
  tauri.conf.json    # Tauri config
src/                 # Frontend (Vite + Less)
  index.html         # Player UI + settings modal DOM
  main.js            # All player logic (~1500 lines)
  styles.less        # Dark theme styles
```

## Code Style

### Rust
- Edition 2021, `snake_case` functions/vars, `PascalCase` types
- Imports: std → external crates → local modules
- Commands: `#[tauri::command]`, return `Result<T, String>`
- Data structs: `#[derive(Clone, Serialize, Deserialize)]`
- Logging: `log` macros (`info!`, `error!`) + `env_logger`
- Setup: `.expect()` for critical failures

### JavaScript
- Vanilla JS, ES modules, no frameworks
- Tauri API: `window.__TAURI__` (destructure `core`, `window`, `path`, `fs`, `dpi`)
- Commands: `await invoke('command_name', { param })`
- Dialog: `invoke('plugin:dialog|open', { options })`
- DOM: `getElementById()`, events in `DOMContentLoaded`
- Error handling: try/catch, log via `invoke('log_message', ...)`
- All logic lives in `main.js`; no component splitting

### Less
- Use `@variables`, not CSS custom properties
- Nesting mirrors DOM structure
- Mixins: `.mixin-name()` syntax
- Layout: flexbox preferred
- Responsive: `@media` queries
- Custom scrollbars via `::-webkit-scrollbar`

### HTML
- `lang="zh-CN"` (Chinese UI)
- Semantic elements, scripts at end of `<body>` with `defer`

## Key Patterns

1. **File loading**: `convertFileSrc(path)` → set as `video.src`
2. **HLS (m3u8)**: Uses `hls.js` with m3u8 content rewriting (relative → absolute asset URLs)
3. **Logging**: `env_logger` (backend), `invoke('log_message', ...)` (frontend)
4. **File selection**: `invoke('plugin:dialog|open', { multiple, filters })`
5. **State persistence**: `localStorage` with throttled saves + optional file cache (`aplayer_cache.json` in appData)
6. **Settings**: stored in `localStorage` under `aplayer_settings` key
7. **Fullscreen**: `getCurrentWindow().setFullscreen(bool)`
8. **Window resize**: `win.setSize(new PhysicalSize(w, h))` with `isResizingWindow` guard
9. **Crop transform**: `CSS transform: scale() + translate()` with `transform-origin: 0 0`
10. **Drag-drop**: recursive folder scanning via `plugin:fs|read_dir`

## Configuration

- `src-tauri/tauri.conf.json`: Asset protocol enabled, CSP disabled, `withGlobalTauri: true`
- `vite.config.js`: Less preprocessor configured
- `capabilities/default.json`: Window, fs, dialog, path permissions

## Dependencies

**Rust**: tauri v2, tauri-plugin-{opener,dialog,fs}, serde, serde_json, log, env_logger
**Node**: vite, less, @tauri-apps/cli, vitest, jsdom, hls.js

## Keyboard Shortcuts

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| Space | Play/Pause | M | Toggle mute |
| ←/→ | Seek (configurable, default ±5s) | F | Toggle fullscreen |
| ↑/↓ | Volume ±10 | H | Hide/show controls |
| P | Toggle playlist | C | Toggle crop mode |

## Agent Notes

- Run `cargo check` after Rust changes
- Run `cargo clippy` for lint
- Frontend needs build step: `npm run build` or `npm run tauri:dev`
- UI text is Chinese
- Supported formats: mp4, webm, ogg, avi, mkv, mov, wmv, flv, m3u8
- `convertFileSrc` in `window.__TAURI__.core` (not `.asset`)
- Tauri v2 path permissions use `core:path:default` (not `path:default`)
- Tauri v2 `setSize` requires `new PhysicalSize(w, h)` from `window.__TAURI__.dpi`
- **Changelog**: After making changes, summarize the modification and append it to `CHANGELOG.md` in the project root
