# 变更记录 (Changelog)

## [未发布]

### 修复

#### 转码播放加载失败（avi/mkv 报"加载出错"）
- **问题根因**：`media_server_status` 命令返回的 serde 字段为 snake_case（`base_url`），
  前端却按 camelCase（`status.baseUrl`）读取，得到 `undefined`，
  使 `/probe` 请求打到 `undefined/probe?...` 导致加载必然失败
- 修复 `App.jsx` / `stores/index.js` 中字段读取：`status.base_url || status.baseUrl`（兼容两种命名）
- `TranscodePlayer.attach()` 增加 baseUrl 合法性前置校验，缺失时给出明确错误信息
- 转码播放错误（onError）现在会显示在视频标题栏（`播放出错: ...`），不再仅写日志
- 端到端验证：日文文件名 AVI（人妻中出しパンティーストッキング.avi）与
  1080p MKV（IPZ-456.mkv）实测 /probe、/stream（含 seek 到 600s）均输出合法 fMP4

### 新增

#### 全格式播放支持（avi/mkv/wmv/flv/ts 等）
- **问题根因**：Tauri 在 Windows 上使用 WebView2（Chromium）渲染，其内置 ffmpeg 为
  精简构建，仅包含 Web 容器解封装器（MP4/MOV/WebM/Ogg/HLS），不包含 Matroska/AVI/
  ASF/FLV 等容器的解封装器，因此 `.mkv`/`.avi`/`.wmv`/`.flv` 等文件即使编码
  （H.264/AAC）可解码也会报 `MEDIA_ERR_SRC_NOT_SUPPORTED` 无法播放
- **解决方案**：引入 ffmpeg 转码流式播放管线
  - Rust 后端新增 `media` 模块（`src-tauri/src/media.rs`）：
    - 自动定位 ffmpeg（sidecar `binaries/ffmpeg-<triple>.exe` / `APLAYER_FFMPEG` 环境变量 / 系统 PATH）
    - `ffmpeg -i` 媒体探测（时长、音视频编码、分辨率、像素格式）
    - 本地 HTTP 媒体服务（127.0.0.1，随机端口）：
      - `GET /probe?path=...` 返回媒体信息 JSON
      - `GET /stream?path=...&start=SEC` 输出分片 fMP4 流
        （libx264 + AAC，`frag_keyframe+empty_moov+default_base_moof`，每 2 秒关键帧）
  - 前端新增 `src/player/transcode.js`（MSE 转码播放器）：
    - 解析 fMP4 box 结构（moov/avcC、mdhd、moof/tfdt）得到精确 codec 字符串
      与时间戳基准，自适应 ffmpeg 输出时间戳的两种行为
    - Media Source Extensions 增量追加播放，保留原有全部播放控制/裁剪聚焦能力
    - seek 到未缓冲区域时自动从目标时间重新拉流转码流
    - 自动修剪已播放缓冲区（保留 60 秒），防止长时间播放内存增长
  - 播放路由：
    - m3u8 → HLS.js（原有逻辑不变）
    - mp4/m4v/webm/ogg/ogv/mov → 原生 `<video>` 加载，失败时自动回退 ffmpeg 转码
    - avi/mkv/wmv/flv/ts/mpeg/vob/3gp/rmvb/asf 等 → 直接走 ffmpeg 转码流
- 文件对话框/文件夹扫描/播放列表扩展名大幅扩充（新增 ts/mts/m2ts/mpeg/mpg/vob/
  3gp/3g2/rm/rmvb/asf/f4v/divx/dv/mxf/wtv/m4v/ogv 等 40+ 种格式）
- `ffmpeg` sidecar 纳入打包配置（`tauri.conf.json` → `bundle.externalBin`）
- 新增 Tauri 命令：`media_server_status`（转码服务状态）、`probe_media`（媒体探测）

### 测试
- 新增 Rust 测试：ffmpeg 探测输出解析、URL 解析、转码参数构造、
  以及端到端冒烟测试（生成 AVI/MKV 测试文件 → 探测 → 流式转码输出验证 fMP4 结构）
- 新增前端测试 `src/__tests__/transcode.test.js`（19 个用例）：格式路由、
  fMP4 box 解析（avcC/mdhd/tfdt）、timestampOffset 计算、MIME 构造
