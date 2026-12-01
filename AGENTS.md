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
Frontend tests are in `src/__tests__/` (cache, folder, transcode tests).

## Architecture

**Tauri v2** app: **Solid.js** frontend + Rust backend.

```
src-tauri/
  src/lib.rs             # Tauri commands: log_message, get_video_path, media_server_status, probe_media
  src/media.rs           # ffmpeg 定位 + 媒体探测 + 本地转码流 HTTP 服务
  src/main.rs            # Entry point → aplayer_lib::run()
  binaries/              # ffmpeg sidecar (ffmpeg-x86_64-pc-windows-msvc.exe)
  capabilities/          # Permission definitions
  tauri.conf.json        # Tauri config
src/
  index.html             # Root HTML, loads index.jsx
  index.jsx              # Solid.js entry point (render <App />)
  App.jsx                # Root component (~900 lines), all event handlers
  stores/index.js        # Global state (Solid.js createStore), all business logic
  player/
    transcode.js         # MSE 转码播放器（fMP4 box 解析 + SourceBuffer 管理）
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
2. **非 Web 格式播放**: `startTranscodedPlayback()` (src/player/transcode.js) → MSE 播放 ffmpeg 转码流；mp4/webm/ogg 等原生可播格式加载失败时自动回退转码
3. **HLS (m3u8)**: `hls.js` with content rewriting (relative `.ts` → absolute `convertFileSrc` URLs)
4. **Logging**: `env_logger` (backend), `invoke('log_message', ...)` (frontend)
5. **File selection**: `invoke('plugin:dialog|open', { multiple, filters })`
6. **State persistence**: `localStorage` (key: `aplayer_cache`) + optional file cache (`aplayer_cache.json` in appData)
7. **Settings**: `localStorage` under `aplayer_settings` key
8. **Fullscreen**: `getCurrentWindow().setFullscreen(bool)`
9. **Window resize**: `win.setSize(new PhysicalSize(w, h))` with `isResizingWindow` guard to prevent resize loops
10. **Crop transform**: `CSS transform: scale() + translate()` with `transform-origin: 50% 50%`
11. **Drag-drop**: Tauri event listeners (`tauri://drag-drop`), recursive folder scanning via `plugin:fs|read_dir`

## Tauri v2 Gotchas

- `convertFileSrc` is in `window.__TAURI__.core` (not `.asset`)
- Path permissions use `core:path:default` (not `path:default`)
- `setSize` requires `new PhysicalSize(w, h)` from `window.__TAURI__.dpi`
- Asset protocol enabled, CSP disabled in `tauri.conf.json`
- `withGlobalTauri: true` (access Tauri APIs via `window.__TAURI__`)

## Changelog

After making changes, summarize the modification and append it to `CHANGELOG.md` in the project root.

## Supported Formats

**原生播放**（WebView2 直接解码）: mp4, m4v, webm, ogg, ogv, mov

**ffmpeg 转码播放**（MSE 流式，见 `src/player/transcode.js` + `src-tauri/src/media.rs`）:
avi, mkv, wmv, flv, ts, mts, m2ts, mpeg, mpg, vob, 3gp, 3g2, rm, rmvb, asf,
f4v, divx, dv, mxf, wtv, m2v, m1v, mp2, m4b, qt, amv, ivf, bik, nsv, ogm 等

**HLS**: m3u8（hls.js）

> 背景：WebView2 (Chromium) 内置 ffmpeg 仅含 Web 容器解封装器，无法解封装
> Matroska/AVI/ASF/FLV 等容器。非 Web 格式经后端 ffmpeg 转码为分片 fMP4 流
> （libx264+AAC），前端通过 Media Source Extensions 播放。ffmpeg 位于
> `src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe`（sidecar，随应用打包），
> 也可通过 `APLAYER_FFMPEG` 环境变量或系统 PATH 提供。

### 媒体服务 API（本地 127.0.0.1，启动时随机端口）
- `GET /probe?path=<file>` → `{ duration, has_video, has_audio, video_codec, audio_codec, pix_fmt, width, height }`
- `GET /stream?path=<file>&start=<sec>` → 分片 fMP4 字节流（可从任意时间点起播）
- `GET /health` → `{"ok":true}`

## Keyboard Shortcuts

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| Space | Play/Pause | M | Toggle mute |
| ←/→ | Seek (configurable, default ±5s) | F | Toggle fullscreen |
| ↑/↓ | Volume ±10 | H | Hide/show controls |
| P | Toggle playlist | C | Toggle crop mode |

UI text is Chinese (`lang="zh-CN"`).
