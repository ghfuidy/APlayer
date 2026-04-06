import { For } from 'solid-js';

// 功能: 播放列表侧边栏组件
// Props:
//   playlistState - 播放列表状态（items, currentIndex, isOpen）
//   onSelectItem(index) - 点击播放项回调
//   onRemoveItem(index) - 移除播放项回调
//   onClear() - 清空播放列表回调
//   onClose() - 关闭侧边栏回调
export default function Playlist(props) {
  return (
    <div class="playlist-sidebar" id="playlistSidebar" classList={{ show: props.playlistState.isOpen }}>
      <div class="playlist-header">
        <div class="playlist-header-left">
          <button class="playlist-back-btn" title="返回" onClick={props.onClose}>←</button>
          <span>播放列表</span>
        </div>
        <div class="playlist-actions">
          <button class="playlist-action-btn" title="清空" onClick={props.onClear}>⊘</button>
        </div>
      </div>
      <div class="playlist-list">
        <For each={props.playlistState.items}>
          {(item, index) => (
            <div
              class="playlist-item"
              classList={{
                active: index() === props.playlistState.currentIndex,
                playing: index() === props.playlistState.currentIndex
              }}
              onClick={() => props.onSelectItem(index())}
            >
              <div class="playlist-item-index">
                <span>{index() + 1}</span>
              </div>
              <div class="playlist-item-name" title={item.name}>{item.name}</div>
              <button
                class="playlist-item-remove"
                title="移除"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onRemoveItem(index());
                }}
              >
                ✕
              </button>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
