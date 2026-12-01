import { createStore, produce } from 'solid-js/store';
import Hls from 'hls.js';
import {
    ALL_VIDEO_EXTENSIONS,
    ALL_VIDEO_EXTENSION_LIST,
    isNativelyPlayable,
    isHlsPath,
    startTranscodedPlayback,
    stopTranscodedPlayback,
} from '../player/transcode';
import { buildDisplayTransform, buildDisplayFilter } from '../player/display';

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { getCurrentWindow } = window.__TAURI__.window;
const { PhysicalSize } = window.__TAURI__.dpi;

const CACHE_KEY = 'aplayer_cache';
const SETTINGS_KEY = 'aplayer_settings';
const CACHE_FILE = 'aplayer_cache.json';
const SAVE_THROTTLE_MS = 1000;
// 视频文件扩展名过滤（含 Web 容器与需 ffmpeg 转码的全部格式）
const VIDEO_EXTENSIONS = ALL_VIDEO_EXTENSIONS;
// 合法的声道模式枚举（对应后端 ChannelMode 查询串）
const CHANNEL_MODES = ['orig', 'stereo', 'mono', 'left', 'right'];

let lastSaveTime = 0;

// 最近一次画面变换所用的容器引用（clearCrop 等无容器入口复用）
let videoWrapperRef = null;

// 状态说明: 播放器状态 - 播放/暂停、播放进度、音量、静音、播放速度、视频标题、加载状态
const [playerState, setPlayerState] = createStore({
    isPlaying: false,      // 状态说明: 当前是否正在播放
    currentTime: 0,       // 状态说明: 当前播放时间（秒）
    duration: 0,          // 状态说明: 视频总时长（秒）
    volume: 100,          // 状态说明: 音量值（0-100）
    isMuted: false,       // 状态说明: 是否静音
    playbackRate: 1,      // 状态说明: 播放速度倍数
    videoTitle: '未加载视频', // 状态说明: 当前视频标题
    isLoading: false,      // 状态说明: 是否正在加载视频
    hasVideo: false,       // 状态说明: 是否有视频已加载
    fps: 0                // 状态说明: 当前视频帧率（逐帧步进用，0=未知）
});

// 状态说明: 播放列表状态 - 视频列表、当前索引、侧边栏是否展开
const [playlistState, setPlaylistState] = createStore({
    items: [],             // 状态说明: 播放列表中的视频项数组
    currentIndex: -1,     // 状态说明: 当前播放的视频索引
    isOpen: false         // 状态说明: 播放列表侧边栏是否展开
});

// 状态说明: 设置状态 - 快进快退步长、缓存开关、直通/硬解、截图与字幕默认项
const [settingsState, setSettingsState] = createStore({
    seekForwardStep: 5,   // 状态说明: 右方向键快进秒数
    seekBackwardStep: 5, // 状态说明: 左方向键后退秒数
    cacheToFile: false,   // 状态说明: 是否将播放记录保存到文件
    autoHide: false,      // 状态说明: 是否启用鼠标移出自动隐藏控制栏（眼按钮开关）
    hwAccel: true,        // 状态说明: ffmpeg 硬件解码加速开关
    videoCopy: true,      // 状态说明: h264 视频流直通（不重编码）开关
    rememberProgress: true, // 状态说明: 记住并恢复播放进度
    channelMode: 'stereo', // 状态说明: 声道模式 orig/stereo/mono/left/right
    hoverPreview: true,   // 状态说明: 进度条悬停缩略图预览
    screenshotFormat: 'png', // 状态说明: 截图格式 png/jpeg
    shotWithSubtitle: true,  // 状态说明: 截图包含当前字幕
    shotClipboard: false,    // 状态说明: 截图后复制到剪贴板
    subtitleFontSize: 22     // 状态说明: 字幕字号（px）
});

// 状态说明: 裁剪状态 - 裁剪模式、是否已应用、当前选区、归一化选区、变换参数
const [cropState, setCropState] = createStore({
    mode: false,           // 状态说明: 是否处于裁剪框选模式
    applied: false,       // 状态说明: 裁剪是否已应用（窗口已调整）
    selection: null,      // 状态说明: 当前裁剪选区（像素坐标）
    selectionNorm: null,  // 状态说明: 归一化选区（0-1比例，用于窗口调整后恢复）
    transform: null       // 状态说明: 裁剪 CSS 变换参数 { tx, ty, scale }
});

// 状态说明: 画面显示状态 - 旋转/镜像/宽高比/亮度对比度饱和度
const [displayState, setDisplayState] = createStore({
    rotation: 0,          // 状态说明: 旋转角度（0/90/180/270）
    mirrorH: false,       // 状态说明: 水平镜像
    mirrorV: false,       // 状态说明: 垂直镜像
    aspect: 'contain',    // 状态说明: 宽高比 contain=原始比例 | fill=铺满窗口
    brightness: 100,      // 状态说明: 亮度百分比（100=原样）
    contrast: 100,        // 状态说明: 对比度百分比
    saturation: 100       // 状态说明: 饱和度百分比
});

