import { createSignal, onMount, onCleanup } from 'solid-js';
import Hls from 'hls.js';
import {
  loadCache, loadCacheFromFile,
  loadSettings as loadSettingsFn, saveSettings as saveSettingsFn,
  computeShrunkSize, getVideoBounds,
  normalizeSelection, constrainSelection, getMousePos,
  applyCropTransform,
  playerState, setPlayerState,
  playlistState, setPlaylistState,
  settingsState, setSettingsState,
  cropState, setCropState,
  getVideoStates,
  throttleSave, saveAllCache,
  open,
  addToPlaylist,
  scanFolder,
} from './stores';

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { getCurrentWindow } = window.__TAURI__.window;
const { PhysicalSize } = window.__TAURI__.dpi;
const { listen } = window.__TAURI__.event;
import Controls from './components/Controls';
import Playlist from './components/Playlist';
import Settings from './components/Settings';
import CropOverlay from './components/CropOverlay';

// 功能: 控制栏自动隐藏定时器
let hideTimeout = null;
// 功能: 鼠标是否在播放器区域内
let mouseOverPlayer = false;
// 功能: 用户是否正在拖动进度条
let isDraggingProgress = false;
// 功能: 窗口是否正在由裁剪功能调整大小
let isResizingWindow = false;
// 功能: 裁剪应用后的目标宽高比（用于窗口Resize监听）
let targetAspectRatio = null;
// 功能: 上一次设置的窗口尺寸（用于防止重复设置）
let lastSetSize = null;
// 功能: 裁剪前的窗口尺寸（用于退出裁剪时恢复）
let preCropSize = null;

// 裁剪交互状态机:
let cropMode = false;          // 状态说明: 是否处于裁剪框选模式
let cropApplied = false;      // 状态说明: 裁剪是否已应用（窗口已调整）
let isDrawingCrop = false;    // 状态说明: 是否正在绘制新选区
let isDraggingCrop = false;   // 状态说明: 是否正在拖动已有选区
let isResizingCrop = false;   // 状态说明: 是否正在调整选区大小
let resizeHandle = null;      // 状态说明: 当前调整大小的把手位置
let cropSelection = null;      // 状态说明: 当前选区像素坐标
let cropSelectionNorm = null; // 状态说明: 当前选区归一化坐标
let cropWindowW = null;       // 状态说明: 归一化时的 wrapper 宽度
let cropWindowH = null;       // 状态说明: 归一化时的 wrapper 高度
let cropVbW = null;           // 状态说明: 归一化时的视频显示宽度
let cropVbH = null;           // 状态说明: 归一化时的视频显示高度
let cropDragStart = null;     // 状态说明: 拖动起始位置
let cropSelectionStart = null;// 状态说明: 拖动前选区位置（用于计算偏移）

// 功能: HLS实例引用（用于销毁和重新创建）
let hlsInstance = null;