- 测试总数：Rust 8 个 + 前端 50 个

### 新增
- 支持文件夹拖放：拖放文件夹时自动递归扫描视频文件
- 新增"打开文件夹"功能：通过文件夹选择对话框批量导入视频

### 修复

#### 框选聚焦选区与播放器区域不契合
- 修复 `applyCropTransform` 中 CSS 变换计算使用原始 wrapper 中心而非当前 wrapper 中心的问题
- 窗口 resize 后 `transform-origin: 50% 50%` 指向当前元素中心，但 translate 偏移基于原始 wrapper 中心计算，导致选区与播放器区域不对齐
- 修复方案：将选区先转换为视频相对坐标 (0-1)，再映射到当前 wrapper 坐标系下计算 scale 和 translate
  - 1. 计算原始视频显示位置：`origVbX = (origW - origVbW) / 2`
  - 2. 选区转视频相对坐标：`relX = (sel.x - origVbX) / origVbW`
  - 3. 映射到当前 wrapper：`curSelX = vb.x + relX * vb.w`
  - 4. scale = `min(W / curSelW, H / curSelH)`
  - 5. translate = `(W/2 - curSelCx) * scale`

#### 框选聚焦 (Crop Focus) 变换公式重构
- 重构变换模型，从左上角基准改为 wrapper 中心点基准
  - 归一化坐标以 wrapper 中心为基准：`x = (sel.x - W/2) / W`
  - 存储视频实际显示尺寸（vbW/vbH），用于精确计算 Vscale
- 修复 scale 计算逻辑
  - Sscale = min(origW/sel.w, origH/sel.h) — 选区填满 wrapper 所需缩放
  - Vscale = min(vb.w/origVbW, vb.h/origVbH) — 视频显示尺寸变化比例
  - scale = Sscale / Vscale — 最终缩放倍数
- 修复 translate 计算逻辑
  - 旧公式：`offset = -selTopLeft * S`（基于左上角，resize 后偏移错误）
  - 新公式：`translate = (center - selCenter) * scale / 2`（基于中心点对齐）
  - 除以 2 的原因：transform-origin 设为 50% 50%，偏移量相对于左上角减半
- 修复 Vscale 计算基准
  - 旧：基于 wrapper 尺寸变化比例（不准确，未考虑 object-fit: contain）
  - 新：基于视频实际显示尺寸变化比例（vb.w / origVbW）
- 移除 denormalizeSelection 函数，不再需要反归一化步骤
- 为关键算法函数添加完整 JSDoc 注释和逐行算法说明

#### 框选聚焦 (Crop Focus) 核心修复
- 修复 `<video>` 元素缺少 `id="videoPlayer"` 导致 CSS 样式未生效
  - 视频元素使用浏览器默认尺寸 (1280×720)，超出 wrapper 边界
  - 添加 `id="videoPlayer"` 使 `width: 100%`, `height: 100%`, `object-fit: contain` 生效
- 修复 `applyCropTransform` 变换公式，从中心点对齐改为对角点映射
  - 原公式：`offset = W/2 - selCenter * S`（中心点对齐，导致偏移错误）
  - 新公式：`offset = -selTopLeft * S`（对角点映射，选区左上角 → 变换后左上角）
- 修复 scale 计算基准，从视频内容尺寸改为 wrapper 尺寸
  - 原：`scale = min(vb.w/sel.w, vb.h/sel.h)`（基于视频内容，选择全部区域时 scale≠1）
  - 新：`scale = min(W/sel.w, H/sel.h)`（基于 wrapper，选择全部区域时 scale=1）
- 修复 `normalizeSelection` / `denormalizeSelection` 归一化基准
  - 归一化基于视频内容区域 (vb)，确保窗口 resize 后坐标正确恢复
  - 修复窗口 resize 后反归一化坐标错误导致的变换偏移问题
- 修复 `handleApplyCrop` 中重复调用 `applyCropTransform` 导致 transform 叠加
  - 移除首次直接调用，改为窗口 resize 后统一通过 `handleReapplyCrop` 应用
- 修复 `handleReapplyCrop` 中未清除旧 transform 导致变换叠加
  - 添加 `videoEl.style.transform = ''` 清除旧变换后再应用新变换
- 修复 `handleClearCrop` 中 `cropSelectionNorm` 未清除导致 resize 监听器误触发

