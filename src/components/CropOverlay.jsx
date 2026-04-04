// 功能: 框选覆盖层组件（绘制选区 + 8个缩放手柄）
// Props:
//   cropState - 裁剪状态（mode, applied, selection）
//   onMouseDown - 鼠标按下回调（由父组件处理绘制/拖拽/缩放逻辑）
export default function CropOverlay(props) {
  // 8个缩放手柄位置：四角 + 四边中点
  const handles = ['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se'];

  return (
    <div
      class="crop-overlay"
      classList={{
        active: props.cropState.mode,
        applied: props.cropState.applied
      }}
      onMouseDown={props.onMouseDown}
    >
      <div
        class="crop-selection"
        classList={{ visible: props.cropState.selection !== null }}
        style={props.cropState.selection ? {
          left: `${props.cropState.selection.x}px`,
          top: `${props.cropState.selection.y}px`,
          width: `${props.cropState.selection.w}px`,
          height: `${props.cropState.selection.h}px`
        } : {}}
      >
        {handles.map(handle => (
          <div class="crop-handle" data-handle={handle}></div>
        ))}
      </div>
    </div>
  );
}