export default function App() {
  let videoEl;
  let videoWrapperEl;

  // 功能: 速度菜单展开状态（SolidJS信号）
  const [speedMenuOpen, setSpeedMenuOpen] = createSignal(false);
  // 功能: 设置面板展开状态
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  // 功能: 设置面板草稿状态（保存编辑中的设置值）
  const [settingsDraft, setSettingsDraft] = createSignal(null);
  // 功能: 拖拽文件到播放器上方时的高亮状态
  const [isDraggingOver, setIsDraggingOver] = createSignal(false);
  // 状态说明: 控制栏实际显示/隐藏状态（由 autoHide 模式和鼠标位置共同决定）
  const [controlsHidden, setControlsHidden] = createSignal(false);

  onMount(() => {
    const loaded = loadSettingsFn();
    if (loaded) {
      setSettingsState({
        seekForwardStep: Math.max(5, Math.min(300, loaded.seekForwardStep || 5)),
        seekBackwardStep: Math.max(5, Math.min(300, loaded.seekBackwardStep || 5)),
        cacheToFile: !!loaded.cacheToFile,
      });
    }

    restoreCache();
    setupVideoListeners();
    setupKeyboardListeners();
    setupResizeListener();
    setupClickOutsideListener();

    // Tauri v2 拖拽事件监听
    let unlistenDragEnter, unlistenDragOver, unlistenDragLeave, unlistenDrop;
    
    listen('tauri://drag-enter', () => {
      setIsDraggingOver(true);
    }).then(fn => unlistenDragEnter = fn);
    
    listen('tauri://drag-over', () => {
      setIsDraggingOver(true);
    }).then(fn => unlistenDragOver = fn);
    
    listen('tauri://drag-leave', () => {
      setIsDraggingOver(false);
    }).then(fn => unlistenDragLeave = fn);
    
    listen('tauri://drag-drop', async (event) => {
      setIsDraggingOver(false);
      const paths = event.payload?.paths || [];
      if (paths.length === 0) return;

      const videoFiles = [];
      for (const p of paths) {
        try {
          const { stat } = window.__TAURI__.fs;
          const info = await stat(p);
          if (info.isDirectory) {
            const found = await scanFolder(p);
            videoFiles.push(...found);
          } else if (info.isFile) {
            videoFiles.push(p);
          }
        } catch {
          videoFiles.push(p);
        }
      }

      if (videoFiles.length > 0) {
        addToPlaylist(videoFiles);
        const startIdx = playlistState.items.length - videoFiles.length;
        handleLoadVideo(playlistState.items[startIdx].path);
      }
    }).then(fn => unlistenDrop = fn);

    // 清理函数
    onCleanup(() => {
      if (unlistenDragEnter) unlistenDragEnter();
      if (unlistenDragOver) unlistenDragOver();
      if (unlistenDragLeave) unlistenDragLeave();
      if (unlistenDrop) unlistenDrop();
    });

  });

  onCleanup(() => {
    removeCropListeners();
    handleBeforeUnload();
  });

// 功能: 设置视频元素的事件监听器（play/pause/timeupdate/loadedmetadata/ended/error/loadeddata）
  function setupVideoListeners() {
    if (!videoEl) return;

    videoEl.addEventListener('play', () => {
      setPlayerState('isPlaying', true);
      hideTimeout = setTimeout(() => {
        if (settingsState.autoHide && !mouseOverPlayer) {
          setControlsHidden(true);
        }
      }, 1000);
    });

    videoEl.addEventListener('pause', () => {
      setPlayerState('isPlaying', false);
      clearTimeout(hideTimeout);
      setControlsHidden(false);
      saveCurrentStateOnly();
      saveAllCache();
    });

    videoEl.addEventListener('timeupdate', () => {
      if (!isDraggingProgress && videoEl.duration) {
        const value = (videoEl.currentTime / videoEl.duration) * 100;
        setPlayerState({ currentTime: videoEl.currentTime, duration: videoEl.duration });
        const progressBar = document.getElementById('progressBar');
        if (progressBar) {
          progressBar.value = value;
          progressBar.style.setProperty('--progress', `${value}%`);
        }
        throttleSave(() => saveCurrentStateOnly({ currentTime: videoEl.currentTime }));
      }
    });

    videoEl.addEventListener('loadedmetadata', () => {
      if (cropMode || cropApplied) handleClearCrop();
      setPlayerState({ duration: videoEl.duration, hasVideo: true });

      const currentPath = playlistState.items[playlistState.currentIndex]?.path;
      const state = getVideoStates()[currentPath];
      if (state?.currentTime && state.currentTime > 0) {
        videoEl.currentTime = state.currentTime;
        const progress = (state.currentTime / videoEl.duration) * 100;
        const progressBar = document.getElementById('progressBar');
        if (progressBar) {
          progressBar.value = progress;
          progressBar.style.setProperty('--progress', `${progress}%`);
        }
      }
      videoEl.play();
    });

    videoEl.addEventListener('ended', () => {
      clearTimeout(hideTimeout);
      setControlsHidden(false);
      if (playlistState.currentIndex < playlistState.items.length - 1) {
        handlePlayNext();
      } else {
        setPlayerState('isPlaying', false);
      }
    });

    videoEl.addEventListener('error', async () => {
      const error = videoEl.error;
      await invoke('log_message', { level: 'error', message: `视频播放错误: ${error ? error.code : '未知'}` });
    });

    videoEl.addEventListener('loadeddata', () => {
      setPlayerState('isLoading', false);
      const overlay = document.getElementById('videoOverlay');
      if (overlay) overlay.style.display = 'none';
    });
  }

// 功能: 设置键盘快捷键监听（Space/方向键/M/F/H/P/C）
  function setupKeyboardListeners() {
    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      switch (e.code) {
        case 'Space':
          e.preventDefault();
          handleTogglePlayPause();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (videoEl?.duration) {
            videoEl.currentTime = Math.max(0, videoEl.currentTime - settingsState.seekBackwardStep);
            saveCurrentStateOnly({ currentTime: videoEl.currentTime });
            throttleSave(saveAllCache);
          }
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (videoEl?.duration) {
            videoEl.currentTime = Math.min(videoEl.duration, videoEl.currentTime + settingsState.seekForwardStep);
            saveCurrentStateOnly({ currentTime: videoEl.currentTime });
            throttleSave(saveAllCache);
          }
          break;
        case 'ArrowUp':
          e.preventDefault();
          if (videoEl) {
            const newVol = Math.min(100, Math.round(videoEl.volume * 100) + 10);
            videoEl.volume = newVol / 100;
            setPlayerState({ volume: newVol, isMuted: newVol === 0 });
            saveCurrentStateOnly({ volume: newVol });
            throttleSave(saveAllCache);
          }
          break;
        case 'ArrowDown':
          e.preventDefault();
          if (videoEl) {
            const newVol = Math.max(0, Math.round(videoEl.volume * 100) - 10);
            videoEl.volume = newVol / 100;
            setPlayerState({ volume: newVol, isMuted: newVol === 0 });
            saveCurrentStateOnly({ volume: newVol });
            throttleSave(saveAllCache);
          }
          break;
        case 'KeyM':
          handleToggleMute();
          break;
        case 'KeyF':
          handleToggleFullscreen();
          break;
        case 'KeyH':
          handleToggleControls();
          break;
        case 'KeyP':
          setPlaylistState('isOpen', !playlistState.isOpen);
          break;
        case 'KeyC':
          handleToggleCropMode();
          break;
      }
    });
  }