// 状态说明: 字幕状态 - 内嵌轨/外挂文件/解析结果/同步偏移/显示开关
const [subtitleState, setSubtitleState] = createStore({
    tracks: [],           // 状态说明: 内嵌字幕轨 [{ index, codec, lang, text }]
    selected: null,       // 状态说明: 选定内嵌轨全局流索引（null=关闭内嵌）
    external: null,       // 状态说明: 外挂字幕 { path, name }
    cues: [],             // 状态说明: 解析后的 cue 列表 [{ start, end, text }]
    offset: 0,            // 状态说明: 同步偏移秒数（>0 字幕提前）
    visible: true         // 状态说明: 字幕显示开关
});

// 状态说明: 音轨状态 - 音轨列表与选定项（全局流索引）
const [audioState, setAudioState] = createStore({
    tracks: [],           // 状态说明: 音轨 [{ index, codec, channels, lang }]
    selected: null        // 状态说明: 选定音轨（null=默认第一条）
});

// 状态说明: AB 循环 - A/B 点与启用状态
const [abState, setAbState] = createStore({
    a: null,              // 状态说明: A 点秒数
    b: null,              // 状态说明: B 点秒数
    active: false         // 状态说明: 是否启用 AB 循环
});

// 状态说明: UI状态 - 速度菜单展开状态、全屏状态
const [uiState, setUiState] = createStore({
    speedMenuOpen: false, // 状态说明: 速度选择菜单是否展开
    isFullscreen: false   // 状态说明: 是否处于全屏模式
});

let videoStates = {};

// 功能: 获取videoStates引用（用于外部直接读写）
function getVideoStates() {
    return videoStates;
}

// 功能: 清空videoStates（用于清空播放列表时）
function clearVideoStates() {
    videoStates = {};
}

// 功能: 从localStorage加载播放记录缓存
function loadCache() {
    try {
        const data = localStorage.getItem(CACHE_KEY);
        return data ? JSON.parse(data) : null;
    } catch {
        return null;
    }
}

// 功能: 保存播放记录缓存到localStorage
function saveCache(data) {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch (err) {
        console.error('保存缓存失败:', err);
    }
}

// 功能: 从应用数据目录加载缓存文件（当cacheToFile开启时使用）
async function loadCacheFromFile() {
    try {
        const { appDataDir } = window.__TAURI__.path;
        const { readTextFile, writeTextFile, exists } = window.__TAURI__.fs;
        const appDir = await appDataDir();
        const cachePath = appDir + CACHE_FILE;
        const fileExists = await exists(cachePath);
        if (fileExists) {
            const content = await readTextFile(cachePath);
            return JSON.parse(content);
        }
    } catch (err) {
        console.error('从文件加载缓存失败:', err);
    }
    return null;
}

// 功能: 将播放记录缓存保存到应用数据目录文件
async function saveCacheToFile(data) {
    try {
        const { appDataDir } = window.__TAURI__.path;
        const { writeTextFile } = window.__TAURI__.fs;
        const appDir = await appDataDir();
        const cachePath = appDir + CACHE_FILE;
        await writeTextFile(cachePath, JSON.stringify(data));
    } catch (err) {
        console.error('保存缓存到文件失败:', err);
    }
}

// 功能: 数值钳制（无效/缺失时取默认值）
function clampNum(value, min, max, fallback) {
    const n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

// 功能: 从localStorage加载用户设置（快进快退步长、直通/硬解、截图与字幕默认项等）
// 返回 true 表示成功应用了持久化设置
function loadSettings() {
    try {
        const data = localStorage.getItem(SETTINGS_KEY);
        if (!data) return false;
        const parsed = JSON.parse(data);
        setSettingsState('seekForwardStep', clampNum(parsed.seekForwardStep, 5, 300, 5));
        setSettingsState('seekBackwardStep', clampNum(parsed.seekBackwardStep, 5, 300, 5));
        setSettingsState('cacheToFile', !!parsed.cacheToFile);
        setSettingsState('autoHide', !!parsed.autoHide);
        setSettingsState('hwAccel', parsed.hwAccel !== false);
        setSettingsState('videoCopy', parsed.videoCopy !== false);
        setSettingsState('rememberProgress', parsed.rememberProgress !== false);
        setSettingsState(
            'channelMode',
            CHANNEL_MODES.includes(parsed.channelMode) ? parsed.channelMode : 'stereo'
        );
        setSettingsState('hoverPreview', parsed.hoverPreview !== false);
        setSettingsState('screenshotFormat', parsed.screenshotFormat === 'jpeg' ? 'jpeg' : 'png');
        setSettingsState('shotWithSubtitle', parsed.shotWithSubtitle !== false);
        setSettingsState('shotClipboard', !!parsed.shotClipboard);
        setSettingsState('subtitleFontSize', clampNum(parsed.subtitleFontSize, 14, 48, 22));
        return true;
    } catch (err) {
        console.warn('加载设置失败:', err);
        return false;
    }
}

// 功能: 保存用户设置到localStorage
function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settingsState));
    } catch (err) {
        console.error('保存设置失败:', err);
    }
}

