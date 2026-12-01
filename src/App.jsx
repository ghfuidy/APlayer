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
  displayState, setDisplayState,
  subtitleState, setSubtitleState,
  audioState, setAudioState,
  abState, setAbState,
  getVideoStates,
  throttleSave, saveAllCache,
  open,
  addToPlaylist,
  scanFolder,
  formatTime, clampNum,
  CHANNEL_MODES,
  applyVideoTransform, applyDisplayFilter, applyVideoAspect, updateDisplay,
} from './stores';
import {
  isNativelyPlayable,
  isHlsPath,
  isHttpUrl,
  isTranscodeActive,
  ALL_VIDEO_EXTENSION_LIST,
  startTranscodedPlayback,
  stopTranscodedPlayback,
} from './player/transcode';
import {
  parseSubtitleText,
  findActiveCue,
  subtitleNeedsFfmpeg,
  decodeSubtitleBuffer,
} from './player/subtitle';
import {
  nextFrameTime,
  thumbnailBucket,
  shouldResumePosition,
  abLoopTarget,
} from './player/display';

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
// 当前使用原生 <video> 加载的路径（加载失败时回退到 ffmpeg 转码播放）
let nativeFallbackPath = null;
// 转码媒体错误是否已尝试过一次自动重建（每个视频只重试一次，防止循环）
let mediaErrorRetried = false;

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

// 功能: 进度条缩略图缓存（10秒时间桶 → objectURL）
const thumbCache = new Map();
// 功能: 正在请求中的时间桶（防止 mousemove 重复拉取）
const thumbInflight = new Set();
// 功能: 已创建的缩略图 objectURL（切换视频时统一回收）
let thumbUrls = [];
// 功能: 转码服务地址（缩略图/字幕端点请求用，懒加载缓存）
let mediaBaseUrl = null;
// 功能: 当前视频的探测结果（音轨/字幕轨/帧率）
let currentProbe = null;

/**
 * 把字幕文本绘制到截图画布（模拟叠加层样式：底部居中、描边）
 *
 * @param {CanvasRenderingContext2D} ctx - 画布上下文
 * @param {HTMLCanvasElement} canvas - 目标画布
 * @param {string} text - 字幕文本（可含换行）
 */