// 功能: 设置窗口Resize监听（裁剪应用后窗口大小调整）
  function setupResizeListener() {
    window.addEventListener('resize', () => {
      if (isResizingWindow) return;
      if (targetAspectRatio !== null) {
        const win = getCurrentWindow();
        win.innerSize().then(size => {
          const { w: newW, h: newH } = computeShrunkSize(size.width, size.height, targetAspectRatio);
          if (newW !== size.width || newH !== size.height) {
            isResizingWindow = true;
            lastSetSize = { w: newW, h: newH };
            win.setSize(new PhysicalSize(newW, newH)).then(() => {
              isResizingWindow = false;
              handleReapplyCrop();
            });
          }
        });
      } else if (cropApplied && cropSelectionNorm) {
        handleReapplyCrop();
      }
    });
  }

  // 功能: 设置点击外部关闭监听（速度菜单、播放列表侧边栏）
  function setupClickOutsideListener() {
    document.addEventListener('click', (e) => {
      const speedBtn = document.getElementById('speedBtn');
      if (speedBtn && !speedBtn.contains(e.target)) {
        setSpeedMenuOpen(false);
      }

      const playlistEl = document.getElementById('playlistSidebar');
      const playlistBtn = document.getElementById('playlistBtn');

      // 检查是否点击的是删除按钮
      const isRemoveButton = e.target.closest('.playlist-item-remove');
      
      if (playlistEl?.classList.contains('show') && !playlistEl.contains(e.target) && playlistBtn && !playlistBtn.contains(e.target) && !isRemoveButton) {
        setPlaylistState('isOpen', false);
      }
    });
  }

// 功能: 窗口Resize后重新应用裁剪变换（使用归一化坐标恢复选区）
  function handleReapplyCrop() {
    if (cropApplied && cropSelectionNorm && videoEl && videoWrapperEl) {
      videoEl.style.transition = '';
      videoEl.style.transform = '';
      const norm = cropSelectionNorm;
      cropSelection = {
        x: norm.x * cropWindowW + cropWindowW / 2,
        y: norm.y * cropWindowH + cropWindowH / 2,
        w: norm.w * cropWindowW,
        h: norm.h * cropWindowH
      };
      setCropState('selection', cropSelection);
      applyCropTransform(cropSelection, cropWindowW, cropWindowH, cropVbW, cropVbH, videoEl, videoWrapperEl);
    }
  }

// 功能: 保存当前视频状态到内存缓存（不带节流）
  function saveCurrentStateOnly(updates = null) {
    const currentPath = playlistState.items[playlistState.currentIndex]?.path;
    if (!currentPath) return;
    const videoStates = getVideoStates();
    if (!videoStates[currentPath]) videoStates[currentPath] = {};
    if (updates) {
      for (const [key, value] of Object.entries(updates)) {
        videoStates[currentPath][key] = value;
      }
    }
  }

// 功能: 保存所有播放列表和视频状态到缓存（localStorage和文件）
  // 使用 stores 的 saveAllCache 函数

