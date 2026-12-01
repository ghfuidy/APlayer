import { createSignal, createEffect, onCleanup } from 'solid-js';
import { formatTime } from '../stores';

// 功能: 播放控制栏组件
// Props:
//   playerState - 播放状态（isPlaying, currentTime, duration, volume, isMuted, playbackRate, videoTitle）
//   settings - 设置状态（autoHide, channelMode, subtitleFontSize 等）
//   subtitleState/audioState/displayState/abState - 字幕/音轨/画面/AB 状态
//   preview - 进度条缩略图预览 { t, x, url }
//   on* - 各操作回调（见下方调用处）
export default function Controls(props) {
  // 状态说明: 当前展开的弹出菜单（speed/subtitle/audio/video，null=全关）
  const [openMenu, setOpenMenu] = createSignal(null);
  let rootRef;

  // 关键处理: 菜单展开时点击外部区域自动关闭
  createEffect(() => {
    if (openMenu()) {
      const handleClickOutside = (e) => {
        if (rootRef && !rootRef.contains(e.target)) {
          setOpenMenu(null);
        }
      };
      document.addEventListener('click', handleClickOutside);
      onCleanup(() => document.removeEventListener('click', handleClickOutside));
    }
  });

  const toggleMenu = (name) => (e) => {
    e.stopPropagation();
    setOpenMenu(openMenu() === name ? null : name);
  };
  const closeMenu = () => setOpenMenu(null);

  const speedOptions = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const sub = props.subtitleState;
  const disp = props.displayState;
  const ab = props.abState;
  const audio = props.audioState;

  // 功能: 进度条悬停 → 计算时间与横向位置，请求缩略图预览
  const handleProgressHover = (e) => {
    const bar = e.currentTarget.querySelector('.progress-bar');
    if (!bar || !props.playerState.duration) return;
    const barRect = bar.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - barRect.left) / barRect.width));
    const containerRect = e.currentTarget.getBoundingClientRect();
    props.onPreviewHover?.(frac * props.playerState.duration, e.clientX - containerRect.left);
  };

  const channelOptions = [
    ['orig', '原始'],
    ['stereo', '立体声'],
    ['mono', '单声道'],
    ['left', '左声道'],
    ['right', '右声道'],
  ];

  return (
    <div class="controls" classList={{ hidden: props.controlsHidden }} ref={rootRef}>
      <div
        class="progress-container"
        onMouseMove={handleProgressHover}
        onMouseLeave={() => props.onPreviewLeave?.()}
      >
        <input
          type="range"
          id="progressBar"
          class="progress-bar"
          min="0"
          max="100"
          value={0}
          style={{ '--progress': '0%' }}
          onInput={(e) => props.onSeek(parseFloat(e.target.value))}
          onMouseDown={() => props.onProgressDragStart?.()}
          onMouseUp={() => props.onProgressDragEnd?.()}
        />
        {/* 悬停缩略图预览 */}
        {props.preview && (
          <div class="thumb-preview" style={{ left: `${props.preview.x}px` }}>
            <img src={props.preview.url} alt="" />
            <span class="thumb-time">{formatTime(props.preview.t)}</span>
          </div>
        )}
        <div class="progress-time">
          <span id="currentTime">{formatTime(props.playerState.currentTime)}</span>
          <span>/</span>
          <span id="duration">{formatTime(props.playerState.duration)}</span>
        </div>
        {/* A-B 循环指示 */}
        {ab.a !== null && (
          <span class="ab-chip" classList={{ active: ab.active }}>
            A {formatTime(ab.a)}
            {ab.b !== null ? ` → B ${formatTime(ab.b)}` : ' → ?'}
            <button class="ab-chip-close" title="取消 A-B 循环" onClick={props.onClearAB}>✕</button>
          </span>
        )}
      </div>

      <div class="controls-row">
        <div class="left-controls">
          <button class="btn" id="openFileBtn" title="打开文件" onClick={props.onOpenFile}>＋</button>
          <button class="btn" id="openFolderBtn" title="打开文件夹" onClick={props.onOpenFolder}>📁</button>
          <button class="btn" id="openUrlBtn" title="打开网络地址 (http/https/m3u8)" onClick={props.onOpenUrl}>🔗</button>
          <button class="btn" id="framePrevBtn" title="上一帧 (暂停时 ← 或 ,)" onClick={() => props.onFrameStep?.(-1)}>◀|</button>
          <button class="btn" id="frameNextBtn" title="下一帧 (暂停时 → 或 .)" onClick={() => props.onFrameStep?.(1)}>|▶</button>
          <button class="btn" id="playPauseBtn" title={props.playerState.isPlaying ? '暂停' : '播放'} onClick={props.onTogglePlayPause}>
            {props.playerState.isPlaying ? '⏸' : '▶'}
          </button>
          <button class="btn" id="stopBtn" title="停止" onClick={props.onStop}>⏹</button>
          <button
            class="btn"
            id="abLoopBtn"
            classList={{ active: ab.active, pending: ab.a !== null && !ab.active }}
            title="A-B 循环（A 设起点，B 设终点，Shift+A 取消）"
            onClick={props.onABButton}
          >
            A-B
          </button>
          <button class="btn" id="playlistBtn" title="播放列表" onClick={props.onTogglePlaylist}>☰</button>
        </div>

        <div class="center-controls">
          <span id="videoTitle" class="video-title">{props.playerState.videoTitle || '未加载视频'}</span>
        </div>

        <div class="right-controls">
          <div class="volume-control">
            <button
              class="btn"
              id="muteBtn"
              title={props.playerState.isMuted ? '取消静音' : '静音'}
              onClick={props.onToggleMute}
            >
              {props.playerState.isMuted || props.playerState.volume === 0 ? '🔇' : '🔊'}
            </button>
            <input
              type="range"
              id="volumeBar"
              class="volume-bar"
              min="0"
              max="100"
              value={props.playerState.volume}
              style={{ '--volume-progress': `${props.playerState.volume}%` }}
              onInput={(e) => props.onSetVolume(parseFloat(e.target.value))}
            />
          </div>

          {/* 字幕菜单 */}
          <div class="menu-anchor">
            <button
              class="btn"
              id="subtitleBtn"
              classList={{ active: sub.visible && (sub.selected !== null || sub.external !== null) }}
              title="字幕（外挂/内嵌/同步/字号）"
              onClick={toggleMenu('subtitle')}
            >
              字
            </button>
            {openMenu() === 'subtitle' && (
              <div class="pop-menu" onClick={(e) => e.stopPropagation()}>
                <div class="menu-title">字幕</div>
                <div class="menu-item" onClick={() => { props.onToggleSubtitleVisible(); }}>
                  {sub.visible ? '隐藏字幕' : '显示字幕'}
                </div>
                <div class="menu-sep" />
                <div class="menu-label">内嵌字幕</div>
                {sub.tracks.length === 0 && <div class="menu-item disabled">无内嵌字幕轨</div>}
                {sub.tracks.map((t) => (
                  <div
                    class="menu-item"
                    classList={{ active: sub.selected === t.index, disabled: !t.text }}
                    title={t.text ? `流 #${t.index}` : '图形字幕（PGS/DVD）暂不支持'}
                    onClick={() => { if (t.text) { props.onSelectSubtitleTrack(t.index); closeMenu(); } }}
                  >
                    {t.lang || t.codec} · {t.codec} #{t.index}
                    {!t.text ? ' (图形)' : ''}
                  </div>
                ))}
                {sub.selected !== null && (
                  <div class="menu-item" onClick={() => { props.onSelectSubtitleTrack(null); closeMenu(); }}>
                    关闭内嵌字幕
                  </div>
                )}
                <div class="menu-sep" />
                <div class="menu-label">外挂字幕</div>
                {sub.external && (
                  <div class="menu-item" title={sub.external.path} onClick={() => { props.onClearSubtitle(); }}>
                    {sub.external.name} ✕
                  </div>
                )}
                <div class="menu-item" onClick={() => { props.onLoadSubtitle(); closeMenu(); }}>
                  加载外挂字幕…
                </div>
                <div class="menu-sep" />
                <div class="menu-label">
                  同步 {sub.offset > 0 ? '+' : ''}{sub.offset}s
                </div>
                <div class="menu-row">
                  <button class="menu-btn" title="字幕落后 0.5 秒" onClick={() => props.onSubtitleOffset(-0.5)}>−0.5</button>
                  <button class="menu-btn" title="字幕同步复位" onClick={props.onSubtitleResetOffset}>↺</button>
                  <button class="menu-btn" title="字幕提前 0.5 秒" onClick={() => props.onSubtitleOffset(0.5)}>+0.5</button>
                </div>
                <div class="menu-label">字号 {props.settings.subtitleFontSize}px</div>
                <div class="menu-row">
                  <button class="menu-btn" title="缩小字号" onClick={() => props.onSubtitleFontSize(-2)}>A−</button>
                  <button
                    class="menu-btn"
                    title="复位字号"
                    onClick={() => props.onSubtitleFontSize(22 - props.settings.subtitleFontSize)}
                  >
                    ↺
                  </button>
                  <button class="menu-btn" title="放大字号" onClick={() => props.onSubtitleFontSize(2)}>A＋</button>
                </div>
              </div>
            )}
          </div>

          {/* 音轨菜单 */}
          <div class="menu-anchor">
            <button
              class="btn"
              id="audioBtn"
              classList={{ active: audio.selected !== null || props.settings.channelMode !== 'stereo' }}
              title="音轨与声道"
              onClick={toggleMenu('audio')}
            >
              音
            </button>
            {openMenu() === 'audio' && (
              <div class="pop-menu" onClick={(e) => e.stopPropagation()}>
                <div class="menu-title">音轨</div>
                {audio.tracks.length === 0 && <div class="menu-item disabled">无音轨</div>}
                {audio.tracks.map((t) => (
                  <div
                    class="menu-item"
                    classList={{
                      active:
                        audio.selected === t.index ||
                        (audio.selected === null && t.index === audio.tracks[0]?.index),
                    }}
                    onClick={() => { props.onSelectAudioTrack(t.index); closeMenu(); }}
                  >
                    #{t.index} {t.codec}
                    {t.channels ? ` · ${t.channels}ch` : ''}
                    {t.lang ? ` · ${t.lang}` : ''}
                  </div>
                ))}
                <div class="menu-sep" />
                <div class="menu-label">声道</div>
                {channelOptions.map(([value, label]) => (
                  <div
                    class="menu-item"
                    classList={{ active: props.settings.channelMode === value }}
                    onClick={() => { props.onSetChannelMode(value); closeMenu(); }}
                  >
                    {label}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 画面菜单 */}
          <div class="menu-anchor">
            <button
              class="btn"
              id="videoAdjustBtn"
              classList={{
                active:
                  disp.rotation !== 0 ||
                  disp.mirrorH ||
                  disp.mirrorV ||
                  disp.brightness !== 100 ||
                  disp.contrast !== 100 ||
                  disp.saturation !== 100,
              }}
              title="画面（旋转/镜像/比例/亮度对比度饱和度）"
              onClick={toggleMenu('video')}
            >
              画
            </button>
            {openMenu() === 'video' && (
              <div class="pop-menu menu-wide" onClick={(e) => e.stopPropagation()}>
                <div class="menu-title">画面</div>
                <div class="menu-row">
                  <button class="menu-btn wide" title="顺时针旋转 90° (R)" onClick={() => { props.onRotate(90); }}>
                    旋转 {disp.rotation}°
                  </button>
                  <button
                    class="menu-btn wide"
                    classList={{ active: disp.mirrorH }}
                    title="水平镜像"
                    onClick={() => props.onMirror('h')}
                  >
                    水平镜像
                  </button>
                  <button
                    class="menu-btn wide"
                    classList={{ active: disp.mirrorV }}
                    title="垂直镜像"
                    onClick={() => props.onMirror('v')}
                  >
                    垂直镜像
                  </button>
                </div>
                <div class="menu-label">画面比例</div>
                <div class="menu-row">
                  <button
                    class="menu-btn wide"
                    classList={{ active: disp.aspect === 'contain' }}
                    onClick={() => { props.onAspect('contain'); closeMenu(); }}
                  >
                    原始比例
                  </button>
                  <button
                    class="menu-btn wide"
                    classList={{ active: disp.aspect === 'fill' }}
                    onClick={() => { props.onAspect('fill'); closeMenu(); }}
                  >
                    铺满窗口
                  </button>
                </div>
                <div class="menu-sep" />
                <label class="menu-slider">
                  <span class="menu-slider-name">亮度</span>
                  <input
                    type="range"
                    min="50"
                    max="150"
                    value={disp.brightness}
                    onInput={(e) => props.onAdjust('brightness', parseFloat(e.target.value))}
                  />
                  <span class="menu-slider-val">{disp.brightness}%</span>
                </label>
                <label class="menu-slider">
                  <span class="menu-slider-name">对比度</span>
                  <input
                    type="range"
                    min="50"
                    max="150"
                    value={disp.contrast}
                    onInput={(e) => props.onAdjust('contrast', parseFloat(e.target.value))}
                  />
                  <span class="menu-slider-val">{disp.contrast}%</span>
                </label>
                <label class="menu-slider">
                  <span class="menu-slider-name">饱和度</span>
                  <input
                    type="range"
                    min="0"
                    max="200"
                    value={disp.saturation}
                    onInput={(e) => props.onAdjust('saturation', parseFloat(e.target.value))}
                  />
                  <span class="menu-slider-val">{disp.saturation}%</span>
                </label>
                <button class="menu-btn wide" onClick={props.onResetAdjust}>重置画面调节</button>
              </div>
            )}
          </div>

          <button class="btn" id="screenshotBtn" title="截图 (S)" onClick={props.onScreenshot}>📷</button>

          <div class="menu-anchor">
            <button
              id="speedBtn"
              class="btn speed-btn"
              title="倍速播放"
              onClick={toggleMenu('speed')}
            >
              {props.playerState.playbackRate}x
            </button>
            {openMenu() === 'speed' && (
              <div class="pop-menu speed-menu" onClick={(e) => e.stopPropagation()}>
                {speedOptions.map((speed) => (
                  <div
                    class="speed-option"
                    classList={{ active: props.playerState.playbackRate === speed }}
                    onClick={() => {
                      props.onSetSpeed(speed);
                      closeMenu();
                    }}
                  >
                    {speed}x
                  </div>
                ))}
              </div>
            )}
          </div>

          <button
            class="btn"
            classList={{ active: props.cropActive }}
            id="cropFocusBtn"
            title="框选聚焦"
            onClick={props.onToggleCrop}
          >
            ✂
          </button>
          <button class="btn" id="settingsBtn" title="设置" onClick={props.onOpenSettings}>⚙</button>
          <button class="btn" id="fullscreenBtn" title="全屏" onClick={props.onToggleFullscreen}>⛶</button>
          <button
            class="btn"
            id="hideControlsBtn"
            title={props.autoHide ? '取消自动隐藏' : '启用自动隐藏'}
            onClick={props.onToggleControls}
          >
            {props.autoHide ? '👁‍🗨' : '👁'}
          </button>
        </div>
      </div>
    </div>
  );
}
