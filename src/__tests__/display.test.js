import { describe, it, expect } from 'vitest';
import {
  buildDisplayTransform,
  buildDisplayFilter,
  nextFrameTime,
  thumbnailBucket,
  shouldResumePosition,
  abLoopTarget,
} from '../player/display';

describe('画面变换组合测试', () => {
  it('无任何变换时返回空串', () => {
    expect(buildDisplayTransform({})).toBe('');
    expect(
      buildDisplayTransform({ rotation: 0, mirrorH: false, mirrorV: false, crop: null })
    ).toBe('');
  });

  it('旋转 90° 时按容器收缩避免溢出', () => {
    // 元素 800x600，容器 800x600 → k = min(800/600, 600/800) = 0.75
    const t = buildDisplayTransform({
      rotation: 90,
      boxW: 800,
      boxH: 600,
      wrapperW: 800,
      wrapperH: 600,
    });
    expect(t).toContain('rotate(90deg)');
    expect(t).toContain('scale(0.75, 0.75)');
    // 缩放在旋转外层（CSS 中位于左侧）
    expect(t.indexOf('scale')).toBeLessThan(t.indexOf('rotate'));
  });

  it('旋转 180° 无需适配缩放', () => {
    const t = buildDisplayTransform({
      rotation: 180,
      boxW: 800,
      boxH: 600,
      wrapperW: 800,
      wrapperH: 600,
    });
    expect(t).toBe('rotate(180deg)');
  });

  it('负角度与超范围角度归一化到 0-359', () => {
    const t = buildDisplayTransform({ rotation: -90, boxW: 100, boxH: 100, wrapperW: 100, wrapperH: 100 });
    expect(t).toContain('rotate(270deg)');
    const t2 = buildDisplayTransform({ rotation: 450, boxW: 100, boxH: 100, wrapperW: 100, wrapperH: 100 });
    expect(t2).toContain('rotate(90deg)');
  });

  it('水平镜像产生 x 轴负缩放且位于最外层', () => {
    const t = buildDisplayTransform({ mirrorH: true });
    expect(t).toBe('scale(-1, 1)');
  });

  it('垂直镜像产生 y 轴负缩放', () => {
    expect(buildDisplayTransform({ mirrorV: true })).toBe('scale(1, -1)');
  });

  it('镜像与旋转叠加：镜像在旋转外层', () => {
    const t = buildDisplayTransform({
      mirrorH: true,
      rotation: 90,
      boxW: 800,
      boxH: 600,
      wrapperW: 800,
      wrapperH: 600,
    });
    expect(t.indexOf('scale(-0.75')).toBe(0);
    expect(t.indexOf('rotate')).toBeGreaterThan(0);
  });

  it('裁剪参数拼接 translate + scale，且位于旋转内层', () => {
    const t = buildDisplayTransform({
      crop: { tx: 10, ty: -20, scale: 2 },
      rotation: 90,
      boxW: 800,
      boxH: 600,
      wrapperW: 800,
      wrapperH: 600,
    });
    expect(t).toContain('translate(10px, -20px)');
    expect(t).toContain('scale(2)');
    // rotate 在 translate 之前（旋转是外层）
    expect(t.indexOf('rotate')).toBeLessThan(t.indexOf('translate'));
  });

  it('裁剪激活时旋转适配按容器尺寸估算', () => {
    const t = buildDisplayTransform({
      crop: { tx: 0, ty: 0, scale: 1.5 },
      rotation: 90,
      boxW: 400, // 元素较小，但裁剪已放大到容器
      boxH: 300,
      wrapperW: 1200,
      wrapperH: 600,
    });
    // k = min(1200/600, 600/1200) = 0.5
    expect(t).toContain('scale(0.5, 0.5)');
  });

  it('非法裁剪参数被忽略', () => {
    const t = buildDisplayTransform({ crop: { tx: NaN, ty: 0, scale: 2 } });
    expect(t).not.toContain('translate');
  });
});

describe('画面调节滤镜测试', () => {
  it('全部默认时返回空串', () => {
    expect(buildDisplayFilter({})).toBe('');
    expect(buildDisplayFilter({ brightness: 100, contrast: 100, saturation: 100 })).toBe('');
  });

  it('生成 brightness/contrast/saturate 滤镜', () => {
    const f = buildDisplayFilter({ brightness: 120, contrast: 90, saturation: 150 });
    expect(f).toContain('brightness(1.2)');
    expect(f).toContain('contrast(0.9)');
    expect(f).toContain('saturate(1.5)');
  });

  it('部分默认时只输出变化项', () => {
    const f = buildDisplayFilter({ brightness: 100, contrast: 110, saturation: 100 });
    expect(f).toBe('contrast(1.1)');
  });
});

describe('逐帧步进测试', () => {
  it('按帧率计算 1 帧步长', () => {
    const t = nextFrameTime(10, 30, 1);
    expect(t).toBeCloseTo(10 + 1 / 30, 6);
  });

  it('反方向回退且不小于 0', () => {
    expect(nextFrameTime(0.01, 30, -1)).toBe(0);
    expect(nextFrameTime(5, 25, -1)).toBeCloseTo(5 - 0.04, 6);
  });

  it('帧率未知时回退 25fps', () => {
    expect(nextFrameTime(0, 0, 1)).toBeCloseTo(0.04, 6);
    expect(nextFrameTime(0, NaN, 1)).toBeCloseTo(0.04, 6);
  });

  it('不超过总时长', () => {
    expect(nextFrameTime(9.99, 30, 1, 10)).toBe(10);
  });
});

describe('缩略图时间桶测试', () => {
  it('按 10 秒分桶', () => {
    expect(thumbnailBucket(25)).toBe(20);
    expect(thumbnailBucket(9.9)).toBe(0);
    expect(thumbnailBucket(0)).toBe(0);
  });

  it('非法时间回退 0', () => {
    expect(thumbnailBucket(-5)).toBe(0);
    expect(thumbnailBucket(NaN)).toBe(0);
  });
});

describe('播放进度恢复测试', () => {
  it('开关关闭时不恢复', () => {
    expect(shouldResumePosition(100, 1000, false)).toBe(false);
  });

  it('无历史进度不恢复', () => {
    expect(shouldResumePosition(0, 1000, true)).toBe(false);
    expect(shouldResumePosition(undefined, 1000, true)).toBe(false);
  });

  it('接近结尾（≥95%）视为已看完，不恢复', () => {
    expect(shouldResumePosition(960, 1000, true)).toBe(false);
    expect(shouldResumePosition(949, 1000, true)).toBe(true);
  });

  it('正常进度恢复', () => {
    expect(shouldResumePosition(120, 1000, true)).toBe(true);
  });
});

describe('AB 循环判定测试', () => {
  it('未启用或点位不完整时不触发', () => {
    expect(abLoopTarget({ a: 10, b: 20, active: false }, 21)).toBeNull();
    expect(abLoopTarget({ a: 10, b: null, active: true }, 21)).toBeNull();
    expect(abLoopTarget({ a: null, b: 20, active: true }, 21)).toBeNull();
    expect(abLoopTarget({ a: 20, b: 10, active: true }, 21)).toBeNull();
  });

  it('未到 B 点不触发', () => {
    expect(abLoopTarget({ a: 10, b: 20, active: true }, 15)).toBeNull();
  });

  it('到达 B 点跳回 A 点', () => {
    expect(abLoopTarget({ a: 10, b: 20, active: true }, 20)).toBe(10);
    expect(abLoopTarget({ a: 10, b: 20, active: true }, 25.5)).toBe(10);
  });
});