// 功能: 页面卸载前保存缓存（beforeunload事件处理）
  function handleBeforeUnload() {
    saveAllCache();
  }

// 功能: 应用启动时恢复播放列表和视频状态缓存
  function restoreCache() {
    let cache = null;
    if (settingsState.cacheToFile) {
      loadCacheFromFile().then(fileCache => {
        if (fileCache) {
          cache = fileCache;
          applyRestoredCache(cache);
        } else {
          cache = loadCache();
          if (cache) applyRestoredCache(cache);
        }
      });
    } else {
      cache = loadCache();
      if (cache) applyRestoredCache(cache);
    }
  }

// 功能: 将缓存数据应用到播放列表和视频状态
  function applyRestoredCache(cache) {
    const restoredPlaylist = cache.playlist || [];
    const videoStates = getVideoStates();
    Object.keys(videoStates).forEach(k => delete videoStates[k]);
    Object.assign(videoStates, cache.videoStates || {});
    setPlaylistState({ items: restoredPlaylist, currentIndex: cache.currentIndex >= 0 ? cache.currentIndex : -1 });
    if (restoredPlaylist.length > 0 && cache.currentIndex >= 0) {
      const idx = Math.min(cache.currentIndex, restoredPlaylist.length - 1);
      handleLoadVideo(restoredPlaylist[idx].path, true);
    }
  }

// 功能: 加载指定路径的视频（处理HLS m3u8格式）
  async function handleLoadVideo(filePath, restoreState = false) {
    // 关键处理: 无论是否处于裁剪模式，加载新视频时都清除 transform
    // 防止上一次裁剪的 CSS 变换残留影响新视频
    if (videoEl) {
      videoEl.style.transformOrigin = '';
      videoEl.style.transform = '';
      videoEl.style.transition = '';
    }
    cropMode = false;
    cropApplied = false;
    cropSelection = null;
    cropSelectionNorm = null;
    cropWindowW = null;
    cropWindowH = null;
    cropVbW = null;
    cropVbH = null;
    targetAspectRatio = null;
    lastSetSize = null;
    preCropSize = null;
    isResizingWindow = false;
    setCropState({ mode: false, applied: false, selection: null, selectionNorm: null });

    setPlayerState({ isLoading: true, videoTitle: '加载中...' });
    const overlay = document.getElementById('videoOverlay');
    if (overlay) overlay.style.display = 'flex';

    try {
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }

      // 规范化路径：将反斜杠转换为正斜杠（Windows路径兼容）
      const normalizedPath = filePath.replace(/\\/g, '/');
      const videoInfo = await invoke('get_video_path', { path: normalizedPath });
      const assetUrl = convertFileSrc(normalizedPath);

      if (normalizedPath.endsWith('.m3u8')) {
        if (Hls.isSupported()) {
          const dirPath = normalizedPath.substring(0, normalizedPath.lastIndexOf('/'));
          const response = await fetch(assetUrl);
          let m3u8Content = await response.text();
          m3u8Content = m3u8Content.replace(/^([^#\n][^\n]*\.ts)$/gm, (match) => {
            const localPath = dirPath + '/' + match;
            return convertFileSrc(localPath);
          });
          const blob = new Blob([m3u8Content], { type: 'application/vnd.apple.mpegurl' });
          const blobUrl = URL.createObjectURL(blob);
          hlsInstance = new Hls();
          hlsInstance.loadSource(blobUrl);
          hlsInstance.attachMedia(videoEl);
          hlsInstance.on(Hls.Events.ERROR, (event, data) => {
            console.error('[HLS Error]', data);
            invoke('log_message', { level: 'error', message: `HLS 错误: ${data.type} - ${data.details}` });
          });
        } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
          videoEl.src = assetUrl;
        } else {
          alert('浏览器不支持 m3u8 格式');
          return;
        }
      } else {
        videoEl.src = assetUrl;
      }

      setPlayerState('videoTitle', videoInfo.name);

      const state = getVideoStates()[filePath];
      if (state) {
        if (state.volume !== undefined) {
          videoEl.volume = state.volume / 100;
          videoEl.muted = state.volume === 0;
          setPlayerState({ volume: state.volume, isMuted: state.volume === 0 });
        }
        if (state.playbackRate !== undefined) {
          videoEl.playbackRate = state.playbackRate;
          setPlayerState('playbackRate', state.playbackRate);
        }
      }
    } catch (err) {
      await invoke('log_message', { level: 'error', message: `加载视频错误: ${err}` });
      alert(`加载视频错误: ${err}`);
    }
  }

