# 变更记录 (Changelog)

## [未发布]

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

### 技术细节

#### 坐标系统
- 选区坐标使用归一化坐标（0-1 百分比）存储，避免窗口 resize 后坐标失效
- `normalizeSelection()` / `denormalizeSelection()` 在 wrapper 坐标和视频内容百分比坐标间转换
- `getVideoBounds()` 计算视频实际内容在 wrapper 中的位置（考虑 object-fit: contain 产生的 letterbox）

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
