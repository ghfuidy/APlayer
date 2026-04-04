import { createSignal, createEffect, onCleanup } from 'solid-js';

// 功能: 播放控制栏组件
// Props:
//   playerState - 播放器状态（isPlaying, currentTime, duration, volume, isMuted, playbackRate, videoTitle）
//   settings - 设置状态（autoHide）
//   onTogglePlayPause/onStop/onOpenFile/onToggleFullscreen/onToggleMute - 操作回调
//   onSetVolume/onSetSpeed/onSeek - 值设置回调
//   onToggleControls/onTogglePlaylist/onToggleCrop/onOpenSettings - 切换回调
//   cropActive - 裁剪是否已应用
//   speedMenuOpen/onToggleSpeedMenu - 速度菜单状态
//   onProgressDragStart/onProgressDragEnd - 进度条拖拽回调
export default function Controls(props) {
  // 状态说明: 速度选择菜单展开状态（组件内部管理）
  const [speedMenuOpen, setSpeedMenuOpen] = createSignal(false);
  let speedBtnRef;

  // 关键处理: 速度菜单展开时，点击外部区域自动关闭
  createEffect(() => {
    if (speedMenuOpen()) {
      const handleClickOutside = (e) => {
        if (speedBtnRef && !speedBtnRef.contains(e.target)) {
          setSpeedMenuOpen(false);
        }
      };
      document.addEventListener('click', handleClickOutside);
      onCleanup(() => document.removeEventListener('click', handleClickOutside));
    }
  });

  // 功能: 格式化时间显示（秒->HH:MM:SS或MM:SS）
  const formatTime = (seconds) => {
    if (isNaN(seconds)) return '00:00';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) {
      return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const speedOptions = [0.5, 0.75, 1, 1.25, 1.5, 2];

  return (
    <div class="controls" classList={{ hidden: props.controlsHidden }}>
      <div class="progress-container">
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
        <div class="progress-time">
          <span id="currentTime">{formatTime(props.playerState.currentTime)}</span>
          <span>/</span>
          <span id="duration">{formatTime(props.playerState.duration)}</span>
        </div>
      </div>

      <div class="controls-row">
        <div class="left-controls">
          <button class="btn" id="openFileBtn" title="打开文件" onClick={props.onOpenFile}>＋</button>
          <button class="btn" id="playPauseBtn" title={props.playerState.isPlaying ? '暂停' : '播放'} onClick={props.onTogglePlayPause}>
            {props.playerState.isPlaying ? '⏸' : '▶'}
          </button>
          <button class="btn" id="stopBtn" title="停止" onClick={props.onStop}>⏹</button>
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
          <button
            ref={speedBtnRef}
            id="speedBtn"
            class="btn speed-btn"
            title="倍速播放"
            onClick={(e) => {
              e.stopPropagation();
              setSpeedMenuOpen(!speedMenuOpen());
            }}
          >
            {props.playerState.playbackRate}x
            <div class="speed-menu" id="speedMenu" classList={{ show: speedMenuOpen() }}>
              {speedOptions.map(speed => (
                <div
                  class="speed-option"
                  classList={{ active: props.playerState.playbackRate === speed }}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onSetSpeed(speed);
                    setSpeedMenuOpen(false);
                  }}
                >
                  {speed}x
                </div>
              ))}
            </div>
          </button>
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