// 功能: 打开文件选择对话框并加载选中的视频
  async function handleOpenFile() {
    try {
      const selected = await open({
        multiple: true,
        filters: [{
          name: 'Video',
          extensions: ['mp4', 'webm', 'ogg', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'm3u8']
        }]
      });
      
      if (selected) {
        const files = Array.isArray(selected) ? selected : [selected];
        if (files.length > 0) {
          addToPlaylist(files);
          const startIdx = playlistState.items.length - files.length;
          handleLoadVideo(playlistState.items[startIdx].path);
        }
      }
    } catch (err) {
      await invoke('log_message', { level: 'error', message: `打开文件错误: ${err}` });
    }
  }

// 功能: 打开文件夹选择对话框，递归扫描视频文件并加载
  async function handleOpenFolder() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });

      if (selected) {
        const folderPath = Array.isArray(selected) ? selected[0] : selected;
        await invoke('log_message', { level: 'info', message: `打开文件夹: ${folderPath}` });
        const videoFiles = await scanFolder(folderPath);
        if (videoFiles.length > 0) {
          addToPlaylist(videoFiles);
          const startIdx = playlistState.items.length - videoFiles.length;
          handleLoadVideo(playlistState.items[startIdx].path);
        } else {
          await invoke('log_message', { level: 'info', message: `文件夹中未找到视频文件: ${folderPath}` });
        }
      }
    } catch (err) {
      await invoke('log_message', { level: 'error', message: `打开文件夹错误: ${err}` });
    }
  }

// 功能: 从播放列表移除指定索引的视频项
  function handleRemoveFromPlaylist(index) {
    const removedPath = playlistState.items[index]?.path;
    if (removedPath) delete getVideoStates()[removedPath];

    const newItems = [...playlistState.items];
    newItems.splice(index, 1);
    setPlaylistState('items', newItems);

    if (playlistState.currentIndex === index) {
      if (newItems.length > 0) {
        const newIndex = Math.min(index, newItems.length - 1);
        setPlaylistState('currentIndex', newIndex);
        handleLoadVideo(newItems[newIndex].path);
      } else {
        setPlaylistState('currentIndex', -1);
        setPlayerState({ videoTitle: '未加载视频', hasVideo: false });
        if (videoEl) videoEl.src = '';
      }
    } else if (playlistState.currentIndex > index) {
      setPlaylistState('currentIndex', prev => prev - 1);
    }
    saveAllCache();
  }

// 功能: 清空播放列表
  function handleClearPlaylist() {
    setPlaylistState({ items: [], currentIndex: -1 });
    const videoStates = getVideoStates();
    Object.keys(videoStates).forEach(k => delete videoStates[k]);
    if (videoEl) videoEl.src = '';
    setPlayerState({ videoTitle: '未加载视频', hasVideo: false });
    saveAllCache();
  }

// 功能: 播放下一首（播放列表中当前视频的下一个）
  function handlePlayNext() {
    if (playlistState.currentIndex < playlistState.items.length - 1) {
      const nextIdx = playlistState.currentIndex + 1;
      setPlaylistState('currentIndex', nextIdx);
      handleLoadVideo(playlistState.items[nextIdx].path);
    }
  }

// 功能: 播放上一首
  function handlePlayPrev() {
    if (playlistState.currentIndex > 0) {
      const prevIdx = playlistState.currentIndex - 1;
      setPlaylistState('currentIndex', prevIdx);
      handleLoadVideo(playlistState.items[prevIdx].path);
    }
  }

// 功能: 切换播放/暂停状态
  function handleTogglePlayPause() {
    if (videoEl?.src) {
      if (videoEl.paused) videoEl.play();
      else videoEl.pause();
    }
  }

// 功能: 停止视频播放并重置到开头
  function handleStopVideo() {
    if (videoEl?.src) {
      videoEl.pause();
      videoEl.currentTime = 0;
      setPlayerState({ currentTime: 0, isPlaying: false });
      const progressBar = document.getElementById('progressBar');
      if (progressBar) {
        progressBar.value = 0;
        progressBar.style.setProperty('--progress', '0%');
      }
      saveCurrentStateOnly({ currentTime: 0 });
      saveAllCache();
    }
  }