#### 播放列表点击外部关闭
- 修复 `Playlist.jsx` 中缺少 `id="playlistSidebar"` 导致无法通过 `getElementById` 获取元素
- 修复 `setupClickOutsideListener` 中 `playlistBtn` 空值检查，避免 `TypeError` 导致 handler 静默失败

#### 自动隐藏工具栏
- 修复 `handleToggleControls` 函数，改为切换 `autoHide` 设置并立即生效
  - 开启自动隐藏：立即启动 1 秒延迟隐藏定时器
  - 关闭自动隐藏：立即显示工具栏并清除定时器
- 调整鼠标离开播放器区域后的自动隐藏延迟从 1 秒改为 10 秒

### 重构

#### SolidJS 前端迁移
- 将前端从 Vanilla JS 单文件 (`main.js` ~1500 行) 迁移到 SolidJS 组件化架构
- 新增文件结构：
  - `src/index.jsx` — SolidJS 入口点（替换 `main.js`）
  - `src/App.jsx` — 根组件，整合所有子组件和状态管理
  - `src/stores/index.js` — 全局状态管理（SolidJS `createStore`）
  - `src/components/Controls.jsx` — 播放控制栏组件
  - `src/components/Playlist.jsx` — 播放列表侧边栏组件
  - `src/components/Settings.jsx` — 设置弹窗组件
  - `src/components/CropOverlay.jsx` — 框选覆盖层组件
  - `src/components/VideoArea.jsx` — 视频播放区域组件
- 配置 `vite-plugin-solid` 支持 JSX 编译
- 保留所有现有功能：播放控制、播放列表、框选聚焦、设置面板、HLS 支持、缓存持久化

### 新增功能

#### 框选聚焦 (Crop Focus)
- 工具栏新增 ✂ 框选聚焦按钮，支持在视频上绘制选区矩形
- 选区支持拖拽移动和 8 个方向缩放手柄（nw/n/ne/w/e/sw/s/se）
- 应用选区后，视频通过 CSS transform (scale + translate) 放大选区内容以填满播放窗口
- 窗口自动调整尺寸以匹配选区宽高比（仅缩小，不放大）
- 应用选区后自动隐藏选区边框，右上角显示退出按钮 (✕)
- 鼠标离开视频区域 1 秒后自动隐藏工具栏
- 按 `C` 键快捷进入/退出框选模式

#### 设置面板 (Settings)
- 工具栏新增 ⚙ 设置按钮
- 快捷键设置：
  - 可配置向右快进幅度（5 秒 ~ 300 秒，默认 5 秒）
  - 可配置向左后退幅度（5 秒 ~ 300 秒，默认 5 秒）
- 缓存设置：
  - 可切换是否将播放缓存写入本地文件（`aplayer_cache.json`，位于 appData 目录）
  - 开启后，关闭播放器时自动保存播放记录到文件，下次启动时自动恢复
- 设置持久化到 localStorage

### 修复

#### 框选聚焦黑屏问题
- 修复 `getVideoBounds()` 在视频已有 CSS transform 时返回错误边界的问题
  - 原方法直接使用 `getBoundingClientRect()`，在有 transform 时返回的是变换后的边界框
  - 修复后临时移除 transform 获取真实布局边界，再恢复 transform

### 变更

#### 权限配置
- `capabilities/default.json` 新增权限：
  - `fs:allow-write-file` — 写入缓存文件
  - `fs:allow-app-write` — 写入 appData 目录
  - `core:path:default` — 获取 appData 路径

#### 快捷键
- ← / → 键的 seek 步长从硬编码 5 秒改为可配置（读取 `settings.seekBackwardStep` / `settings.seekForwardStep`）

#### 缓存机制
- `saveAllCache()` 在 `cacheToFile` 开启时额外写入本地文件
- `restoreCache()` 在 `cacheToFile` 开启时优先从文件加载缓存，回退到 localStorage
- `beforeunload` 事件在 `cacheToFile` 开启时异步写入缓存文件

### 代码质量

#### 移除调试日志
- 移除 `App.jsx` 中 2 处 `console.log` 调试日志
  - `onMount` 中的初始尺寸和 crop 状态 debug 块
  - `handleCropMouseUp` 中的 cropSelection 日志
