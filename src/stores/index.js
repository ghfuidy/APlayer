import { createStore, produce } from 'solid-js/store';
import Hls from 'hls.js';

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { getCurrentWindow } = window.__TAURI__.window;
const { PhysicalSize } = window.__TAURI__.dpi;

const CACHE_KEY = 'aplayer_cache';
const SETTINGS_KEY = 'aplayer_settings';
const CACHE_FILE = 'aplayer_cache.json';
const SAVE_THROTTLE_MS = 1000;

let lastSaveTime = 0;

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
    hasVideo: false       // 状态说明: 是否有视频已加载
});

// 状态说明: 播放列表状态 - 视频列表、当前索引、侧边栏是否展开
const [playlistState, setPlaylistState] = createStore({
    items: [],             // 状态说明: 播放列表中的视频项数组
    currentIndex: -1,     // 状态说明: 当前播放的视频索引
    isOpen: false         // 状态说明: 播放列表侧边栏是否展开
});

// 状态说明: 设置状态 - 快进快退步长、是否缓存到文件、是否自动隐藏控制栏
const [settingsState, setSettingsState] = createStore({
    seekForwardStep: 5,   // 状态说明: 右方向键快进秒数
    seekBackwardStep: 5, // 状态说明: 左方向键后退秒数
    cacheToFile: false,   // 状态说明: 是否将播放记录保存到文件
    autoHide: false       // 状态说明: 是否启用鼠标移出自动隐藏控制栏（眼按钮开关）
});

// 状态说明: 裁剪状态 - 裁剪模式、是否已应用、当前选区、归一化选区
const [cropState, setCropState] = createStore({
    mode: false,           // 状态说明: 是否处于裁剪框选模式
    applied: false,       // 状态说明: 裁剪是否已应用（窗口已调整）
    selection: null,      // 状态说明: 当前裁剪选区（像素坐标）
    selectionNorm: null   // 状态说明: 归一化选区（0-1比例，用于窗口调整后恢复）
});

// 状态说明: UI状态 - 速度菜单展开状态、全屏状态
const [uiState, setUiState] = createStore({
    speedMenuOpen: false, // 状态说明: 速度选择菜单是否展开
    isFullscreen: false   // 状态说明: 是否处于全屏模式
});

let videoStates = {};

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

