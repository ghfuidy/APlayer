import { createSignal, createEffect } from 'solid-js';

// 功能: 设置弹窗组件
// Props:
//   settings - 当前设置状态
//   draft - 打开弹窗时的设置快照（App 在打开时生成）
//   isOpen - 弹窗是否打开
//   onClose - 关闭回调
//   onSave(patch) - 保存回调（patch 为全部可编辑字段）
export default function Settings(props) {
  // 状态说明: 弹窗内的表单快照（点保存才写回真实状态，取消则丢弃）
  const [form, setForm] = createSignal(null);

  // 关键处理: 每次打开弹窗时用 draft/settings 初始化表单
  createEffect(() => {
    if (props.isOpen) {
      setForm({ ...(props.draft || props.settings) });
    }
  });

  const f = () => form() || props.settings;

  const patch = (key, value) => setForm((prev) => ({ ...(prev || props.settings), [key]: value }));

  const handleSave = () => {
    const data = f();
    const forward = Number(data.seekForwardStep);
    const backward = Number(data.seekBackwardStep);
    if (!isFinite(forward) || forward < 5 || forward > 300) {
      alert('向右快进幅度必须在 5 秒到 300 秒之间');
      return;
    }
    if (!isFinite(backward) || backward < 5 || backward > 300) {
      alert('向左后退幅度必须在 5 秒到 300 秒之间');
      return;
    }
    props.onSave({
      ...data,
      seekForwardStep: Math.round(forward),
      seekBackwardStep: Math.round(backward),
      subtitleFontSize: Math.max(14, Math.min(48, Number(data.subtitleFontSize) || 22)),
    });
  };

  // 开关字段
  const switchField = (label, key, desc) => (
    <div class="settings-field">
      <label>{label}</label>
      <div class="settings-field-control">
        <label class="settings-switch">
          <input
            type="checkbox"
            checked={!!f()[key]}
            onChange={(e) => patch(key, e.target.checked)}
          />
          <span class="settings-switch-slider"></span>
        </label>
      </div>
      {desc ? <p class="settings-field-desc">{desc}</p> : null}
    </div>
  );

  // 数字输入字段
  const numberField = (label, key, min, max, unit) => (
    <div class="settings-field">
      <label>{label}</label>
      <div class="settings-field-control">
        <input
          type="number"
          class="settings-input"
          min={String(min)}
          max={String(max)}
          step="1"
          value={String(f()[key])}
          onInput={(e) => patch(key, e.target.value)}
        />
        {unit ? <span class="settings-unit">{unit}</span> : null}
      </div>
    </div>
  );

  // 下拉选择字段
  const selectField = (label, key, options) => (
    <div class="settings-field">
      <label>{label}</label>
      <div class="settings-field-control">
        <select
          class="settings-input"
          value={String(f()[key])}
          onChange={(e) => patch(key, e.target.value)}
        >
          {options.map(([value, text]) => (
            <option value={value}>{text}</option>
          ))}
        </select>
      </div>
    </div>
  );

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
            {numberField('向右快进幅度（秒）', 'seekForwardStep', 5, 300, '秒')}
            {numberField('向左后退幅度（秒）', 'seekBackwardStep', 5, 300, '秒')}
            <p class="settings-field-desc">
              暂停时 ←/→ 为逐帧；, / . 逐帧；A/B 设 A-B 循环；R 旋转；S 截图；[ ] 字幕同步 ±0.5s
            </p>
          </div>

          <div class="settings-section">
            <h3>播放</h3>
            {switchField('硬件解码加速', 'hwAccel', '转码时优先使用 GPU 解码（DXVA2/D3D11），失败自动回退软件解码')}
            {switchField('视频流直通（不重编码）', 'videoCopy', 'H.264/yuv420p 视频直接搬运到播放流，CPU 占用极低且无画质损失；关闭后统一重编码')}
            {switchField('记住播放进度', 'rememberProgress', '关闭后每次从头播放；播放到结尾自动清除进度')}
            {selectField('默认声道', 'channelMode', [
              ['stereo', '立体声'],
              ['orig', '原始'],
              ['mono', '单声道'],
              ['left', '左声道'],
              ['right', '右声道'],
            ])}
            {switchField('进度条悬停缩略图', 'hoverPreview')}
          </div>

          <div class="settings-section">
            <h3>字幕</h3>
            {numberField('字幕字号', 'subtitleFontSize', 14, 48, 'px')}
          </div>

          <div class="settings-section">
            <h3>截图</h3>
            {selectField('保存格式', 'screenshotFormat', [
              ['png', 'PNG（无损）'],
              ['jpeg', 'JPEG（体积小）'],
            ])}
            {switchField('截图包含字幕', 'shotWithSubtitle')}
            {switchField('保存后复制到剪贴板', 'shotClipboard', '剪贴板仅支持 PNG，选择 JPEG 时自动转换')}
          </div>

          <div class="settings-section">
            <h3>缓存设置</h3>
            {switchField('将缓存写入本地文件', 'cacheToFile')}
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