// 功能: 切换静音状态
  function handleToggleMute() {
    if (!videoEl) return;
    if (videoEl.muted || videoEl.volume === 0) {
      videoEl.muted = false;
      const vol = playerState.volume || 100;
      videoEl.volume = vol / 100;
      setPlayerState({ isMuted: false });
    } else {
      videoEl.muted = true;
      setPlayerState({ isMuted: true });
    }
  }

// 功能: 切换全屏模式（Tauri窗口全屏）
  async function handleToggleFullscreen() {
    try {
      const win = getCurrentWindow();
      const isFS = await win.isFullscreen();
      if (isFS) await win.setFullscreen(false);
      else await win.setFullscreen(true);
    } catch (err) {
      console.error('全屏切换错误:', err);
    }
  }

// 功能: 切换控制栏自动隐藏模式
  function handleToggleControls() {
    const newAutoHide = !settingsState.autoHide;
    setSettingsState('autoHide', newAutoHide);
    if (!newAutoHide) {
      setControlsHidden(false);
      clearTimeout(hideTimeout);
    } else {
      hideTimeout = setTimeout(() => {
        if (!mouseOverPlayer) setControlsHidden(true);
      }, 1000);
    }
  }

// 功能: 设置音量并保存到当前视频状态
  function handleSetVolume(value) {
    if (!videoEl) return;
    videoEl.volume = value / 100;
    videoEl.muted = value === 0;
    setPlayerState({ volume: value, isMuted: value === 0 });
    saveCurrentStateOnly({ volume: value });
    throttleSave(saveAllCache);
  }

// 功能: 设置播放速度并保存到当前视频状态
  function handleSetSpeed(speed) {
    if (!videoEl) return;
    videoEl.playbackRate = speed;
    setPlayerState('playbackRate', speed);
    setSpeedMenuOpen(false);
    saveCurrentStateOnly({ playbackRate: speed });
    invoke('log_message', { level: 'info', message: `设置播放速度: ${speed}x` });
  }

// 功能: 跳转到指定播放进度（百分比0-100）
  function handleSeek(value) {
    if (!videoEl?.duration) return;
    videoEl.currentTime = (value / 100) * videoEl.duration;
    saveCurrentStateOnly({ currentTime: videoEl.currentTime });
    saveAllCache();
  }