// 功能: 从localStorage加载用户设置（快进快退步长、文件缓存开关）
function loadSettings() {
    try {
        const data = localStorage.getItem(SETTINGS_KEY);
        if (data) {
            const parsed = JSON.parse(data);
            setSettingsState('seekForwardStep', Math.max(5, Math.min(300, parsed.seekForwardStep || 5)));
            setSettingsState('seekBackwardStep', Math.max(5, Math.min(300, parsed.seekBackwardStep || 5)));
            setSettingsState('cacheToFile', !!parsed.cacheToFile);
        }
    } catch {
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

// 功能: 根据目标宽高比计算缩放后的窗口尺寸（用于裁剪后窗口适配）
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
    newW = Math.max(640, newW);
    newH = Math.max(480, newH);
    return { w: newW, h: newH };
}

// 功能: 计算视频在容器内的实际显示区域（考虑object-fit:contain）
// 返回: {x, y, w, h} - 视频显示区域的像素坐标和尺寸
function getVideoBounds(videoEl, videoWrapperEl) {
    const wrapperRect = videoWrapperEl.getBoundingClientRect();
    
    const intrinsicW = videoEl.videoWidth || 0;
    const intrinsicH = videoEl.videoHeight || 0;
    
    let containedW = 0, containedH = 0, offsetX = 0, offsetY = 0;
    if (intrinsicW > 0 && intrinsicH > 0) {
        // 关键处理: 使用Math.min计算缩放比例，实现object-fit:contain效果
// 取容器与视频宽高比中较小的值，确保视频完全放入容器
const scale = Math.min(wrapperRect.width / intrinsicW, wrapperRect.height / intrinsicH);
        containedW = intrinsicW * scale;
        containedH = intrinsicH * scale;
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

// 功能: 将像素坐标的选区转换为归一化坐标（0-1比例），用于窗口大小变化后恢复选区
// 关键处理: 减去视频区域偏移量后除以视频区域尺寸，得到0-1的比例值
function normalizeSelection(sel, videoBounds) {
    const vb = videoBounds;
    if (vb.w <= 0 || vb.h <= 0) return null;
    return {
        x: (sel.x - vb.x) / vb.w,
        y: (sel.y - vb.y) / vb.h,
        w: sel.w / vb.w,
        h: sel.h / vb.h
    };
}

// 功能: 将归一化坐标（0-1比例）转换回像素坐标，用于窗口调整后恢复选区显示
// 关键处理: 归一化值乘以视频区域尺寸，再加上视频区域偏移量
function denormalizeSelection(selNorm, videoBounds) {
    const vb = videoBounds;
    if (vb.w <= 0 || vb.h <= 0) return null;
    return {
        x: selNorm.x * vb.w + vb.x,
        y: selNorm.y * vb.h + vb.y,
        w: selNorm.w * vb.w,
        h: selNorm.h * vb.h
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
    videoStates = {};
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
    
    console.log('[DEBUG] saveCurrentState:', path, JSON.stringify(videoStates[path]));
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
    console.log('[DEBUG] restoreCache:', JSON.stringify(cache));
    const restoredPlaylist = cache.playlist || [];
    videoStates = cache.videoStates || {};
    console.log('[DEBUG] 恢复播放列表:', restoredPlaylist);
    console.log('[DEBUG] 恢复视频状态:', JSON.stringify(videoStates));
    setPlaylistState('items', restoredPlaylist);
    
    if (restoredPlaylist.length > 0 && cache.currentIndex >= 0) {
        const idx = Math.min(cache.currentIndex, restoredPlaylist.length - 1);
        console.log('[DEBUG] 恢复到索引:', idx);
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
                extensions: ['mp4', 'webm', 'ogg', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'm3u8']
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

        if (filePath.endsWith('.m3u8')) {
            if (Hls.isSupported()) {
                const dirPath = filePath.substring(0, filePath.lastIndexOf('\\'));
                
                const response = await fetch(assetUrl);
                let m3u8Content = await response.text();
                
                m3u8Content = m3u8Content.replace(/^([^#\n][^\n]*\.ts)$/gm, (match) => {
                    const localPath = dirPath + '\\' + match.replace(/\//g, '\\');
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
        } else {
            videoEl.src = assetUrl;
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

        console.log('[CROP] adjustWindowForCrop: START', {
            selection: sel,
            currentSize: { w: window.innerWidth, h: window.innerHeight },
            selectionRatio: selRatio,
            newSize: { w: newW, h: newH },
            willResize: (newW < window.innerWidth || newH < window.innerHeight)
        });

        if (newW < window.innerWidth || newH < window.innerHeight) {
            console.log('[CROP] adjustWindowForCrop: calling setSize', { w: newW, h: newH });
            win.setSize(new PhysicalSize(newW, newH)).then(() => {
                console.log('[CROP] adjustWindowForCrop: setSize completed');
            });
        }
        
        invoke('log_message', { level: 'info', message: `窗口调整: ${window.innerWidth}x${window.innerHeight} -> ${newW}x${newH}, ratio=${selRatio}` });
    } catch (err) {
        invoke('log_message', { level: 'error', message: `窗口纵横比调整错误: ${err}` });
        console.error('窗口纵横比调整错误:', err);
    }
}

// 功能: 应用CSS变换实现视频裁剪聚焦效果（内部函数）
function applyCropTransform(sel, videoEl, videoWrapperEl) {
    if (!sel || sel.w < 20 || sel.h < 20) return;

    const wrapperRect = videoWrapperEl.getBoundingClientRect();
    const W = wrapperRect.width;
    const H = wrapperRect.height;
    const vb = getVideoBounds(videoEl, videoWrapperEl);

    const scaleX = W / sel.w;
    const scaleY = H / sel.h;
    const S = Math.min(scaleX, scaleY);

    const offsetX = -sel.x * S + vb.x;
    const offsetY = -sel.y * S + vb.y;

    const finalW = sel.w * S;
    const finalH = sel.h * S;

    console.log('[CROP] 选区: 起始点(' + sel.x + ',' + sel.y + ') 结束点(' + (sel.x+sel.w) + ',' + (sel.y+sel.h) + '), scale=' + S + ', 偏移X=' + offsetX + ', 偏移Y=' + offsetY + ', 变换后区域: ' + finalW + 'x' + finalH);

    videoEl.style.transformOrigin = '0 0';
    videoEl.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${S})`;
}

// 功能: 应用裁剪选区（保存选区、归一化、调整窗口）
function applyCrop(sel, videoEl, videoWrapperEl) {
    if (!sel || sel.w < 20 || sel.h < 20) return;

    setCropState('selection', { ...sel });
    setCropState('applied', true);

    const vb = getVideoBounds(videoEl, videoWrapperEl);
    const norm = normalizeSelection(sel, vb);
    setCropState('selectionNorm', norm);

    applyCropTransform(sel, videoEl, videoWrapperEl);

    invoke('log_message', { level: 'info', message: `框选应用: sel=${JSON.stringify(sel)}, norm=${JSON.stringify(norm)}` });
    adjustWindowForCrop(sel);
}

// 功能: 清除裁剪状态和视频上的变换效果
function clearCrop(videoEl) {
    setCropState('applied', false);
    setCropState('selection', null);
    setCropState('selectionNorm', null);
    setCropState('mode', false);
    
    if (videoEl) {
        videoEl.style.transformOrigin = '';
        videoEl.style.transform = '';
        videoEl.style.transition = '';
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
    
    CACHE_KEY,
    SETTINGS_KEY,
    CACHE_FILE,
    SAVE_THROTTLE_MS,
    
    loadCache,
    saveCache,
    loadCacheFromFile,
    saveCacheToFile,
    loadSettings,
    saveSettings,
    throttleSave,
    open,
    formatTime,
    computeShrunkSize,
    getVideoBounds,
    normalizeSelection,
    denormalizeSelection,
    constrainSelection,
    getMousePos,
    
    addToPlaylist,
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
    toggleCropMode
};