- 移除 `stores/index.js` 中 6 处 `console.log` 调试日志
  - `saveCurrentState` 中的状态日志
  - `applyRestoredCache` 中的 4 条恢复日志
  - `adjustWindowForCrop` 中的 3 条 crop 日志
  - `applyCropTransform` 中的详细变换参数日志

#### 修复功能缺陷
- 修复 `handleToggleControls` 闭包过期 bug
  - 先计算 `newAutoHide = !settingsState.autoHide` 再 setState
  - 避免读取到 setState 前的旧值导致逻辑反转
- 添加 `handleApplyCrop` 空值守卫
  - 在访问 `videoWrapperEl.getBoundingClientRect()` 前检查 `videoEl` 和 `videoWrapperEl` 非空
  - 防止 DOM 未就绪时抛出 TypeError
- 修复 `videoStates` 重新赋值破坏响应式
  - 改用 `Object.keys().forEach(delete)` + `Object.assign()` 原地修改
  - 避免闭包捕获旧引用导致状态不同步

#### 跨平台兼容性
- 修复 HLS m3u8 路径分隔符硬编码问题（`App.jsx` 和 `stores/index.js`）
  - 旧：`filePath.lastIndexOf('\\')` 仅支持 Windows
  - 新：`const sep = filePath.includes('\\') ? '\\' : '/'` 跨平台兼容

#### 代码清理
- 删除 `App.jsx` 中重复的 `// 功能:` 注释
- 将 `loadSettings` 中的空 `catch {}` 改为带 warn 日志的 catch 块
- 删除遗留的 `styles.css` 文件（已迁移到 `styles.less`）

### 技术细节

#### 坐标系统
- 选区坐标使用相对于 wrapper 中心的归一化坐标（0-1 比例）存储
- `normalizeSelection()`: 将像素坐标转换为相对于 wrapper 中心的归一化坐标，同时记录视频实际显示尺寸
- `getVideoBounds()`: 计算视频实际内容在 wrapper 中的位置（考虑 object-fit: contain 产生的 letterbox）
- 窗口 resize 后无需反归一化，直接使用原始归一化坐标和存储的原始尺寸恢复选区

#### 变换算法
- `applyCropTransform()`: 以 wrapper 中心为基准的 CSS transform 计算
  - transform-origin: 50% 50%（元素中心）
  - scale = Sscale / Vscale，其中 Sscale 为选区缩放比，Vscale 为视频显示尺寸变化比
  - translate = (center - selCenter) * scale / 2，将选区中心对齐到 wrapper 中心

#### 窗口尺寸调整
- 使用 Tauri v2 `PhysicalSize` 构造函数：`win.setSize(new PhysicalSize(w, h))`
- `isResizingWindow` 标志防止 setSize 触发的 resize 事件导致循环
- `computeShrunkSize()` 计算保持目标宽高比下的最大缩小尺寸

---

## 2026-03-29

### Added - 播放列表点击外部关闭
- 点击播放器范围内播放列表以外的区域，播放列表自动关闭
- 在 `document.addEventListener('click')` 中添加判断逻辑

### Added - 倍速播放缓存
- 倍速播放设置加入用户缓存
- `allowedStateProps` 添加 `playbackRate` 属性
- `setPlaybackSpeed()` 保存倍速到缓存
- `loadVideo()` 恢复倍速缓存
- 切换视频后倍速设置自动恢复

### Added - m3u8 (HLS) 播放支持
- 支持 m3u8 流媒体格式播放
- 安装 `hls.js` 依赖
- 文件对话框和拖拽支持 m3u8 格式
- 使用内容重写方式处理本地 m3u8 文件：
  1. fetch 获取 m3u8 文件内容
  2. 正则替换 .ts 相对路径为绝对 asset URL
  3. 创建 Blob URL 给 HLS.js 使用

### Fixed - m3u8 播放
- 修复本地 m3u8 文件无法播放的问题
- HLS.js 默认使用相对路径加载 .ts 分片，Tauri asset protocol 无法解析
- 解决方案：预处理 m3u8 内容，将相对路径转换为绝对 asset URL

### 测试更新
- 添加 playbackRate 缓存测试用例
- 添加视频格式支持测试用例（包含 m3u8）
- 测试总数：27 个

---

## 2026-03-26