// 功能: 节流保存函数，避免频繁写入存储（默认1秒间隔）
function throttleSave(saveFn) {
    const now = Date.now();
    if (now - lastSaveTime >= SAVE_THROTTLE_MS) {
        lastSaveTime = now;
        saveFn();
    }
}

// 功能: 打开文件选择对话框（Tauri dialog插件封装）
async function open(options) {
    return await invoke('plugin:dialog|open', { options });
}

// 功能: 格式化时间显示（秒->HH:MM:SS或MM:SS）
function formatTime(seconds) {
    if (isNaN(seconds)) return '00:00';
    
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    
    if (hrs > 0) {
        return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

/**
 * 根据目标宽高比计算缩放后的窗口尺寸（用于裁剪后窗口适配）
 *
 * 保持目标宽高比不变，将窗口缩小到最大可能的尺寸（仅缩小不放大），
 *
 * @param {number} currentW - 当前窗口宽度
 * @param {number} currentH - 当前窗口高度
 * @param {number} targetRatio - 目标宽高比（选区宽度/高度）
 * @returns {Object} 新的窗口尺寸 { w, h }
 */
function computeShrunkSize(currentW, currentH, targetRatio) {
    const currentRatio = currentW / currentH;
    let newW, newH;
    if (targetRatio < currentRatio) {
        newH = currentH;
        newW = Math.round(currentH * targetRatio);
    } else {
        newW = currentW;
        newH = Math.round(currentW / targetRatio);
    }
    return { w: newW, h: newH };
}

/**
 * 计算视频在容器内的实际显示区域（考虑 object-fit: contain）
 *
 * 视频使用 object-fit: contain 时，会保持宽高比完整显示在容器内，
 * 可能产生 letterbox（黑边）。本函数计算视频内容在容器中的实际像素位置和尺寸。
 *
 * @param {HTMLVideoElement} videoEl - 视频元素
 * @param {HTMLElement} videoWrapperEl - 视频容器元素
 * @returns {Object} 视频实际显示区域 { x, y, w, h }，单位为像素
 */
function getVideoBounds(videoEl, videoWrapperEl) {
    const wrapperRect = videoWrapperEl.getBoundingClientRect();

    const intrinsicW = videoEl.videoWidth || 0;
    const intrinsicH = videoEl.videoHeight || 0;

    let containedW = 0, containedH = 0, offsetX = 0, offsetY = 0;
    if (intrinsicW > 0 && intrinsicH > 0) {
        // object-fit: contain 缩放比例：取容器与视频宽高比中较小的值
        const scale = Math.min(wrapperRect.width / intrinsicW, wrapperRect.height / intrinsicH);
        containedW = intrinsicW * scale;
        containedH = intrinsicH * scale;
        // 居中偏移
        offsetX = (wrapperRect.width - containedW) / 2;
        offsetY = (wrapperRect.height - containedH) / 2;
    }

    return {
        x: offsetX,
        y: offsetY,
        w: containedW,
        h: containedH
    };
}

/**
 * 将像素坐标的选区转换为相对于 wrapper 中心的归一化坐标（0-1比例）
 *
 * 选区坐标以 wrapper 中心为基准，窗口 resize 后可通过原始 wrapper 尺寸恢复像素坐标。
 * 同时记录视频实际显示尺寸（vbW/vbH），用于计算 Vscale。
 *
 * @param {Object} sel - 选区像素坐标 { x, y, w, h }
 * @param {DOMRect} wrapperRect - 视频容器的 getBoundingClientRect()
 * @param {Object} videoBounds - 视频在容器中的实际显示区域 { x, y, w, h }
 * @returns {Object|null} 归一化坐标 { x, y, w, h, vbW, vbH }，视频无效时返回 null
 */
function normalizeSelection(sel, wrapperRect, videoBounds) {
    const W = wrapperRect.width, H = wrapperRect.height;
    return {
        // 选区左上角相对于 wrapper 中心的归一化偏移
        x: (sel.x - W / 2) / W,
        y: (sel.y - H / 2) / H,
        // 选区宽高相对于 wrapper 的比例
        w: sel.w / W,
        h: sel.h / H,
        // 视频实际显示尺寸，用于计算 Vscale
        vbW: videoBounds.w,
        vbH: videoBounds.h
    };
}

// 功能: 限制选区在容器范围内，确保选区不超出容器边界（最小20x20像素）
function constrainSelection(sel, wrapperRect) {
    const W = wrapperRect.width;
    const H = wrapperRect.height;
    
    return {
        x: Math.max(0, Math.min(sel.x, W - 20)),
        y: Math.max(0, Math.min(sel.y, H - 20)),
        w: Math.max(20, Math.min(sel.w, W - sel.x)),
        h: Math.max(20, Math.min(sel.h, H - sel.y))
    };
}

// 功能: 获取鼠标相对于容器左上角的像素坐标
function getMousePos(e, wrapperRect) {
    return {
        x: e.clientX - wrapperRect.left,
        y: e.clientY - wrapperRect.top
    };
}

// 功能: 递归扫描文件夹，返回所有视频文件路径
async function scanFolder(dirPath) {
    const { readDir } = window.__TAURI__.fs;
    const videoFiles = [];

    async function scan(currentPath) {
        try {
            const entries = await readDir(currentPath, { recursive: false });
            for (const entry of entries) {
                const sep = currentPath.includes('\\') ? '\\' : '/';
                const fullPath = currentPath + sep + entry.name;
                if (entry.isDirectory) {
                    await scan(fullPath);
                } else if (entry.isFile && VIDEO_EXTENSIONS.test(entry.name)) {
                    videoFiles.push(fullPath);
                }
            }
        } catch (err) {
            await invoke('log_message', { level: 'error', message: `扫描文件夹错误: ${currentPath} - ${err}` });
        }
    }

    await scan(dirPath);
    return videoFiles;
}

// 功能: 将文件添加到播放列表（去重后追加）
function addToPlaylist(files) {
    files.forEach(filePath => {
        const name = filePath.split(/[\\/]/).pop();
        if (!playlistState.items.some(item => item.path === filePath)) {
            setPlaylistState('items', prev => [...prev, { path: filePath, name }]);
        }
    });
    throttleSave(() => saveAllCache());
}

// 功能: 从播放列表移除指定索引的视频项，并处理当前播放项的切换
function removeFromPlaylist(index) {
    const removedPath = playlistState.items[index]?.path;
    if (removedPath) {
        delete videoStates[removedPath];
    }
    
    const newItems = [...playlistState.items];
    newItems.splice(index, 1);
    setPlaylistState('items', newItems);
    
    if (playlistState.currentIndex === index) {
        if (newItems.length > 0) {
            const newIndex = Math.min(index, newItems.length - 1);
            setPlaylistState('currentIndex', newIndex);
            loadVideo(newItems[newIndex].path);
        } else {
            setPlaylistState('currentIndex', -1);
            setPlayerState('videoTitle', '未加载视频');
            setPlayerState('hasVideo', false);
        }
    } else if (playlistState.currentIndex > index) {
        setPlaylistState('currentIndex', prev => prev - 1);
    }
    saveAllCache();
}

// 功能: 清空播放列表并重置播放器状态
function clearPlaylist(videoEl) {
    setPlaylistState('items', []);
    setPlaylistState('currentIndex', -1);
    clearVideoStates();
    stopTranscodedPlayback();
    if (videoEl) {
        videoEl.src = '';
    }
    setPlayerState('videoTitle', '未加载视频');
    setPlayerState('hasVideo', false);
    saveAllCache();
}

// 功能: 保存当前视频的播放状态（音量、速度、进度等）到内存
function saveCurrentState(currentPath, updates = null) {
    if (!currentPath) return;
    
    const path = currentPath;
    
    if (!videoStates[path]) {
        videoStates[path] = {};
    }
    
    if (updates) {
        for (const [key, value] of Object.entries(updates)) {
            videoStates[path][key] = value;
        }
    }
}

// 功能: 保存所有播放列表和视频状态到缓存（localStorage和可选的文件）
function saveAllCache() {
    const cacheData = {
        playlist: playlistState.items,
        currentIndex: playlistState.currentIndex,
        videoStates
    };
    saveCache(cacheData);
    if (settingsState.cacheToFile) {
        saveCacheToFile(cacheData);
    }
}

// 功能: 应用启动时恢复缓存的播放列表和视频状态
function restoreCache(loadVideoFn) {
    let cache = null;
    if (settingsState.cacheToFile) {
        loadCacheFromFile().then(fileCache => {
            if (fileCache) {
                cache = fileCache;
                applyRestoredCache(cache, loadVideoFn);
            } else {
                cache = loadCache();
                if (cache) applyRestoredCache(cache, loadVideoFn);
            }
        });
    } else {
        cache = loadCache();
        if (cache) applyRestoredCache(cache, loadVideoFn);
    }
}

// 功能: 将缓存数据应用到播放列表状态（内部函数，由restoreCache调用）
function applyRestoredCache(cache, loadVideoFn) {
    const restoredPlaylist = cache.playlist || [];
    Object.keys(videoStates).forEach(k => delete videoStates[k]);
    Object.assign(videoStates, cache.videoStates || {});
    setPlaylistState('items', restoredPlaylist);
    
    if (restoredPlaylist.length > 0 && cache.currentIndex >= 0) {
        const idx = Math.min(cache.currentIndex, restoredPlaylist.length - 1);
        setPlaylistState('currentIndex', idx);
        if (loadVideoFn) {
            loadVideoFn(restoredPlaylist[idx].path, true);
        }
    }
}

// 功能: 打开文件选择对话框并添加选中的视频到播放列表
async function openFile() {
    try {
        await invoke('log_message', { level: 'info', message: '打开文件对话框...' });
        
        const selected = await open({
            multiple: true,
            filters: [{
                name: 'Video',
                extensions: ALL_VIDEO_EXTENSION_LIST
            }]
        });
        
        await invoke('log_message', { level: 'info', message: `选择的文件: ${JSON.stringify(selected)}` });
        
        if (selected) {
            const files = Array.isArray(selected) ? selected : [selected];
            if (files.length > 0) {
                addToPlaylist(files);
                return playlistState.items.length - files.length;
            }
        }
        return -1;
    } catch (err) {
        await invoke('log_message', { level: 'error', message: `打开文件错误: ${err}` });
        console.error(`打开文件错误: ${err}`);
        return -1;
    }
}

// 功能: 加载指定路径的视频（处理HLS m3u8或普通视频格式）
async function loadVideo(filePath, videoEl, videoWrapperEl, restoreState = false) {
    try {
        if (cropState.mode || cropState.applied) {
            clearCrop(videoEl);
        }
        
        await invoke('log_message', { level: 'info', message: `开始加载视频: ${filePath}` });
        
        setPlayerState('videoTitle', '加载中...');
        setPlayerState('isLoading', true);
        
        const videoInfo = await invoke('get_video_path', { path: filePath });
        const assetUrl = convertFileSrc(filePath);
        await invoke('log_message', { level: 'info', message: `Asset URL: ${assetUrl}` });
        stopTranscodedPlayback();

        if (isHlsPath(filePath)) {
            if (Hls.isSupported()) {
                const sep = filePath.includes('\\') ? '\\' : '/';
                const dirPath = filePath.substring(0, filePath.lastIndexOf(sep));
                
                const response = await fetch(assetUrl);
                let m3u8Content = await response.text();
                
                m3u8Content = m3u8Content.replace(/^([^#\n][^\n]*\.ts)$/gm, (match) => {
                    const localPath = dirPath + sep + match.replace(/\//g, '\\');
                    const absoluteUrl = convertFileSrc(localPath);
                    console.log('[HLS] 转换路径:', match, '->', absoluteUrl);
                    return absoluteUrl;
                });
                
                const blob = new Blob([m3u8Content], { type: 'application/vnd.apple.mpegurl' });
                const blobUrl = URL.createObjectURL(blob);
                
                const hls = new Hls();
                hls.loadSource(blobUrl);
                hls.attachMedia(videoEl);
                
                hls.on(Hls.Events.ERROR, (event, data) => {
                    console.error('[HLS Error]', data);
                    invoke('log_message', { level: 'error', message: `HLS 错误: ${data.type} - ${data.details}` });
                });
                
                await invoke('log_message', { level: 'info', message: '使用 HLS.js 加载 m3u8' });
            } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
                videoEl.src = assetUrl;
                await invoke('log_message', { level: 'info', message: '使用原生支持加载 m3u8' });
            } else {
                console.error('浏览器不支持 m3u8 格式');
                return;
            }
        } else if (isNativelyPlayable(filePath)) {
            // Web 容器（mp4/webm/ogg/mov 等）原生播放
            videoEl.src = assetUrl;
        } else {
            // avi/mkv/wmv/flv/ts 等 WebView2 无法解封装的格式：
            // 通过后端 ffmpeg 转码为 fMP4 流，用 MSE 播放
            const status = await invoke('media_server_status');
            if (!status.available) {
                throw new Error(status.error || 'ffmpeg 转码服务不可用');
            }
            const state = videoStates[filePath];
            await startTranscodedPlayback(videoEl, filePath, {
                // Rust 端 serde 字段为 snake_case（base_url），兼容 camelCase 以防序列化策略变化
                baseUrl: status.base_url || status.baseUrl,
                startAt: state?.currentTime || 0,
                onError: (msg) => invoke('log_message', { level: 'error', message: `转码播放错误: ${msg}` }),
                onLog: (level, msg) => invoke('log_message', { level, message: `[转码] ${msg}` }),
            });
        }
        
        setPlayerState('videoTitle', videoInfo.name);
        setPlayerState('hasVideo', true);
        
        const state = videoStates[filePath];
        if (state) {
            if (state.volume !== undefined) {
                setVolume(state.volume, videoEl);
            }
            if (state.playbackRate !== undefined) {
                setPlaybackSpeed(state.playbackRate, videoEl);
            }
        }
        
    } catch (err) {
        await invoke('log_message', { level: 'error', message: `加载视频错误: ${err}` });
        console.error(`加载视频错误: ${err}`);
    } finally {
        setPlayerState('isLoading', false);
    }
}

// 功能: 播放列表中下一首（无参数时调用）
function playNext(loadVideoFn) {
    if (playlistState.currentIndex < playlistState.items.length - 1) {
        const newIndex = playlistState.currentIndex + 1;
        setPlaylistState('currentIndex', newIndex);
        if (loadVideoFn) {
            loadVideoFn(playlistState.items[newIndex].path);
        }
    }
}

// 功能: 播放列表中上一首
function playPrev(loadVideoFn) {
    if (playlistState.currentIndex > 0) {
        const newIndex = playlistState.currentIndex - 1;
        setPlaylistState('currentIndex', newIndex);
        if (loadVideoFn) {
            loadVideoFn(playlistState.items[newIndex].path);
        }
    }
}

// 功能: 切换视频播放/暂停状态
function togglePlayPause(videoEl) {
    if (videoEl && videoEl.src) {
        if (videoEl.paused) {
            videoEl.play();
            setPlayerState('isPlaying', true);
        } else {
            videoEl.pause();
            setPlayerState('isPlaying', false);
        }
    }
}

// 功能: 停止视频播放并重置到开头
function stopVideo(videoEl) {
    if (videoEl && videoEl.src) {
        videoEl.pause();
        videoEl.currentTime = 0;
        setPlayerState('currentTime', 0);
        setPlayerState('isPlaying', false);
        
        const currentPath = playlistState.items[playlistState.currentIndex]?.path;
        if (currentPath) {
            saveCurrentState(currentPath, { currentTime: 0 });
        }
        saveAllCache();
    }
}

// 功能: 切换静音状态
function toggleMute(videoEl) {
    if (videoEl) {
        if (videoEl.muted || videoEl.volume === 0) {
            videoEl.muted = false;
            videoEl.volume = playerState.volume / 100;
            setPlayerState('isMuted', false);
        } else {
            videoEl.muted = true;
            setPlayerState('isMuted', true);
        }
    }
}

// 功能: 设置音量并保存到当前视频状态
function setVolume(value, videoEl) {
    if (videoEl) {
        videoEl.volume = value / 100;
        videoEl.muted = value === 0;
        setPlayerState('volume', value);
        setPlayerState('isMuted', value === 0);
        
        const currentPath = playlistState.items[playlistState.currentIndex]?.path;
        if (currentPath) {
            saveCurrentState(currentPath, { volume: value });
        }
        throttleSave(() => saveAllCache());
    }
}

// 功能: 设置播放速度并保存到当前视频状态
function setPlaybackSpeed(speed, videoEl) {
    if (videoEl) {
        videoEl.playbackRate = speed;
        setPlayerState('playbackRate', speed);
        
        const currentPath = playlistState.items[playlistState.currentIndex]?.path;
        if (currentPath) {
            saveCurrentState(currentPath, { playbackRate: speed });
        }
        invoke('log_message', { level: 'info', message: `设置播放速度: ${speed}x` });
    }
}

// 功能: 切换全屏模式（Tauri窗口全屏）
async function toggleFullscreen() {
    try {
        const win = getCurrentWindow();
        const isFullscreen = await win.isFullscreen();
        
        if (isFullscreen) {
            await win.setFullscreen(false);
            setUiState('isFullscreen', false);
        } else {
            await win.setFullscreen(true);
            setUiState('isFullscreen', true);
        }
    } catch (err) {
        await invoke('log_message', { level: 'error', message: `全屏切换错误: ${err}` });
        console.error('全屏切换错误:', err);
    }
}

// 功能: 切换控制栏自动隐藏模式开关
function toggleControls() {
    setSettingsState('autoHide', prev => !prev);
}

// 功能: 根据裁剪选区的宽高比调整窗口大小（使窗口匹配选区比例）
function adjustWindowForCrop(sel, cropStateObj) {
    try {
        const win = getCurrentWindow();
        const selRatio = sel.w / sel.h;

        const { w: newW, h: newH } = computeShrunkSize(window.innerWidth, window.innerHeight, selRatio);

        if (newW < window.innerWidth || newH < window.innerHeight) {
            win.setSize(new PhysicalSize(newW, newH));
        }
        
        invoke('log_message', { level: 'info', message: `窗口调整: ${window.innerWidth}x${window.innerHeight} -> ${newW}x${newH}, ratio=${selRatio}` });
    } catch (err) {
        invoke('log_message', { level: 'error', message: `窗口纵横比调整错误: ${err}` });
        console.error('窗口纵横比调整错误:', err);
    }
}

/**
 * 应用CSS变换实现视频裁剪聚焦效果
 *
 * 通过 CSS transform (scale + translate) 将用户框选的选区放大并居中到播放窗口。
 * 变换以当前 wrapper 中心为基准，确保窗口 resize 后选区内容始终正确居中。
 *
 * 算法说明：
 * 1. 将选区从原始 wrapper 坐标转换为视频相对坐标 (0-1)
 *    - 原始视频显示区域: origVbX = (origW - origVbW) / 2, origVbY = (origH - origVbH) / 2
 *    - 相对坐标: relX = (sel.x - origVbX) / origVbW, relY = (sel.y - origVbY) / origVbH
 * 2. 获取当前 wrapper 尺寸和视频显示区域（窗口可能已 resize）
 * 3. 将选区从视频相对坐标映射到当前 wrapper 坐标
 *    - 当前选区: curSelX = vb.x + relX * vb.w, curSelY = vb.y + relY * vb.h
 * 4. scale = min(W / curSelW, H / curSelH)
 *    - 使选区填满当前 wrapper 所需的缩放倍数
 * 5. translate = (W/2 - curSelCx) * scale, (H/2 - curSelCy) * scale
 *    - 将选区中心对齐到当前 wrapper 中心
 *    - transform-origin 为 50% 50%（当前元素中心）
 *
 * @param {Object} sel - 原始像素坐标选区 { x, y, w, h }
 * @param {number} origW - 归一化时的 wrapper 宽度
 * @param {number} origH - 归一化时的 wrapper 高度
 * @param {number} origVbW - 归一化时的视频实际显示宽度
 * @param {number} origVbH - 归一化时的视频实际显示高度
 * @param {HTMLVideoElement} videoEl - 视频元素
 * @param {HTMLElement} videoWrapperEl - 视频容器元素
 */
function applyCropTransform(sel, origW, origH, origVbW, origVbH, videoEl, videoWrapperEl) {
    if (!sel || sel.w < 20 || sel.h < 20) return;

    // 1. 计算原始视频显示位置（object-fit: contain 居中偏移）
    const origVbX = (origW - origVbW) / 2;
    const origVbY = (origH - origVbH) / 2;

    // 2. 将选区从原始wrapper坐标转换为视频相对坐标 (0-1)
    const relX = (sel.x - origVbX) / origVbW;
    const relY = (sel.y - origVbY) / origVbH;
    const relW = sel.w / origVbW;
    const relH = sel.h / origVbH;

    // 3. 获取当前wrapper尺寸和视频显示区域（窗口可能已resize）
    const wrapperRect = videoWrapperEl.getBoundingClientRect();
    const W = wrapperRect.width;
    const H = wrapperRect.height;
    const vb = getVideoBounds(videoEl, videoWrapperEl);

    // 4. 将选区从视频相对坐标映射到当前wrapper坐标
    const curSelX = vb.x + relX * vb.w;
    const curSelY = vb.y + relY * vb.h;
    const curSelW = relW * vb.w;
    const curSelH = relH * vb.h;

    // 5. 计算缩放：使选区填满当前wrapper
    const scale = Math.min(W / curSelW, H / curSelH);

    // 6. 计算平移：将选区中心对齐到当前wrapper中心
    //    transform-origin 为 50% 50%（当前元素中心），translate 使选区中心移至该点
    const curSelCx = curSelX + curSelW / 2;
    const curSelCy = curSelY + curSelH / 2;
    const translateX = (W / 2 - curSelCx) * scale;
    const translateY = (H / 2 - curSelCy) * scale;

    console.log(`[原始窗口]${origW}x${origH}, [当前窗口]${W}x${H}, [选区] x:${sel.x}, y:${sel.y}, w:${sel.w}, h:${sel.h}, [当前选区] x:${curSelX.toFixed(1)}, y:${curSelY.toFixed(1)}, w:${curSelW.toFixed(1)}, h:${curSelH.toFixed(1)}, scale=${scale.toFixed(4)}, tx=${translateX.toFixed(2)}, ty=${translateY.toFixed(2)}`);

    // 保存裁剪变换参数，与旋转/镜像组合后统一写入（见 applyVideoTransform）
    setCropState('transform', { tx: translateX, ty: translateY, scale });
    applyVideoTransform(videoEl, videoWrapperEl);
}

/**
 * 组合裁剪 + 旋转 + 镜像 + 旋转适配缩放，写入视频元素 transform
 *
 * 所有会改变画面几何形态的入口（裁剪、旋转、镜像、窗口 resize）都经此函数，
 * 保证多种变换叠加时顺序一致：镜像(外) → 旋转 → 裁剪(内)。
 *
 * @param {HTMLVideoElement} videoEl - 视频元素
 * @param {HTMLElement} videoWrapperEl - 视频容器元素
 */
function applyVideoTransform(videoEl, videoWrapperEl) {
    if (!videoEl || !videoWrapperEl) return;
    videoWrapperRef = videoWrapperEl;
    const rect = videoWrapperEl.getBoundingClientRect();
    const transform = buildDisplayTransform({
        crop: cropState.transform || null,
        rotation: displayState.rotation,
        mirrorH: displayState.mirrorH,
        mirrorV: displayState.mirrorV,
        boxW: videoEl.offsetWidth,
        boxH: videoEl.offsetHeight,
        wrapperW: rect.width,
        wrapperH: rect.height,
    });
    // 变换原点设为元素中心，确保缩放/旋转以中心为基准
    videoEl.style.transformOrigin = '50% 50%';
    videoEl.style.transform = transform;
}

/**
 * 应用画面调节滤镜（亮度/对比度/饱和度）
 * @param {HTMLVideoElement} videoEl - 视频元素
 */
function applyDisplayFilter(videoEl) {
    if (!videoEl) return;
    videoEl.style.filter = buildDisplayFilter(displayState);
}

/**
 * 应用宽高比模式（contain=原始比例 / fill=铺满窗口）
 * @param {HTMLVideoElement} videoEl - 视频元素
 */
function applyVideoAspect(videoEl) {
    if (!videoEl) return;
    videoEl.classList.toggle('fill', displayState.aspect === 'fill');
}

/**
 * 批量更新画面显示状态并刷新视频元素（旋转/镜像/宽高比/画面调节统一入口）
 *
 * @param {Object} updates - 要写入 displayState 的键值对
 * @param {HTMLVideoElement} [videoEl] - 视频元素（缺省时不刷新 DOM）
 * @param {HTMLElement} [videoWrapperEl] - 容器元素（缺省时用最近一次引用）
 */
function updateDisplay(updates, videoEl, videoWrapperEl) {
    for (const [key, value] of Object.entries(updates)) {
        setDisplayState(key, value);
    }
    if (videoEl) {
        applyVideoTransform(videoEl, videoWrapperEl || videoWrapperRef);
        applyDisplayFilter(videoEl);
        applyVideoAspect(videoEl);
    }
}

/**
 * 应用裁剪选区（保存选区、归一化、调整窗口）
 *
 * 完整的框选聚焦应用流程：归一化选区坐标 → 应用 CSS 变换 → 调整窗口尺寸。
 * 供外部直接调用（非 App.jsx 中的 handleApplyCrop）。
 *
 * @param {Object} sel - 选区像素坐标 { x, y, w, h }
 * @param {HTMLVideoElement} videoEl - 视频元素
 * @param {HTMLElement} videoWrapperEl - 视频容器元素
 */
function applyCrop(sel, videoEl, videoWrapperEl) {
    if (!sel || sel.w < 20 || sel.h < 20) return;

    setCropState('selection', { ...sel });
    setCropState('applied', true);

    const wrapperRect = videoWrapperEl.getBoundingClientRect();
    const vb = getVideoBounds(videoEl, videoWrapperEl);
    const norm = normalizeSelection(sel, wrapperRect, vb);
    setCropState('selectionNorm', norm);

    applyCropTransform(sel, wrapperRect.width, wrapperRect.height, vb.w, vb.h, videoEl, videoWrapperEl);

    invoke('log_message', { level: 'info', message: `框选应用: sel=${JSON.stringify(sel)}, norm=${JSON.stringify(norm)}` });
    adjustWindowForCrop(sel);
}

// 功能: 清除裁剪状态和视频上的裁剪变换（保留旋转/镜像等画面状态）
function clearCrop(videoEl) {
    setCropState('applied', false);
    setCropState('selection', null);
    setCropState('selectionNorm', null);
    setCropState('mode', false);
    setCropState('transform', null);

    if (videoEl) {
        videoEl.style.transition = '';
        if (videoWrapperRef) {
            // 重新组合剩余变换（无裁剪时得到仅旋转/镜像或空串）
            applyVideoTransform(videoEl, videoWrapperRef);
        } else {
            videoEl.style.transformOrigin = '';
            videoEl.style.transform = '';
        }
    }
}

// 功能: 切换裁剪框选模式开关
function toggleCropMode() {
    setCropState('mode', prev => !prev);
    
    if (cropState.mode) {
        setCropState('applied', false);
        setCropState('selection', null);
        setCropState('selectionNorm', null);
        invoke('log_message', { level: 'info', message: '进入框选模式' });
    } else {
        invoke('log_message', { level: 'info', message: '退出框选模式' });
    }
}

export {
    playerState,
    setPlayerState,
    playlistState,
    setPlaylistState,
    settingsState,
    setSettingsState,
    cropState,
    setCropState,
    uiState,
    setUiState,
    displayState,
    setDisplayState,
    subtitleState,
    setSubtitleState,
    audioState,
    setAudioState,
    abState,
    setAbState,

    CACHE_KEY,
    SETTINGS_KEY,
    CACHE_FILE,
    SAVE_THROTTLE_MS,
    CHANNEL_MODES,

    loadCache,
    saveCache,
    loadCacheFromFile,
    saveCacheToFile,
    loadSettings,
    saveSettings,
    throttleSave,
    open,
    formatTime,
    clampNum,
    computeShrunkSize,
    getVideoBounds,
    normalizeSelection,
    constrainSelection,
    getMousePos,

    addToPlaylist,
    scanFolder,
    removeFromPlaylist,
    clearPlaylist,
    saveCurrentState,
    saveAllCache,
    restoreCache,
    openFile,
    loadVideo,
    playNext,
    playPrev,
    togglePlayPause,
    stopVideo,
    toggleMute,
    setVolume,
    setPlaybackSpeed,
    toggleFullscreen,
    toggleControls,
    adjustWindowForCrop,
    applyCropTransform,
    applyCrop,
    clearCrop,
    toggleCropMode,
    applyVideoTransform,
    applyDisplayFilter,
    applyVideoAspect,
    updateDisplay,

    getVideoStates,
    clearVideoStates
};