function drawSubtitleOnCanvas(ctx, canvas, text) {
  const fontSize = Math.max(16, Math.round(canvas.height * 0.045));
  ctx.font = `600 ${fontSize}px "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  const lines = String(text).split('\n');
  const lineHeight = fontSize * 1.35;
  const margin = Math.round(canvas.height * 0.05);
  lines.forEach((line, i) => {
    const y = canvas.height - margin - (lines.length - 1 - i) * lineHeight;
    ctx.lineWidth = Math.max(2, Math.round(fontSize / 8));
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    ctx.strokeText(line, canvas.width / 2, y);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(line, canvas.width / 2, y);
  });
}

export default function App() {
  let videoEl;
  let videoWrapperEl;

  // 功能: 设置面板展开状态
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  // 功能: 设置面板草稿状态（保存编辑中的设置值）
  const [settingsDraft, setSettingsDraft] = createSignal(null);
  // 功能: 拖拽文件到播放器上方时的高亮状态
  const [isDraggingOver, setIsDraggingOver] = createSignal(false);
  // 状态说明: 控制栏实际显示/隐藏状态（由 autoHide 模式和鼠标位置共同决定）
  const [controlsHidden, setControlsHidden] = createSignal(false);
  // 功能: 进度条悬停缩略图预览 { t, x, url }
  const [preview, setPreview] = createSignal(null);
  // 功能: 当前应显示的字幕文本（由 timeupdate 驱动）
  const [cueText, setCueText] = createSignal('');
  // 功能: 轻量提示消息（截图/字幕/AB 等操作反馈）
  const [toastMsg, setToastMsg] = createSignal('');
  let toastTimer = null;

  // 功能: 显示短暂提示（2.5秒后自动消失）
  function showToast(msg) {
    setToastMsg(msg);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setToastMsg(''), 2500);
  }

  onMount(() => {
    loadSettingsFn();

    // 命令行/文件关联传入的媒体路径：优先打开，且不自动恢复上次自动播放项
    invoke('pending_open_files')
      .then((paths) => {
        const pending = Array.isArray(paths) ? paths.filter(Boolean) : [];
        if (pending.length > 0) {
          restoreCache(false);
          addToPlaylist(pending);
          handleLoadVideo(pending[0]);
        } else {
          restoreCache(true);
        }
      })
      .catch(() => restoreCache(true));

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
    stopTranscodedPlayback();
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
      // AB 循环：到达 B 点自动跳回 A 点
      const abTarget = abLoopTarget(abState, videoEl.currentTime);
      if (abTarget !== null) {
        videoEl.currentTime = abTarget;
      }
      // 字幕 cue 更新（含同步偏移）
      updateSubtitleCue(videoEl.currentTime);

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

      // 旋转 90/270 的适配缩放依赖元素布局尺寸，元数据就绪后重算变换
      applyVideoTransform(videoEl, videoWrapperEl);

      // 记住播放进度：开启且历史位置未接近结尾时恢复
      const currentPath = playlistState.items[playlistState.currentIndex]?.path;
      const state = getVideoStates()[currentPath];
      if (state && shouldResumePosition(state.currentTime, videoEl.duration, settingsState.rememberProgress)) {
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
      // 播放完毕：清除进度，下次从头开始（避免恢复到结尾瞬间又结束）
      saveCurrentStateOnly({ currentTime: 0 });
      throttleSave(saveAllCache);
      if (playlistState.currentIndex < playlistState.items.length - 1) {
        handlePlayNext();
      } else {
        setPlayerState('isPlaying', false);
      }
    });

    videoEl.addEventListener('error', async () => {
      const error = videoEl.error;
      await invoke('log_message', {
        level: 'error',
        message: `视频播放错误: ${error ? `${error.code} ${error.message}` : '未知'}`,
      });
      // 原生加载失败（容器/编码不受 WebView2 支持）时回退到 ffmpeg 转码播放
      if (nativeFallbackPath) {
        const fallbackPath = nativeFallbackPath;
        nativeFallbackPath = null;
        await invoke('log_message', { level: 'info', message: `原生播放失败，回退到 ffmpeg 转码: ${fallbackPath}` });
        await startFfmpegPlayback(fallbackPath);
        return;
      }
      // 转码播放媒体错误（如 MSE 解码竞态）：整体重建一次自动恢复
      if (isTranscodeActive() && !mediaErrorRetried) {
        const path = playlistState.items[playlistState.currentIndex]?.path;
        if (path) {
          mediaErrorRetried = true;
          const saved = getVideoStates()[path]?.currentTime || 0;
          await invoke('log_message', {
            level: 'warn',
            message: `转码媒体错误，自动重建 MediaSource 恢复（start=${saved.toFixed(1)}s）`,
          });
          try {
            await startFfmpegPlayback(path, { startAt: saved });
          } catch (rebuildErr) {
            await invoke('log_message', { level: 'error', message: `重建失败: ${rebuildErr}` });
          }
        }
      }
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
            // 暂停时左右键 = 逐帧（对齐主流播放器习惯），播放时 = 快进快退
            if (videoEl.paused) {
              handleFrameStep(-1);
            } else {
              videoEl.currentTime = Math.max(0, videoEl.currentTime - settingsState.seekBackwardStep);
              saveCurrentStateOnly({ currentTime: videoEl.currentTime });
              throttleSave(saveAllCache);
            }
          }
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (videoEl?.duration) {
            if (videoEl.paused) {
              handleFrameStep(1);
            } else {
              videoEl.currentTime = Math.min(videoEl.duration, videoEl.currentTime + settingsState.seekForwardStep);
              saveCurrentStateOnly({ currentTime: videoEl.currentTime });
              throttleSave(saveAllCache);
            }
          }
          break;
        case 'Comma':
          // , 上一帧
          e.preventDefault();
          handleFrameStep(-1);
          break;
        case 'Period':
          // . 下一帧
          e.preventDefault();
          handleFrameStep(1);
          break;
        case 'KeyA':
          // A 设置 A 点，Shift+A 取消 A-B 循环
          e.preventDefault();
          if (e.shiftKey) handleClearAB();
          else handleSetAB('a');
          break;
        case 'KeyB':
          // B 设置 B 点并启用循环
          e.preventDefault();
          handleSetAB('b');
          break;
        case 'KeyR':
          // R 顺时针旋转 90°
          e.preventDefault();
          handleRotate(90);
          break;
        case 'KeyS':
          // S 截图
          e.preventDefault();
          handleScreenshot();
          break;
        case 'BracketLeft':
          // [ 字幕落后 0.5 秒
          e.preventDefault();
          handleSubtitleOffset(-0.5);
          break;
        case 'BracketRight':
          // ] 字幕提前 0.5 秒
          e.preventDefault();
          handleSubtitleOffset(0.5);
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

// 功能: 设置窗口Resize监听（裁剪应用后窗口大小调整；旋转适配缩放重算）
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
      // 旋转 90/270 的适配缩放依赖容器尺寸，旋转激活时 resize 后重算
      if (displayState.rotation % 180 === 90) {
        applyVideoTransform(videoEl, videoWrapperEl);
      }
    });
  }

  // 功能: 设置点击外部关闭监听（播放列表侧边栏）
  function setupClickOutsideListener() {
    document.addEventListener('click', (e) => {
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
  // autoLoad=false 时只恢复列表与状态，不自动开始播放（命令行打开文件时使用）
  function restoreCache(autoLoad = true) {
    let cache = null;
    if (settingsState.cacheToFile) {
      loadCacheFromFile().then(fileCache => {
        if (fileCache) {
          cache = fileCache;
          applyRestoredCache(cache, autoLoad);
        } else {
          cache = loadCache();
          if (cache) applyRestoredCache(cache, autoLoad);
        }
      });
    } else {
      cache = loadCache();
      if (cache) applyRestoredCache(cache, autoLoad);
    }
  }

// 功能: 将缓存数据应用到播放列表和视频状态
  function applyRestoredCache(cache, autoLoad = true) {
    const restoredPlaylist = cache.playlist || [];
    const videoStates = getVideoStates();
    Object.keys(videoStates).forEach(k => delete videoStates[k]);
    Object.assign(videoStates, cache.videoStates || {});
    setPlaylistState({ items: restoredPlaylist, currentIndex: cache.currentIndex >= 0 ? cache.currentIndex : -1 });
    if (autoLoad && restoredPlaylist.length > 0 && cache.currentIndex >= 0) {
      const idx = Math.min(cache.currentIndex, restoredPlaylist.length - 1);
      handleLoadVideo(restoredPlaylist[idx].path, true);
    }
  }

// 功能: 通过后端 ffmpeg 转码流（MSE）播放任意格式视频
  // restartOpts.startAt 显式指定起播点（音轨切换/声道切换时从当前时间重启）
  async function startFfmpegPlayback(filePath, restartOpts = {}) {
    const status = await invoke('media_server_status');
    if (!status.available) {
      const msg = `无法播放该格式：${status.error || 'ffmpeg 转码服务不可用'}`;
      await invoke('log_message', { level: 'error', message: msg });
      alert(msg);
      return;
    }
    mediaBaseUrl = status.base_url || status.baseUrl || null;
    const state = getVideoStates()[filePath];
    const startAt = restartOpts.startAt !== undefined
      ? restartOpts.startAt
      : (shouldResumePosition(state?.currentTime, currentProbe?.duration || 0, settingsState.rememberProgress)
          ? state.currentTime
          : 0);
    // 与 loadedmetadata 的进度恢复保持一致（否则会被旧的保存值拉回）
    if (restartOpts.startAt !== undefined) {
      saveCurrentStateOnly({ currentTime: startAt });
    }
    await startTranscodedPlayback(videoEl, filePath, {
      // Rust 端 serde 字段为 snake_case（base_url），兼容 camelCase 以防序列化策略变化
      baseUrl: status.base_url || status.baseUrl,
      startAt,
      probe: currentProbe,
      hwAccel: settingsState.hwAccel,
      videoCopy: settingsState.videoCopy,
      audioStream: audioState.selected,
      channelMode: settingsState.channelMode,
      onError: (message) => {
        invoke('log_message', { level: 'error', message: `转码播放错误: ${message}` });
        setPlayerState('videoTitle', `播放出错: ${message}`);
      },
      onLog: (level, message) => {
        invoke('log_message', { level, message: `[转码] ${message}` });
      },
    });
  }

// 功能: 加载指定路径的视频（本地文件或 http(s) URL；HLS/Web容器/转码三路）
  async function handleLoadVideo(filePath, restoreState = false) {
    // 关键处理: 无论是否处于裁剪模式，加载新视频时都清除裁剪变换
    // 防止上一次裁剪的 CSS 变换残留影响新视频（旋转/镜像为全局设置，保留）
    if (videoEl) {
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
    setCropState({ mode: false, applied: false, selection: null, selectionNorm: null, transform: null });

    // 重置与文件相关的状态：字幕轨/音轨/AB 循环/帧率/探测结果
    setSubtitleState({ tracks: [], selected: null, external: null, cues: [] });
    setAudioState({ tracks: [], selected: null });
    setAbState({ a: null, b: null, active: false });
    setCueText('');
    setPlayerState('fps', 0);
    currentProbe = null;

    // 回收上一个视频的缩略图缓存
    thumbCache.clear();
    thumbInflight.clear();
    thumbUrls.forEach((u) => URL.revokeObjectURL(u));
    thumbUrls = [];
    setPreview(null);

    setPlayerState({ isLoading: true, videoTitle: '加载中...' });
    const overlay = document.getElementById('videoOverlay');
    if (overlay) overlay.style.display = 'flex';

    try {
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
      stopTranscodedPlayback();
      nativeFallbackPath = null;
      mediaErrorRetried = false;

      const isUrl = isHttpUrl(filePath);
      // 规范化路径：本地路径反斜杠转正斜杠（Windows路径兼容）；URL 原样保留
      const normalizedPath = isUrl ? filePath : filePath.replace(/\\/g, '/');

      // 探测媒体信息（时长/编码/音轨/字幕轨/帧率），失败不阻断播放
      try {
        currentProbe = await invoke('probe_media', { path: normalizedPath });
        setPlayerState('fps', currentProbe?.fps || 0);
        setSubtitleState('tracks', currentProbe?.subtitle_streams || []);
        setAudioState('tracks', currentProbe?.audio_streams || []);
        await invoke('log_message', {
          level: 'info',
          message: `探测: video=${currentProbe?.video_codec} audio=${currentProbe?.audio_codec} fps=${currentProbe?.fps} 音轨=${currentProbe?.audio_streams?.length || 0} 字幕轨=${currentProbe?.subtitle_streams?.length || 0}`,
        });
      } catch (probeErr) {
        await invoke('log_message', { level: 'warn', message: `媒体探测失败(不阻断): ${probeErr}` });
      }

      const videoInfo = await invoke('get_video_path', { path: normalizedPath });
      const assetUrl = isUrl ? normalizedPath : convertFileSrc(normalizedPath);
      await invoke('log_message', { level: 'info', message: `Asset URL: ${assetUrl}` });

      if (isHlsPath(normalizedPath)) {
        if (Hls.isSupported()) {
          let sourceUrl = normalizedPath;
          if (!isUrl) {
            // 本地 m3u8：重写其中的相对 .ts 引用为 asset 协议绝对地址
            const dirPath = normalizedPath.substring(0, normalizedPath.lastIndexOf('/'));
            const response = await fetch(assetUrl);
            let m3u8Content = await response.text();
            m3u8Content = m3u8Content.replace(/^([^#\n][^\n]*\.ts)$/gm, (match) => {
              const localPath = dirPath + '/' + match;
              return convertFileSrc(localPath);
            });
            const blob = new Blob([m3u8Content], { type: 'application/vnd.apple.mpegurl' });
            sourceUrl = URL.createObjectURL(blob);
          }
          hlsInstance = new Hls();
          hlsInstance.loadSource(sourceUrl);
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
      } else if (isUrl && !isNativelyPlayable(normalizedPath)) {
        // 远程非 Web 容器地址：交给后端 ffmpeg 拉流（ffmpeg 原生支持 http/https）
        await startFfmpegPlayback(filePath);
      } else if (isNativelyPlayable(normalizedPath)) {
        // Web 容器（mp4/webm/ogg/mov 等）直接用原生 <video> 加载；
        // 若编码不受支持（如 HEVC），error 事件会回退到 ffmpeg 转码播放
        nativeFallbackPath = filePath;
        videoEl.src = assetUrl;
      } else {
        // avi/mkv/wmv/flv/ts 等 WebView2 无法解封装的格式：
        // 通过后端 ffmpeg 转码为 fMP4 流，用 MSE 播放
        await startFfmpegPlayback(filePath);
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
    } finally {
      setPlayerState('isLoading', false);
      // 重新应用画面变换（裁剪已清空，保留旋转/镜像）与滤镜/宽高比
      if (videoEl && videoWrapperEl) {
        applyVideoTransform(videoEl, videoWrapperEl);
        applyDisplayFilter(videoEl);
        applyVideoAspect(videoEl);
      }
    }
  }

// 功能: 打开文件选择对话框并加载选中的视频
  async function handleOpenFile() {
    try {
      const selected = await open({
        multiple: true,
        filters: [{
          name: 'Video',
          extensions: ALL_VIDEO_EXTENSION_LIST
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
        stopTranscodedPlayback();
        nativeFallbackPath = null;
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
    stopTranscodedPlayback();
    nativeFallbackPath = null;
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

  // ========== 逐帧 / A-B 循环 ==========

  // 功能: 逐帧步进（暂停状态下 ±1 帧，帧率来自媒体探测）
  function handleFrameStep(dir) {
    if (!videoEl || !videoEl.duration) return;
    if (!videoEl.paused) videoEl.pause();
    const fps = playerState.fps || currentProbe?.fps || 25;
    const t = nextFrameTime(videoEl.currentTime, fps, dir, videoEl.duration);
    videoEl.currentTime = t;
    setPlayerState('currentTime', t);
    updateSubtitleCue(t);
    saveCurrentStateOnly({ currentTime: t });
    throttleSave(saveAllCache);
  }

  // 功能: 设置 A/B 点（A → B 后启用循环）
  function handleSetAB(which) {
    if (!videoEl || !videoEl.duration) return;
    const t = videoEl.currentTime;
    if (which === 'a') {
      const bValid = abState.b !== null && t < abState.b;
      setAbState({ a: t, active: bValid });
      showToast(bValid ? `A-B 循环: ${formatTime(t)} → ${formatTime(abState.b)}` : `A 点已设置 ${formatTime(t)}`);
    } else {
      if (abState.a === null) {
        showToast('请先设置 A 点');
        return;
      }
      if (t <= abState.a + 0.1) {
        showToast('B 点需晚于 A 点');
        return;
      }
      setAbState({ b: t, active: true });
      showToast(`A-B 循环: ${formatTime(abState.a)} → ${formatTime(t)}`);
    }
  }

  // 功能: 取消 A-B 循环
  function handleClearAB() {
    if (abState.a === null && abState.b === null) return;
    setAbState({ a: null, b: null, active: false });
    showToast('已取消 A-B 循环');
  }

  // 功能: A-B 按钮统一入口（未设A→设A；已设A未设B→设B；循环中→取消）
  function handleABButton() {
    if (abState.active) handleClearAB();
    else if (abState.a === null) handleSetAB('a');
    else handleSetAB('b');
  }

  // ========== 画面：旋转 / 镜像 / 宽高比 / 亮度对比度饱和度 ==========

  // 功能: 顺时针旋转（默认 90°）
  function handleRotate(delta = 90) {
    const next = (((displayState.rotation + delta) % 360) + 360) % 360;
    updateDisplay({ rotation: next }, videoEl, videoWrapperEl);
    showToast(`旋转 ${next}°`);
  }

  // 功能: 水平/垂直镜像切换
  function handleMirror(axis) {
    if (axis === 'h') updateDisplay({ mirrorH: !displayState.mirrorH }, videoEl, videoWrapperEl);
    else updateDisplay({ mirrorV: !displayState.mirrorV }, videoEl, videoWrapperEl);
  }

  // 功能: 宽高比模式切换（原始比例 / 铺满窗口）
  function handleAspect(mode) {
    updateDisplay({ aspect: mode }, videoEl, videoWrapperEl);
    showToast(mode === 'fill' ? '铺满窗口' : '原始比例');
  }

  // 功能: 画面调节（亮度/对比度/饱和度，50-200 范围）
  function handleAdjust(key, value) {
    const ranges = { brightness: [50, 150], contrast: [50, 150], saturation: [0, 200] };
    const [min, max] = ranges[key] || [0, 200];
    updateDisplay({ [key]: clampNum(value, min, max, 100) }, videoEl, videoWrapperEl);
  }

  // 功能: 重置画面调节为默认值
  function handleResetAdjust() {
    updateDisplay({ brightness: 100, contrast: 100, saturation: 100 }, videoEl, videoWrapperEl);
    showToast('画面调节已重置');
  }

  // ========== 字幕 ==========

  // 功能: 按当前时间与同步偏移刷新字幕 cue 文本
  function updateSubtitleCue(time) {
    if (!subtitleState.visible) {
      if (cueText() !== '') setCueText('');
      return;
    }
    const cue = findActiveCue(subtitleState.cues, time, subtitleState.offset);
    const text = cue ? cue.text : '';
    if (text !== cueText()) setCueText(text);
  }

  // 功能: 打开对话框选择外挂字幕（srt/ass/ssa/vtt）
  async function handleLoadSubtitle() {
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Subtitle', extensions: ['srt', 'ass', 'ssa', 'vtt'] }],
      });
      if (!selected) return;
      const path = Array.isArray(selected) ? selected[0] : selected;
      await loadSubtitleFromPath(path);
    } catch (err) {
      await invoke('log_message', { level: 'error', message: `加载字幕错误: ${err}` });
      showToast(`加载字幕失败: ${err}`);
    }
  }

  // 功能: 加载外挂字幕（srt/vtt 本地直读；ass/ssa 经后端 ffmpeg 转 WebVTT）
  async function loadSubtitleFromPath(path) {
    const name = path.split(/[\\/]/).pop();
    let text;
    if (subtitleNeedsFfmpeg(path)) {
      const status = await invoke('media_server_status');
      if (!status.available) throw new Error('ffmpeg 服务不可用');
      const base = status.base_url || status.baseUrl;
      const resp = await fetch(`${base}/subtitle?path=${encodeURIComponent(path)}`);
      if (!resp.ok) throw new Error(`字幕转换失败: HTTP ${resp.status}`);
      text = await resp.text();
    } else {
      const assetUrl = isHttpUrl(path) ? path : convertFileSrc(path.replace(/\\/g, '/'));
      const resp = await fetch(assetUrl);
      if (!resp.ok) throw new Error(`读取字幕失败: HTTP ${resp.status}`);
      // 按字节解码：中文 SRT 常见 GBK 编码，UTF-8 失败时自动回退
      text = decodeSubtitleBuffer(await resp.arrayBuffer());
    }
    const cues = parseSubtitleText(text);
    if (cues.length === 0) throw new Error('字幕解析结果为空');
    setSubtitleState({ external: { path, name }, cues, visible: true });
    updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
    showToast(`已加载字幕 ${name}（${cues.length} 条）`);
  }

  // 功能: 选择内嵌字幕轨（后端 ffmpeg 抽取为 WebVTT；null=关闭）
  function handleSelectSubtitleTrack(index) {
    if (index === null || index === undefined) {
      setSubtitleState({ selected: null, cues: [] });
      updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
      showToast('已关闭内嵌字幕');
      return;
    }
    const track = subtitleState.tracks.find((t) => t.index === index);
    if (!track) return;
    if (!track.text) {
      showToast('该字幕轨为图形字幕（PGS/DVD），暂不支持');
      return;
    }
    (async () => {
      try {
        const status = await invoke('media_server_status');
        if (!status.available) throw new Error('ffmpeg 服务不可用');
        const base = status.base_url || status.baseUrl;
        const path = playlistState.items[playlistState.currentIndex]?.path;
        if (!path) return;
        const resp = await fetch(
          `${base}/subtitle?path=${encodeURIComponent(path)}&stream=${index}`
        );
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const cues = parseSubtitleText(await resp.text());
        setSubtitleState({ selected: index, cues, visible: true });
        updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
        showToast(`内嵌字幕 #${index}（${cues.length} 条）`);
      } catch (err) {
        showToast(`提取内嵌字幕失败: ${err}`);
      }
    })();
  }

  // 功能: 字幕同步偏移 ±0.5 秒（>0 提前，<0 落后）
  function handleSubtitleOffset(delta) {
    const next = Math.round((subtitleState.offset + delta) * 100) / 100;
    if (next < -30 || next > 30) return;
    setSubtitleState('offset', next);
    updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
    showToast(`字幕同步 ${next >= 0 ? '+' : ''}${next}s（${next > 0 ? '提前' : next < 0 ? '落后' : '已复位'}）`);
  }

  // 功能: 字幕显示开关
  function handleToggleSubtitleVisible() {
    setSubtitleState('visible', !subtitleState.visible);
    updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
  }

  // 功能: 清除字幕（外挂 + 内嵌 + cue 全部清空）
  function handleClearSubtitle() {
    setSubtitleState({ external: null, selected: null, cues: [] });
    updateSubtitleCue(videoEl ? videoEl.currentTime : 0);
    showToast('已清除字幕');
  }

  // 功能: 字幕字号 ±2px（14-48）
  function handleSubtitleFontSize(delta) {
    setSettingsState('subtitleFontSize', clampNum(settingsState.subtitleFontSize + delta, 14, 48, 22));
    saveSettingsFn();
  }

  // ========== 音轨 ==========

  // 功能: 切换音轨（转码路径重启拉流；原生路径转为 ffmpeg 直通播放）
  async function handleSelectAudioTrack(index) {
    setAudioState('selected', index);
    const path = playlistState.items[playlistState.currentIndex]?.path;
    if (!path) return;
    const track = audioState.tracks.find((t) => t.index === index);
    showToast(`音轨: ${track ? `#${track.index} ${track.codec}${track.lang ? ` (${track.lang})` : ''}` : '默认'}`);
    try {
      if (isTranscodeActive()) {
        // 已在转码：从当前时间重启拉流（音轨为 /stream 启动参数）
        await startFfmpegPlayback(path, { startAt: videoEl?.currentTime || 0 });
      } else {
        // 原生播放无法换轨：转为 ffmpeg 播放（h264 直通开销极低）
        await startFfmpegPlayback(path);
      }
    } catch (err) {
      showToast(`切换音轨失败: ${err}`);
    }
  }

  // 功能: 声道模式切换（立体声/原始/单声道/左右声道；转码路径即时生效）
  async function handleSetChannelMode(mode) {
    if (!CHANNEL_MODES.includes(mode)) return;
    setSettingsState('channelMode', mode);
    saveSettingsFn();
    const label = { orig: '原始', stereo: '立体声', mono: '单声道', left: '左声道', right: '右声道' }[mode] || mode;
    const path = playlistState.items[playlistState.currentIndex]?.path;
    if (isTranscodeActive() && path) {
      showToast(`声道: ${label}（重启流生效）`);
      try {
        await startFfmpegPlayback(path, { startAt: videoEl?.currentTime || 0 });
      } catch (err) {
        showToast(`声道切换失败: ${err}`);
      }
    } else {
      showToast(`声道: ${label}（转码播放时生效）`);
    }
  }

  // ========== 截图 ==========

  // 功能: 截图（含旋转/镜像/字幕合成 → 保存到视频同目录，可选复制剪贴板）
  async function handleScreenshot() {
    const video = videoEl;
    if (!video || !video.videoWidth) {
      showToast('没有可截取的画面');
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const rot = (((Math.round(displayState.rotation) % 360) + 360) % 360);
      const swap = rot % 180 === 90;
      canvas.width = swap ? vh : vw;
      canvas.height = swap ? vw : vh;
      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      if (displayState.mirrorH) ctx.scale(-1, 1);
      if (displayState.mirrorV) ctx.scale(1, -1);
      if (rot) ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(video, -vw / 2, -vh / 2, vw, vh);
      ctx.restore();

      // 字幕合成（可选）
      if (settingsState.shotWithSubtitle && cueText()) {
        drawSubtitleOnCanvas(ctx, canvas, cueText());
      }

      const useJpeg = settingsState.screenshotFormat === 'jpeg';
      const mime = useJpeg ? 'image/jpeg' : 'image/png';
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图像编码失败'))), mime, 0.92)
      );

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const base = (playerState.videoTitle || 'screenshot')
        .replace(/\.[^.]+$/, '')
        .replace(/[\\/:*?"<>|]/g, '_');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const ext = useJpeg ? 'jpg' : 'png';
      const name = `${base}_${stamp}.${ext}`;
      const currentPath = playlistState.items[playlistState.currentIndex]?.path || '';
      const saved = await invoke('save_screenshot', {
        data: bytes,
        contextPath: currentPath,
        fileName: name,
      });
      showToast(`截图已保存: ${saved}`);

      if (settingsState.shotClipboard) {
        try {
          // 剪贴板对图片仅稳定支持 image/png
          const pngBlob = useJpeg
            ? await new Promise((r) => canvas.toBlob(r, 'image/png'))
            : blob;
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
          showToast('截图已复制到剪贴板');
        } catch (clipErr) {
          showToast(`复制到剪贴板失败: ${clipErr}`);
        }
      }
    } catch (err) {
      showToast(`截图失败: ${err}`);
    }
  }

  // ========== 打开 URL ==========

  // 功能: 打开网络视频地址（http/https，支持 m3u8 与转码格式）
  function handleOpenUrl() {
    const input = prompt('输入视频地址（http/https，支持 m3u8）');
    if (!input) return;
    const url = input.trim();
    if (!/^https?:\/\//i.test(url)) {
      showToast('请输入以 http(s):// 开头的地址');
      return;
    }
    addToPlaylist([url]);
    const idx = playlistState.items.findIndex((item) => item.path === url);
    if (idx >= 0) {
      setPlaylistState('currentIndex', idx);
      handleLoadVideo(url);
    }
  }

  // ========== 进度条缩略图预览 ==========

  // 功能: 进度条悬停时显示缩略图（10秒桶缓存，懒加载 /thumbnail 端点）
  async function handleProgressHover(time, x) {
    if (!settingsState.hoverPreview || !playlistState.items[playlistState.currentIndex]) return;
    if (!isFinite(time) || time < 0) return;
    const bucket = thumbnailBucket(time);
    let url = thumbCache.get(bucket);
    if (!url) {
      if (thumbInflight.has(bucket)) return;
      thumbInflight.add(bucket);
      try {
        if (!mediaBaseUrl) {
          const status = await invoke('media_server_status');
          if (!status.available) return;
          mediaBaseUrl = status.base_url || status.baseUrl;
        }
        const path = playlistState.items[playlistState.currentIndex].path;
        const resp = await fetch(
          `${mediaBaseUrl}/thumbnail?path=${encodeURIComponent(path)}&t=${bucket}&w=160`
        );
        if (!resp.ok) return;
        const objectUrl = URL.createObjectURL(await resp.blob());
        thumbUrls.push(objectUrl);
        thumbCache.set(bucket, objectUrl);
        url = objectUrl;
      } catch {
        return;
      } finally {
        thumbInflight.delete(bucket);
      }
    }
    setPreview({ t: bucket, x, url });
  }

  // 功能: 进度条移出时隐藏缩略图
  function handleProgressLeave() {
    setPreview(null);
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
      videoEl.style.transition = '';
      // 重新组合剩余变换（旋转/镜像等画面状态保留）
      applyVideoTransform(videoEl, videoWrapperEl);
    }
    if (preCropSize) {
      const win = getCurrentWindow();
      win.setSize(new PhysicalSize(preCropSize.w, preCropSize.h));
      preCropSize = null;
    }
    setCropState({ mode: false, applied: false, selection: null, selectionNorm: null, transform: null });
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
    // 草稿 = 当前全部设置的浅拷贝（弹窗内修改，保存后才写入真实状态）
    setSettingsDraft({ ...settingsState });
    setSettingsOpen(true);
  }

  function handleCloseSettings() {
    setSettingsOpen(false);
    setSettingsDraft(null);
  }

  // 功能: 保存设置（patch 为弹窗收集的全部可编辑字段）
  function handleSaveSettings(patch) {
    if (!patch) {
      handleCloseSettings();
      return;
    }
    const forward = Number(patch.seekForwardStep);
    const backward = Number(patch.seekBackwardStep);
    if (!isFinite(forward) || forward < 5 || forward > 300 ||
        !isFinite(backward) || backward < 5 || backward > 300) {
      alert('快进/后退幅度必须在 5 秒到 300 秒之间');
      return;
    }
    setSettingsState({
      seekForwardStep: Math.round(forward),
      seekBackwardStep: Math.round(backward),
      cacheToFile: !!patch.cacheToFile,
      hwAccel: patch.hwAccel !== false,
      videoCopy: patch.videoCopy !== false,
      rememberProgress: patch.rememberProgress !== false,
      channelMode: ['orig', 'stereo', 'mono', 'left', 'right'].includes(patch.channelMode)
        ? patch.channelMode : 'stereo',
      hoverPreview: patch.hoverPreview !== false,
      screenshotFormat: patch.screenshotFormat === 'jpeg' ? 'jpeg' : 'png',
      shotWithSubtitle: patch.shotWithSubtitle !== false,
      shotClipboard: !!patch.shotClipboard,
      subtitleFontSize: clampNum(patch.subtitleFontSize, 14, 48, 22),
      autoHide: settingsState.autoHide,
    });
    saveSettingsFn();
    showToast('设置已保存');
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

        {/* 字幕叠加层（位于视频之上、控制栏之下，pointer-events 穿透） */}
        <div
          class="subtitle-overlay"
          classList={{ show: !!cueText() && subtitleState.visible }}
          style={`font-size: ${settingsState.subtitleFontSize}px`}
        >
          {cueText()}
        </div>

        {/* 轻量操作提示（截图/字幕/AB 等反馈） */}
        <div class="toast" classList={{ show: !!toastMsg() }}>{toastMsg()}</div>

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
        subtitleState={subtitleState}
        audioState={audioState}
        displayState={displayState}
        abState={abState}
        preview={preview()}
        onTogglePlayPause={handleTogglePlayPause}
        onStop={handleStopVideo}
        onOpenFile={handleOpenFile}
        onOpenFolder={handleOpenFolder}
        onOpenUrl={handleOpenUrl}
        onFrameStep={handleFrameStep}
        onABButton={handleABButton}
        onClearAB={handleClearAB}
        onToggleFullscreen={handleToggleFullscreen}
        onToggleMute={handleToggleMute}
        onSetVolume={handleSetVolume}
        onSetSpeed={handleSetSpeed}
        onToggleControls={handleToggleControls}
        onTogglePlaylist={() => setPlaylistState('isOpen', !playlistState.isOpen)}
        onToggleCrop={handleToggleCropMode}
        cropActive={cropState.applied}
        onOpenSettings={handleOpenSettings}
        onSeek={handleSeek}
        onProgressDragStart={handleProgressDragStart}
        onProgressDragEnd={handleProgressDragEnd}
        onPreviewHover={handleProgressHover}
        onPreviewLeave={handleProgressLeave}
        onLoadSubtitle={handleLoadSubtitle}
        onSelectSubtitleTrack={handleSelectSubtitleTrack}
        onClearSubtitle={handleClearSubtitle}
        onSubtitleOffset={handleSubtitleOffset}
        onSubtitleResetOffset={() => handleSubtitleOffset(-subtitleState.offset)}
        onToggleSubtitleVisible={handleToggleSubtitleVisible}
        onSubtitleFontSize={handleSubtitleFontSize}
        onSelectAudioTrack={handleSelectAudioTrack}
        onSetChannelMode={handleSetChannelMode}
        onRotate={handleRotate}
        onMirror={handleMirror}
        onAspect={handleAspect}
        onAdjust={handleAdjust}
        onResetAdjust={handleResetAdjust}
        onScreenshot={handleScreenshot}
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
      />
    </div>
  );
}