### Fixed - 文件夹读取
- 修复拖入文件夹无法读取视频文件的问题
- `plugin:fs|read_dir` 返回结构为 `{ name, isFile, isDirectory }`，非 `{ path, children }`
- 改为使用 `entry.name` 和 `entry.isFile` 判断，手动拼接完整路径
- 实现递归遍历子目录功能

### Fixed - 进度缓存恢复
- 修复切换视频后进度缓存无法恢复的问题
- 问题根因：`setVolume()` 调用 `saveCurrentState()` 时，`video.currentTime` 还未从缓存恢复
- 解决方案：将 `saveCurrentState` 重构为支持对象参数，只更新指定属性

### Changed - saveCurrentState 重构
- 支持传入对象参数 `{ currentTime: value, volume: value }`
- 只更新传入的属性，不影响其他属性
- 未传参时更新所有属性（保持向后兼容）
- 添加 `allowedStateProps` 配置，便于扩展新属性

### 调用点修改
| 位置 | 修改内容 |
|------|----------|
| `setVolume()` | 只更新 `volume` 属性 |
| `updateProgress()` | 只更新 `currentTime` 属性 |
| `seekVideo()` | 只更新 `currentTime` 属性 |
| `stopVideo()` | 只更新 `currentTime: 0` |
| `toggleMute()` | 只更新 `volume` 属性 |
| 键盘左右键 | 只更新 `currentTime` 属性 |

### Added - 测试框架
- 引入 Vitest 测试框架
- 创建缓存系统测试用例（12 个）
- 创建文件夹读取测试用例（10 个）
- 测试命令：`npm run test` / `npm run test:run`

### 调试日志
- 添加详细的 `[DEBUG]` 日志用于排查问题
- 覆盖：`readFolderRecursive`、`processDroppedPaths`、`loadedmetadata`、`saveCurrentState`

---

## 2026-03-22

### Fixed
- 修复 `convertFileSrc` 引用错误：`window.__TAURI__.asset` 不存在导致 `Cannot destructure property 'convertFileSrc'` 错误
- 修复视频加载时 WebView2 崩溃：`TryFromIntError` panic，由 fetch + blob 方式与 asset protocol 冲突导致

### Changed
- 将 `convertFileSrc` 从 `window.__TAURI__.asset` 移至 `window.__TAURI__.core`（适配 Tauri v2 API）
- 简化视频加载逻辑，去掉 fetch + blob 中间层，直接使用 asset URL，由 WebView2 原生处理视频加载

---

### UI 优化
- 全新现代化界面设计：渐变工具栏、紫色主题色 (#6366f1)
- 按钮添加 hover/active 动画效果
- 进度条 hover 时变粗，缩略图发光效果
- 音量条 hover 展开动画
- 毛玻璃模糊遮罩

### Fixed
- 修复音量条滑块垂直错位问题，添加 `align-self: center`
- 修复倍速菜单弹窗定位偏移问题，将菜单移入按钮内部

### Added
- 隐藏/显示工具栏功能：👁 按钮或快捷键 `H`
- 倍速播放功能：支持 0.5x / 0.75x / 1x / 1.25x / 1.5x / 2x
- 播放列表侧边栏：📑 按钮或快捷键 `P`
- 播放列表支持多文件拖拽添加
- 播放列表支持多文件选择添加
- 播放列表项可点击切换、删除、清空
- 视频播放结束自动播放下一个
- 快捷键 `P` 切换播放列表

---

### Added - 构建工具
- 引入 Vite 作为前端构建工具
- 引入 Less 作为 CSS 预处理器
- 添加 `package.json` 项目配置
- 添加 `vite.config.js` 构建配置

### Changed - 构建流程
- 前端样式从 `styles.css` 迁移至 `styles.less`，使用嵌套语法
- CSS 变量 (`:root { --var }`) 替换为 Less 变量 (`@variable`)
- 添加 Less Mixin 简化重复样式代码
- `tauri.conf.json` 更新构建路径：`frontendDist` → `../src-tauri/dist`
- `index.html` 移除直接 CSS 引用，改为 JS 模块导入 `import './styles.less'`

### 开发命令变更
- 开发模式：`npm run tauri:dev`（同时启动 Vite + Tauri）
- 生产构建：`npm run tauri:build`
- 前端调试：`npm run dev`
