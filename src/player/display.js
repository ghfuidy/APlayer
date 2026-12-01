/**
 * 画面显示变换（旋转 / 镜像 / 裁剪聚焦组合）与画面调节滤镜
 *
 * transform 组合顺序（CSS 从左到右 = 由外到内应用到元素内容）：
 *   scale(镜像×旋转适配) → rotate(旋转) → translate+scale(裁剪聚焦)
 * - 镜像放最外层：对最终画面做水平/垂直翻转
 * - 旋转适配缩放 k：旋转 90°/270° 后按 wrapper 尺寸收缩，避免内容溢出
 * - 裁剪聚焦在最内层，保持与原框选算法一致
 */

/** 数值转 CSS 安全字符串（去除浮点噪声） */
function fmt(n) {
    return String(Number(n.toFixed(6)));
}

/**
 * 组合裁剪 + 旋转 + 镜像的 CSS transform 字符串
 *
 * @param {Object} opts
 * @param {{tx:number, ty:number, scale:number}|null} [opts.crop] - 裁剪聚焦参数（null=无裁剪）
 * @param {number} [opts.rotation] - 旋转角度（任意值，内部按 90° 取模）
 * @param {boolean} [opts.mirrorH] - 水平镜像
 * @param {boolean} [opts.mirrorV] - 垂直镜像
 * @param {number} [opts.boxW] - 视频元素未变换布局宽度（offsetWidth）
 * @param {number} [opts.boxH] - 视频元素未变换布局高度（offsetHeight）
 * @param {number} [opts.wrapperW] - 播放器容器宽度
 * @param {number} [opts.wrapperH] - 播放器容器高度
 * @returns {string} CSS transform（无变换时为空串）
 */
function buildDisplayTransform(opts = {}) {
    const {
        crop = null,
        rotation = 0,
        mirrorH = false,
        mirrorV = false,
        boxW = 0,
        boxH = 0,
        wrapperW = 0,
        wrapperH = 0,
    } = opts;

    const rot = ((Math.round(rotation) % 360) + 360) % 360;

    // 旋转 90°/270° 后内容宽高互换，需要按容器收缩避免溢出
    let k = 1;
    if (rot % 180 === 90 && boxW > 0 && boxH > 0 && wrapperW > 0 && wrapperH > 0) {
        // 有裁剪时内容已放大到接近容器，按容器互换估算；否则按元素实际布局尺寸
        const baseW = crop ? wrapperW : boxW;
        const baseH = crop ? wrapperH : boxH;
        k = Math.min(wrapperW / baseH, wrapperH / baseW);
    }

    const sx = (mirrorH ? -1 : 1) * k;
    const sy = (mirrorV ? -1 : 1) * k;
    const parts = [];
    if (sx !== 1 || sy !== 1) {
        parts.push(`scale(${fmt(sx)}, ${fmt(sy)})`);
    }
    if (rot !== 0) {
        parts.push(`rotate(${rot}deg)`);
    }
    if (crop && isFinite(crop.tx) && isFinite(crop.ty) && crop.scale > 0) {
        parts.push(`translate(${fmt(crop.tx)}px, ${fmt(crop.ty)}px)`);
        if (crop.scale !== 1) {
            parts.push(`scale(${fmt(crop.scale)})`);
        }
    }
    return parts.join(' ');
}

/**
 * 画面调节滤镜（CSS filter）
 *
 * @param {Object} opts
 * @param {number} [opts.brightness] - 亮度百分比（50-150，100=原样）
 * @param {number} [opts.contrast] - 对比度百分比（50-150）
 * @param {number} [opts.saturation] - 饱和度百分比（0-200）
 * @returns {string} CSS filter（全部默认时为空串）
 */
function buildDisplayFilter(opts = {}) {
    const { brightness = 100, contrast = 100, saturation = 100 } = opts;
    const parts = [];
    if (brightness !== 100) parts.push(`brightness(${fmt(brightness / 100)})`);
    if (contrast !== 100) parts.push(`contrast(${fmt(contrast / 100)})`);
    if (saturation !== 100) parts.push(`saturate(${fmt(saturation / 100)})`);
    return parts.join(' ');
}

/**
 * 逐帧步进的目标时间
 *
 * @param {number} currentTime - 当前时间（秒）
 * @param {number} fps - 帧率（未知/非法时按 25fps）
 * @param {number} direction - 方向（>0 下一帧，<=0 上一帧）
 * @param {number} [duration] - 总时长（钳制上界）
 * @returns {number} 目标时间（秒）
 */
function nextFrameTime(currentTime, fps, direction, duration = Infinity) {
    const step = 1 / (fps && fps > 0 ? fps : 25);
    let t = currentTime + step * (direction >= 0 ? 1 : -1);
    if (t < 0) t = 0;
    if (isFinite(duration) && duration > 0 && t > duration) t = duration;
    return t;
}

/**
 * 进度条缩略图时间桶（10 秒粒度，复用后端缩略图缓存）
 *
 * @param {number} time - 悬停时间（秒）
 * @param {number} [bucketSec] - 桶大小
 * @returns {number} 桶起点（秒）
 */
function thumbnailBucket(time, bucketSec = 10) {
    if (!isFinite(time) || time < 0) return 0;
    return Math.floor(time / bucketSec) * bucketSec;
}

/**
 * 是否应恢复上次播放位置
 *
 * 记忆进度关闭、无历史位置、或历史位置已接近结尾（视为已看完）时不恢复。
 *
 * @param {number} savedTime - 历史播放位置（秒）
 * @param {number} duration - 视频总时长（秒）
 * @param {boolean} [rememberEnabled] - 记住播放进度开关
 * @returns {boolean}
 */
function shouldResumePosition(savedTime, duration, rememberEnabled = true) {
    if (!rememberEnabled) return false;
    if (!(savedTime > 0)) return false;
    if (duration > 0 && savedTime >= duration * 0.95) return false;
    return true;
}

/**
 * AB 循环判定：到达 B 点时回到 A 点
 *
 * @param {Object} ab - { a, b, active }
 * @param {number} time - 当前播放时间（秒）
 * @returns {number|null} 需要跳回的 A 点；不触发返回 null
 */
function abLoopTarget(ab, time) {
    if (!ab || !ab.active || !(ab.a > 0) || !(ab.b > ab.a)) return null;
    return time >= ab.b ? ab.a : null;
}

export {
    buildDisplayTransform,
    buildDisplayFilter,
    nextFrameTime,
    thumbnailBucket,
    shouldResumePosition,
    abLoopTarget,
};