// 功能: 进度条拖动开始（标记正在拖动，避免timeupdate更新进度）
  function handleProgressDragStart() {
    isDraggingProgress = true;
  }

  function handleProgressDragEnd() {
    isDraggingProgress = false;
    handleSeek(parseFloat(document.getElementById('progressBar')?.value || 0));
  }

  function handleToggleCropMode() {
    cropMode = !cropMode;
    setCropState('mode', cropMode);
    if (!cropMode) {
      handleClearCrop();
    }
  }

  function removeCropListeners() {
    document.removeEventListener('mousemove', handleCropMouseMove);
    document.removeEventListener('mouseup', handleCropMouseUp);
  }

  function handleClearCrop() {
    cropMode = false;
    cropApplied = false;
    isDrawingCrop = false;
    isDraggingCrop = false;
    isResizingCrop = false;
    cropSelection = null;
    cropSelectionNorm = null;
    cropWindowW = null;
    cropWindowH = null;
    cropVbW = null;
    cropVbH = null;
    targetAspectRatio = null;
    lastSetSize = null;
    isResizingWindow = false;
    removeCropListeners();
    if (videoEl) {
      videoEl.style.transformOrigin = '';
      videoEl.style.transform = '';
      videoEl.style.transition = '';
    }
    if (preCropSize) {
      const win = getCurrentWindow();
      win.setSize(new PhysicalSize(preCropSize.w, preCropSize.h));
      preCropSize = null;
    }
    setCropState({ mode: false, applied: false, selection: null, selectionNorm: null });
  }

  function handleCropMouseDown(e) {
    if (!cropMode && !cropApplied) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = videoWrapperEl.getBoundingClientRect();
    const pos = getMousePos(e, rect);
    const handle = e.target.closest('.crop-handle');
    const targetIsSelection = e.target.classList.contains('crop-selection');
    const targetIsOverlay = e.target.classList.contains('crop-overlay');
    if (handle) {
      isResizingCrop = true;
      resizeHandle = handle.dataset.handle;
      cropDragStart = pos;
      cropSelectionStart = { ...cropSelection };
    } else if (targetIsSelection && cropApplied) {
      isDraggingCrop = true;
      cropDragStart = pos;
      cropSelectionStart = { ...cropSelection };
    } else if (targetIsOverlay && cropMode) {
      isDrawingCrop = true;
      cropDragStart = pos;
      cropSelection = { x: pos.x, y: pos.y, w: 0, h: 0 };
      setCropState('selection', cropSelection);
    } else {
      return;
    }
    document.addEventListener('mousemove', handleCropMouseMove);
    document.addEventListener('mouseup', handleCropMouseUp);
  }

  function handleCropMouseMove(e) {
    if (!isDrawingCrop && !isDraggingCrop && !isResizingCrop) return;
    const rect = videoWrapperEl.getBoundingClientRect();
    const pos = getMousePos(e, rect);
    if (isDrawingCrop) {
      const x = Math.min(cropDragStart.x, pos.x);
      const y = Math.min(cropDragStart.y, pos.y);
      const w = Math.abs(pos.x - cropDragStart.x);
      const h = Math.abs(pos.y - cropDragStart.y);
      cropSelection = constrainSelection({ x, y, w, h }, rect);
      setCropState('selection', cropSelection);
    } else if (isDraggingCrop && cropSelection) {
      const dx = pos.x - cropDragStart.x;
      const dy = pos.y - cropDragStart.y;
      cropSelection = constrainSelection({
        x: cropSelectionStart.x + dx,
        y: cropSelectionStart.y + dy,
        w: cropSelectionStart.w,
        h: cropSelectionStart.h,
      }, rect);
      setCropState('selection', cropSelection);
    } else if (isResizingCrop && cropSelection) {
      const dx = pos.x - cropDragStart.x;
      const dy = pos.y - cropDragStart.y;
      let newSel = { ...cropSelectionStart };
      switch (resizeHandle) {
        case 'nw': newSel.x += dx; newSel.y += dy; newSel.w -= dx; newSel.h -= dy; break;
        case 'n': newSel.y += dy; newSel.h -= dy; break;
        case 'ne': newSel.y += dy; newSel.w += dx; newSel.h -= dy; break;
        case 'w': newSel.x += dx; newSel.w -= dx; break;
        case 'e': newSel.w += dx; break;
        case 'sw': newSel.x += dx; newSel.w -= dx; newSel.h += dy; break;
        case 's': newSel.h += dy; break;
        case 'se': newSel.w += dx; newSel.h += dy; break;
      }
      if (newSel.w < 0) { newSel.x += newSel.w; newSel.w = Math.abs(newSel.w); }
      if (newSel.h < 0) { newSel.y += newSel.h; newSel.h = Math.abs(newSel.h); }
      cropSelection = constrainSelection(newSel, rect);
      setCropState('selection', cropSelection);
    }
  }

  function handleCropMouseUp() {
    removeCropListeners();

    if (isDrawingCrop) {
      isDrawingCrop = false;
      if (cropSelection && cropSelection.w >= 20 && cropSelection.h >= 20) {
        handleApplyCrop(cropSelection);
      }
    } else if (isDraggingCrop) {
      isDraggingCrop = false;
      if (cropSelection) handleApplyCrop(cropSelection);
    } else if (isResizingCrop) {
      isResizingCrop = false;
      resizeHandle = null;
      if (cropSelection) handleApplyCrop(cropSelection);
    }
  }

  function handleApplyCrop(sel) {
    if (!sel || sel.w < 20 || sel.h < 20) return;
    if (!videoEl || !videoWrapperEl) return;
    cropApplied = true;
    cropMode = false;
    cropSelection = { ...sel };
    const wrapperRect = videoWrapperEl.getBoundingClientRect();
    const vb = getVideoBounds(videoEl, videoWrapperEl);
    cropSelectionNorm = normalizeSelection(sel, wrapperRect, vb);
    cropWindowW = wrapperRect.width;
    cropWindowH = wrapperRect.height;
    cropVbW = vb.w;
    cropVbH = vb.h;
    setCropState({ mode: false, applied: true, selection: { ...sel }, selectionNorm: cropSelectionNorm });

    const win = getCurrentWindow();
    win.innerSize().then(size => {
      preCropSize = { w: size.width, h: size.height };
      const selRatio = sel.w / sel.h;
      targetAspectRatio = selRatio;
      const { w: newW, h: newH } = computeShrunkSize(size.width, size.height, selRatio);
      if (newW < size.width || newH < size.height) {
        isResizingWindow = true;
        lastSetSize = { w: newW, h: newH };
        win.setSize(new PhysicalSize(newW, newH)).then(() => {
          isResizingWindow = false;
          handleReapplyCrop();
        });
      } else {
        applyCropTransform(cropSelection, cropWindowW, cropWindowH, cropVbW, cropVbH, videoEl, videoWrapperEl);
      }
    });
  }

  function handleOpenSettings() {
    setSettingsDraft({
      seekForwardStep: settingsState.seekForwardStep,
      seekBackwardStep: settingsState.seekBackwardStep,
      cacheToFile: settingsState.cacheToFile,
    });
    setSettingsOpen(true);
  }

  function handleCloseSettings() {
    setSettingsOpen(false);
    setSettingsDraft(null);
  }

  function handleSaveSettings() {
    const draft = settingsDraft();
    if (draft) {
      const { seekForwardStep, seekBackwardStep, cacheToFile } = draft;
      if (seekForwardStep < 5 || seekForwardStep > 300 || seekBackwardStep < 5 || seekBackwardStep > 300) {
        alert('快进/后退幅度必须在 5 秒到 300 秒之间');
        return;
      }
      setSettingsState({ seekForwardStep, seekBackwardStep, cacheToFile });
      saveSettingsFn();
    }
    handleCloseSettings();
  }

  return (
    <div class="player-container">
      <div class="video-wrapper"
        ref={el => videoWrapperEl = el}
        onMouseEnter={() => { mouseOverPlayer = true; clearTimeout(hideTimeout); setControlsHidden(false); }}
        onMouseLeave={() => { mouseOverPlayer = false; if (settingsState.autoHide && playerState.isPlaying) { hideTimeout = setTimeout(() => setControlsHidden(true), 10000); } }}
        onMouseMove={(e) => { if (cropMode || cropApplied) handleCropMouseMove(e); }}
        onMouseUp={() => { if (cropMode || cropApplied) handleCropMouseUp(); }}
        classList={{ 'drag-over': isDraggingOver() }}
      >
        <video
          id="videoPlayer"
          ref={el => videoEl = el}
          preload="metadata"
          onClick={() => { if (!cropMode) handleTogglePlayPause(); }}
        >
          您的浏览器不支持 HTML5 视频播放。
        </video>

        <div class="video-overlay" id="videoOverlay" style={{ display: playerState.isLoading ? 'flex' : 'none' }}>
          <div class="drop-hint">
            <div class="drop-icon">📂</div>
            <p>拖拽视频文件到这里</p>
            <p>或点击下方按钮选择文件</p>
          </div>
        </div>

        {cropState.mode && (
          <CropOverlay
            cropState={cropState}
            onMouseDown={handleCropMouseDown}
          />
        )}

        {cropState.applied && (
          <button class="exit-crop-btn visible" id="exitCropBtn" title="退出裁剪模式" onClick={handleClearCrop}>✕</button>
        )}
      </div>

      <Controls
        playerState={playerState}
        settings={settingsState}
        controlsHidden={controlsHidden()}
        autoHide={settingsState.autoHide}
        onTogglePlayPause={handleTogglePlayPause}
        onStop={handleStopVideo}
        onOpenFile={handleOpenFile}
        onOpenFolder={handleOpenFolder}
        onToggleFullscreen={handleToggleFullscreen}
        onToggleMute={handleToggleMute}
        onSetVolume={handleSetVolume}
        onSetSpeed={handleSetSpeed}
        onToggleControls={handleToggleControls}
        onTogglePlaylist={() => setPlaylistState('isOpen', !playlistState.isOpen)}
        onToggleCrop={handleToggleCropMode}
        cropActive={cropState.applied}
        onOpenSettings={handleOpenSettings}
        speedMenuOpen={speedMenuOpen()}
        onToggleSpeedMenu={() => setSpeedMenuOpen(!speedMenuOpen())}
        onSeek={handleSeek}
        onProgressDragStart={handleProgressDragStart}
        onProgressDragEnd={handleProgressDragEnd}
      />

      <Playlist
        playlistState={playlistState}
        onSelectItem={(idx) => { setPlaylistState('currentIndex', idx); handleLoadVideo(playlistState.items[idx].path); }}
        onRemoveItem={handleRemoveFromPlaylist}
        onClear={handleClearPlaylist}
        onClose={() => setPlaylistState('isOpen', false)}
      />

      <Settings
        settings={settingsState}
        draft={settingsDraft()}
        isOpen={settingsOpen()}
        onClose={handleCloseSettings}
        onSave={handleSaveSettings}
        onDraftChange={(key, value) => setSettingsDraft(prev => ({ ...prev, [key]: value }))}
      />
    </div>
  );
}
