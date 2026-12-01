/**
 * 字幕解析与查找（SRT / WebVTT → cue 列表）
 *
 * - 本地 .srt/.vtt 直接解析（零依赖）
 * - 本地 .ass/.ssa 与内嵌字幕轨经后端 ffmpeg 转成 WebVTT 后再用本模块解析
 * - 查找使用二分定位，支持同步偏移（offset>0 字幕提前）
 */

/** 外挂字幕文件扩展名 */
const SUBTITLE_EXTENSIONS = /\.(srt|ass|ssa|vtt)$/i;

/**
 * 判断路径是否为字幕文件
 * @param {string} path
 * @returns {boolean}
 */
function isSubtitleFile(path) {
    return SUBTITLE_EXTENSIONS.test(path || '');
}

/**
 * 判断外挂字幕是否需要经 ffmpeg 转换（ass/ssa 有复杂样式与事件语法）
 * @param {string} path
 * @returns {boolean}
 */
function subtitleNeedsFfmpeg(path) {
    return /\.(ass|ssa)$/i.test(path || '');
}

/**
 * 解析单个时间码为秒
 *
 * 支持格式：
 * - SRT: `00:00:01,500`
 * - VTT: `00:00:01.500` 或分钟简写 `01:01.500`
 *
 * @param {string} tc
 * @returns {number} 秒（NaN 表示无法解析）
 */
function parseTimecode(tc) {
    const t = String(tc || '').trim().replace(',', '.');
    if (!t) return NaN;
    const parts = t.split(':');
    if (parts.length === 3) {
        const h = parseFloat(parts[0]);
        const m = parseFloat(parts[1]);
        const s = parseFloat(parts[2]);
        if ([h, m, s].some((v) => !isFinite(v))) return NaN;
        return h * 3600 + m * 60 + s;
    }
    if (parts.length === 2) {
        const m = parseFloat(parts[0]);
        const s = parseFloat(parts[1]);
        if ([m, s].some((v) => !isFinite(v))) return NaN;
        return m * 60 + s;
    }
    const s = parseFloat(parts[0]);
    return isFinite(s) ? s : NaN;
}

/**
 * 解析 SRT/VTT 文本为 cue 列表
 *
 * cue: { start: number, end: number, text: string }
 * 按 start 升序排序；跳过无时间轴或无正文的块。
 *
 * @param {string} text - 字幕文件全文
 * @returns {Array<{start: number, end: number, text: string}>}
 */
function parseSubtitleText(text) {
    const cues = [];
    if (!text) return cues;
    const normalized = String(text)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split('\n');
        const timingIdx = lines.findIndex((l) => l.includes('-->'));
        if (timingIdx < 0) continue; // WEBVTT 头 / 纯序号块
        const timing = lines[timingIdx];
        const [rawStart, rawEndPart] = timing.split('-->');
        const rawEnd = (rawEndPart || '').trim().split(/\s+/)[0] || '';
        const start = parseTimecode(rawStart);
        const end = parseTimecode(rawEnd);
        if (!isFinite(start) || !isFinite(end) || end < start) continue;
        const body = lines
            .slice(timingIdx + 1)
            .join('\n')
            .trim();
        if (!body) continue;
        cues.push({ start, end, text: body });
    }
    cues.sort((a, b) => a.start - b.start);
    return cues;
}

/**
 * 查找当前时间点应显示的 cue（二分查找）
 *
 * 匹配时间为 `time + offset`：offset>0 时 cue 更早命中（字幕提前），
 * offset<0 时更晚命中（字幕落后）。
 *
 * @param {Array<{start: number, end: number, text: string}>} cues
 * @param {number} time - 当前播放时间（秒）
 * @param {number} [offset] - 同步偏移（秒，>0 提前 / <0 落后）
 * @returns {{start: number, end: number, text: string}|null}
 */
function findActiveCue(cues, time, offset = 0) {
    if (!cues || cues.length === 0 || !isFinite(time)) return null;
    const t = time + offset;
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = null;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const cue = cues[mid];
        if (cue.start <= t) {
            candidate = cue;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return candidate && t <= candidate.end ? candidate : null;
}

/**
 * 解码字幕字节为文本（UTF-8 优先，失败回退 GBK——中文 SRT 常见编码）
 *
 * @param {ArrayBuffer|Uint8Array} buffer - 字幕文件字节
 * @returns {string}
 */
function decodeSubtitleBuffer(buffer) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
        try {
            return new TextDecoder('gbk').decode(buffer);
        } catch {
            return new TextDecoder('utf-8').decode(buffer);
        }
    }
}

export {
    SUBTITLE_EXTENSIONS,
    isSubtitleFile,
    subtitleNeedsFfmpeg,
    parseTimecode,
    parseSubtitleText,
    findActiveCue,
    decodeSubtitleBuffer,
};
