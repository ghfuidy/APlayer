import { createSignal, createEffect } from 'solid-js';

// 功能: 设置弹窗组件
// Props:
//   settings - 当前设置状态（seekForwardStep, seekBackwardStep, cacheToFile）
//   draft - 编辑中的草稿（用于弹窗内的临时修改，不直接影响真实状态）
//   isOpen - 弹窗是否打开
//   onClose/onSave - 关闭/保存回调
export default function Settings(props) {
  // 状态说明: 弹窗内的临时设置值（用户点击保存后才同步到真实状态）
  const [forwardStep, setForwardStep] = createSignal(props.settings.seekForwardStep);
  const [backwardStep, setBackwardStep] = createSignal(props.settings.seekBackwardStep);
  const [cacheToFile, setCacheToFile] = createSignal(props.settings.cacheToFile);

  // 关键处理: 当父组件传入新的 draft 时，同步到弹窗内的临时信号
  // 这确保每次打开弹窗时都显示最新的设置值
  createEffect(() => {
    if (props.draft) {
      setForwardStep(props.draft.seekForwardStep);
      setBackwardStep(props.draft.seekBackwardStep);
      setCacheToFile(props.draft.cacheToFile);
    }
  });

  const handleSave = () => {
    const forward = parseInt(forwardStep(), 10);
    const backward = parseInt(backwardStep(), 10);

    if (isNaN(forward) || forward < 5 || forward > 300) {
      alert('快进幅度必须在 5 秒到 300 秒之间');
      return;
    }
    if (isNaN(backward) || backward < 5 || backward > 300) {
      alert('后退幅度必须在 5 秒到 300 秒之间');
      return;
    }

    props.onSave({
      seekForwardStep: forward,
      seekBackwardStep: backward,
      cacheToFile: cacheToFile()
    });
  };

  return (
    <div class="settings-modal" classList={{ show: props.isOpen }}>
      <div class="settings-backdrop" onClick={props.onClose}></div>
      <div class="settings-content">
        <div class="settings-header">
          <h2>设置</h2>
          <button class="settings-close-btn" title="关闭" onClick={props.onClose}>✕</button>
        </div>
        <div class="settings-body">
          <div class="settings-section">
            <h3>快捷键设置</h3>
            <div class="settings-field">
              <label>向右快进幅度（秒）</label>
              <div class="settings-field-control">
                <input
                  type="number"
                  class="settings-input"
                  min="5"
                  max="300"
                  step="1"
                  value={forwardStep()}
                  onInput={(e) => setForwardStep(e.target.value)}
                />
                <span class="settings-unit">秒</span>
              </div>
            </div>
            <div class="settings-field">
              <label>向左后退幅度（秒）</label>
              <div class="settings-field-control">
                <input
                  type="number"
                  class="settings-input"
                  min="5"
                  max="300"
                  step="1"
                  value={backwardStep()}
                  onInput={(e) => setBackwardStep(e.target.value)}
                />
                <span class="settings-unit">秒</span>
              </div>
            </div>
          </div>
          <div class="settings-section">
            <h3>缓存设置</h3>
            <div class="settings-field">
              <label>将缓存写入本地文件</label>
              <div class="settings-field-control">
                <label class="settings-switch">
                  <input
                    type="checkbox"
                    checked={cacheToFile()}
                    onChange={(e) => setCacheToFile(e.target.checked)}
                  />
                  <span class="settings-switch-slider"></span>
                </label>
              </div>
            </div>
            <p class="settings-field-desc">开启后，关闭播放器时会将播放记录保存到本地文件，下次打开时自动恢复</p>
          </div>
        </div>
        <div class="settings-footer">
          <button class="settings-btn settings-btn-cancel" onClick={props.onClose}>取消</button>
          <button class="settings-btn settings-btn-save" onClick={handleSave}>保存</button>
        </div>
      </div>
    </div>
  );
}
