/**
 * 转码流式播放器（Media Source Extensions）
 *
 * WebView2/Chromium 内置 ffmpeg 仅包含 Web 容器解封装器（MP4/MOV/WebM/
 * Ogg/HLS），不支持 Matroska/AVI/ASF/FLV 等容器。本模块将这类文件交给
 * 后端 ffmpeg 转码为分片 fMP4 流（/stream 端点），通过 MSE 增量追加到
 * <video> 元素播放，从而支持所有视频格式。
 *
 * 设计要点：
 * - 解析 fMP4 box 结构（moov/avcC、mdhd、moof/tfdt），得到精确的
 *   H.264 codec 字符串与时间戳基准（不会误匹配压缩负载中的字节）
 * - 自动适配 ffmpeg 输出时间戳的两种行为（从 0 重排 / 保留原始时间戳）
 * - 追加队列串行化 appendBuffer，避免 InvalidStateError
 * - seek 到未缓冲区域时从目标时间重新拉流转码流（timestampOffset 重定位）
 * - 定期修剪已播放缓冲区，避免长时间播放内存无限增长
 */

// ========== 纯工具函数（可测试） ==========

/** 无需转码、可由 WebView2 直接播放的扩展名 */
const NATIVE_EXTENSIONS = /\.(mp4|m4v|ogv|ogg|webm|mov)$/i;

/** HLS 流媒体扩展名 */
const HLS_EXTENSIONS = /\.m3u8$/i;

/** 全部支持的视频扩展名列表（文件对话框过滤器使用） */
const ALL_VIDEO_EXTENSION_LIST = [
    'mp4', 'm4v', 'ogv', 'ogg', 'webm', 'mov', 'avi', 'mkv', 'wmv', 'flv',
    'ts', 'mts', 'm2ts', 'm2v', 'm1v', 'mpg', 'mpeg', 'vob', 'mp2', '3gp',
    '3g2', 'rm', 'rmvb', 'asf', 'f4v', 'divx', 'dv', 'mxf', 'wtv', 'm4b',
    'm4p', 'qt', 'amv', 'ivf', 'bik', 'nsv', 'ogm', 'mk3d', 'm2t', 'f4p',
    'gxf', 'lrv', 'roq',
];

/** 全部支持的视频扩展名（文件对话框 / 文件夹扫描 / 播放列表过滤） */
const ALL_VIDEO_EXTENSIONS =
    /\.(mp4|m4v|ogv|ogg|webm|mov|avi|mkv|wmv|flv|ts|mts|m2ts|m2v|m1v|mpg|mpeg|vob|mp2|3gp|3g2|rm|rmvb|asf|f4v|divx|dv|mxf|wtv|m4b|m4p|qt|amv|ivf|bik|nsv|ogm|mk3d|m2t|f4p|gxf|lrv|roq)$/i;

/**
 * 判断文件是否可由 WebView2 原生播放（无需转码）
 * @param {string} path - 文件路径
 * @returns {boolean}
 */
function isNativelyPlayable(path) {
    return NATIVE_EXTENSIONS.test(path);
}

/**
 * 判断文件是否为 HLS (m3u8) 流
 * @param {string} path - 文件路径
 * @returns {boolean}
 */
function isHlsPath(path) {
    return HLS_EXTENSIONS.test(path);
}

/**
 * 判断是否为 http/https 远程地址（直接交给 ffmpeg/hls.js 读取）
 * @param {string} path - 路径或 URL
 * @returns {boolean}
 */
function isHttpUrl(path) {
    return /^https?:\/\//i.test(path || '');
}

/** 读取大端 uint32 */
function readU32(bytes, offset) {
    return (
        ((bytes[offset] << 24) |
            (bytes[offset + 1] << 16) |
            (bytes[offset + 2] << 8) |
            bytes[offset + 3]) >>>
        0
    );
}

/** 读取大端 uint64（近似为 Number，播放时间范围内足够精确） */
function readU64(bytes, offset) {
    const hi = readU32(bytes, offset);
    const lo = readU32(bytes, offset + 4);
    return hi * 4294967296 + lo;
}

/**
 * 遍历 [start, end) 范围内的顶层 ISO-BMFF box
 *
 * box 结构: size(4) + type(4) [+ largesize(8) when size==1] + payload。
 * 尺寸不完整（数据未收齐）时停止遍历。
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {Array<{type: string, payloadStart: number, payloadEnd: number}>}
 */
function walkBoxes(bytes, start, end) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
        let size = readU32(bytes, pos);
        const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
        let headerSize = 8;
        if (size === 1) {
            if (pos + 16 > end) break;
            size = readU64(bytes, pos + 8);
            headerSize = 16;
        } else if (size === 0) {
            size = end - pos;
        }
        if (size < headerSize || pos + size > end) break; // 未收齐，等待更多数据
        boxes.push({ type, payloadStart: pos + headerSize, payloadEnd: pos + size });
        pos += size;
    }
    return boxes;
}

/** ISO-BMFF 容器 box 类型（仅在这些 box 内递归查找，避免误匹配 mdat 压缩负载） */
const CONTAINER_BOX_TYPES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'stsd']);

/**
 * 在 box 树中递归查找指定类型的第一个 box（仅遍历容器 box）
 * @returns {{payloadStart: number, payloadEnd: number}|null}
 */
function findBoxDeep(bytes, start, end, type, maxDepth = 8) {
    if (maxDepth <= 0) return null;
    for (const box of walkBoxes(bytes, start, end)) {
        if (box.type === type) {
            return { payloadStart: box.payloadStart, payloadEnd: box.payloadEnd };
        }
        if (CONTAINER_BOX_TYPES.has(box.type)) {
            // stsd 的子层前 8 字节为 version/flags + entry_count，由调用方处理
            const inner = findBoxDeep(bytes, box.payloadStart, box.payloadEnd, type, maxDepth - 1);
            if (inner) return inner;
        }
    }
    return null;
}

/**
 * 从 fMP4 初始段解析 H.264 codec 字符串
 *
 * 路径: moov > trak > mdia > minf > stbl > stsd > avc1(样目) > avcC
 * avcC payload: version(1) profile(1) compat(1) level(1) ...
 * → `avc1.PPCCLL`
 *
 * @param {Uint8Array} bytes - 初始段字节（ftyp+moov）
 * @returns {string|null} 如 'avc1.640028'，未找到返回 null
 */
function parseAvcCodecString(bytes) {
    const stsd = findBoxDeep(bytes, 0, bytes.length, 'stsd');
    if (!stsd) return null;
    // stsd payload: version+flags(4) + entry_count(4) + 样目 box 列表
    const entries = walkBoxes(bytes, stsd.payloadStart + 8, stsd.payloadEnd);
    for (const entry of entries) {
        // 视频样目 (avc1/avc3...) 的子 box 从 78 字节偏移后开始
        const children = walkBoxes(bytes, entry.payloadStart + 78, entry.payloadEnd);
        for (const child of children) {
            if (child.type === 'avcC' && child.payloadEnd - child.payloadStart >= 4) {
                const profile = bytes[child.payloadStart + 1];
                const compat = bytes[child.payloadStart + 2];
                const level = bytes[child.payloadStart + 3];
                return `avc1.${profile.toString(16).padStart(2, '0')}${compat
                    .toString(16)
                    .padStart(2, '0')}${level.toString(16).padStart(2, '0')}`;
            }
        }
    }
    return null;
}

/**
 * 解析第一个 mdhd box 的 timescale（每秒时间戳单位数）
 *
 * mdhd payload: version(1) flags(3)
 *   v0: creation(4) modification(4) timescale(4) duration(4)
 *   v1: creation(8) modification(8) timescale(4) duration(8)
 *
 * @param {Uint8Array} bytes
 * @returns {number|null}
 */
function parseMdhdTimescale(bytes) {
    const mdhd = findBoxDeep(bytes, 0, bytes.length, 'mdhd');
    if (!mdhd) return null;
    const p = mdhd.payloadStart;
    const version = bytes[p];
    let tsOffset;
    if (version === 1) {
        tsOffset = p + 4 + 8 + 8;
    } else {
        tsOffset = p + 4 + 4 + 4;
    }
    if (tsOffset + 4 > mdhd.payloadEnd) return null;
    return readU32(bytes, tsOffset);
}

/**
 * 解析第一个 tfdt box 的 baseMediaDecodeTime（timescale 单位）
 *
 * tfdt payload: version(1) flags(3) baseMediaDecodeTime(u32|u64)
 * 用于判断 ffmpeg 输出时间戳从 0 重排还是保留原始时间戳。
 *
 * @param {Uint8Array} bytes
 * @returns {number|null}
 */
function findFirstTfdtBase(bytes) {
    const tfdt = findBoxDeep(bytes, 0, bytes.length, 'tfdt');
    if (!tfdt) return null;
    const p = tfdt.payloadStart;
    const version = bytes[p];
    if (version === 1) {
        if (p + 12 > tfdt.payloadEnd) return null;
        return readU64(bytes, p + 4);
    }
    if (p + 8 > tfdt.payloadEnd) return null;
    return readU32(bytes, p + 4);
}

/**
 * 计算 MSE timestampOffset
 *
 * ffmpeg `-ss` 输入定位有两种输出时间戳行为：
 * - 从 0 重排（tfdt≈0）→ 需要偏移 startAt 使数据落在正确时间点
 * - 保留原始时间戳（tfdt≈startAt×timescale）→ 无需偏移
 *
 * @param {number} startAt - 请求的起始时间（秒）
 * @param {number|null} tfdtBase - 首个 tfdt baseMediaDecodeTime
 * @param {number|null} timescale - mdhd timescale
 * @returns {number} timestampOffset（秒）
 */
function computeTimestampOffset(startAt, tfdtBase, timescale) {
    if (!(startAt > 0)) return 0;
    if (tfdtBase === null || !timescale) return startAt;
    const tfdtSec = tfdtBase / timescale;
    // tfdt 显著大于 0 → 时间戳保留；≈0 → 从 0 重排
    return tfdtSec > Math.max(0.25, startAt * 0.5) ? 0 : startAt;
}

/**
 * 构造 MSE SourceBuffer 的 MIME 类型
 * @param {boolean} hasAudio - 是否包含音频流
 * @param {string} avcCodec - H.264 codec 字符串
 * @returns {string}
 */
function buildMime(hasAudio, avcCodec) {
    return hasAudio
        ? `video/mp4; codecs="${avcCodec},mp4a.40.2"`
        : `video/mp4; codecs="${avcCodec}"`;
}

/** 拼接 Uint8Array 数组 */
function concatChunks(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

// ========== 转码流播放器 ==========

const DEFAULT_AVC_CODEC = 'avc1.42E01E';
/** 修剪缓冲区时保留的已播放秒数 */
const TRIM_KEEP_SEC = 60;
/** seek 判定在缓冲区内的容差（秒） */
const SEEK_TOLERANCE_SEC = 0.75;
/** 等待 avcC/tfdt 的初始字节上限（超过则用默认值兜底） */
const INIT_SCAN_LIMIT = 2 * 1024 * 1024;

/**
 * 转码流式播放器：把任意视频文件通过后端 ffmpeg 转码流播放到 <video>
 */
class TranscodePlayer {
    /**
     * @param {Object} opts
     * @param {string} opts.baseUrl - 媒体服务基地址，如 http://127.0.0.1:12345
     * @param {Function} [opts.onError] - 错误回调 (message) => void
     * @param {Function} [opts.onLog] - 日志回调 (level, message) => void
     * @param {Object} [opts.probe] - 预先探测结果（避免重复运行 ffmpeg -i）
     * @param {boolean} [opts.hwAccel] - 硬件解码加速（默认 true）
     * @param {boolean} [opts.videoCopy] - 视频流直通，h264 不重编码（默认 true）
     * @param {number|null} [opts.audioStream] - 选定音轨全局流索引（默认第一条）
     * @param {string} [opts.channelMode] - 声道模式 orig/stereo/mono/left/right
     */
    constructor(opts) {
        this.baseUrl = opts.baseUrl;
        this.onError = opts.onError || (() => {});
        this.onLog = opts.onLog || (() => {});
        this.preloadedProbe = opts.probe || null;
        this.streamOpts = {
            hw: opts.hwAccel !== false,
            copy: opts.videoCopy !== false,
            audio: opts.audioStream ?? null,
            ch: opts.channelMode || 'stereo',
        };
        this.videoEl = null;
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.objectUrl = null;
        this.abortController = null;
        this.queue = [];
        this.pendingInit = []; // SourceBuffer 创建前积累的初始字节
        this.offsetResolved = false;
        this.streamDone = false;
        this.ended = false;
        this.destroyed = false;
        this.removing = false;
        this.generation = 0;
        this.filePath = '';
        this.duration = 0;
        this.hasAudio = true;
        this.pendingStart = 0;
        this._onSeeking = null;
        this._updateEndHandler = null;
    }

    /**
     * 附加到 <video> 元素并开始播放
     * @param {HTMLVideoElement} videoEl
     * @param {string} filePath - 媒体文件路径
     * @param {Object} [opts]
     * @param {number} [opts.startAt] - 起始播放位置（秒）
     */
    async attach(videoEl, filePath, opts = {}) {
        this._teardown();
        this.destroyed = false;
        this.videoEl = videoEl;
        this.filePath = filePath;
        const startAt = Math.max(0, opts.startAt || 0);
        this.pendingStart = startAt;

        // 转码服务地址必须可用，否则后续 fetch 会报含糊的 URL 解析错误
        if (!this.baseUrl || !/^https?:\/\//.test(this.baseUrl)) {
            throw new Error(`转码服务地址不可用: "${this.baseUrl}"（请检查 media_server_status 返回）`);
        }

        // 1. 探测媒体信息（时长、是否有音频）
        const probe = await this._probe(filePath);
        this.duration = probe.duration || 0;
        this.hasAudio = probe.has_audio !== false;

        // 2. 创建 MediaSource
        const ms = new MediaSource();
        this.mediaSource = ms;
        this.objectUrl = URL.createObjectURL(ms);
        videoEl.src = this.objectUrl;

        await new Promise((resolve, reject) => {
            const onOpen = () => {
                ms.removeEventListener('sourceopen', onOpen);
                resolve();
            };
            ms.addEventListener('sourceopen', onOpen);
            ms.addEventListener('error', () => reject(new Error('MediaSource 错误')), { once: true });
            setTimeout(() => reject(new Error('MediaSource 打开超时')), 10000);
        });

        // 3. 设置总时长（使进度条显示完整时长）
        if (this.duration > 0) {
            try {
                ms.duration = this.duration;
            } catch {
                /* 某些状态下设置 duration 会抛错，忽略 */
            }
        }

        // 4. 监听 seek：目标不在缓冲区内时从目标时间重新拉流
        this._onSeeking = () => this._handleSeeking();
        videoEl.addEventListener('seeking', this._onSeeking);

        // 5. 启动数据流
        await this._startStream(filePath, startAt);

        this.onLog('info', `转码播放已启动: ${filePath} (start=${startAt.toFixed(1)}s)`);
    }

    /** 探测媒体信息（外部已提供探测结果时直接复用） */
    async _probe(filePath) {
        if (this.preloadedProbe) {
            return this.preloadedProbe;
        }
        const url = `${this.baseUrl}/probe?path=${encodeURIComponent(filePath)}`;
        const resp = await fetch(url);
        const data = await resp.json();
        if (data.error) {
            throw new Error(`媒体探测失败: ${data.error}`);
        }
        return data;
    }

    /** 启动 /stream 拉流 */
    async _startStream(filePath, startAt) {
        const gen = ++this.generation;
        this.abortController = new AbortController();
        this.streamDone = false;
        this.ended = false;
        this.pendingInit = [];
        this.offsetResolved = false;

        const so = this.streamOpts;
        let url = `${this.baseUrl}/stream?path=${encodeURIComponent(filePath)}&start=${startAt.toFixed(3)}`;
        url += `&hw=${so.hw ? 1 : 0}&copy=${so.copy ? 1 : 0}&ch=${encodeURIComponent(so.ch)}`;
        if (so.audio !== null && so.audio !== undefined) {
            url += `&audio=${so.audio}`;
        }
        let response;
        try {
            response = await fetch(url, { signal: this.abortController.signal });
        } catch (err) {
            if (gen !== this.generation || this.destroyed) return;
            this.onError(`转码流请求失败: ${err}`);
            return;
        }
        if (!response.ok) {
            this.onError(`转码流请求失败: HTTP ${response.status}`);
            return;
        }

        const reader = response.body.getReader();
        const pump = async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (gen !== this.generation || this.destroyed) return;
                    this._onChunk(value);
                }
                if (gen === this.generation && !this.destroyed) {
                    this.streamDone = true;
                    // 流结束时若解析条件仍不满足，用默认值兜底完成初始化
                    if (!this.offsetResolved) {
                        this._finalizeInit(true);
                    }
                    this._pump();
                }
            } catch (err) {
                if (gen !== this.generation || this.destroyed) return;
                if (err && err.name !== 'AbortError') {
                    this.onError(`转码流读取失败: ${err}`);
                }
            }
        };
        pump();
    }

    /** 收到一段 fMP4 字节 */
    _onChunk(chunk) {
        if (!this.offsetResolved) {
            // 时间戳偏移解析完成前先积累字节（解析 avcC / mdhd / tfdt）
            this.pendingInit.push(chunk);
            let total = 0;
            for (const c of this.pendingInit) total += c.length;
            const scanned = concatChunks(this.pendingInit);
            const avc = parseAvcCodecString(scanned);
            const tfdt = findFirstTfdtBase(scanned);
            const ready =
                (avc !== null && tfdt !== null) || // 精确解析成功
                total >= INIT_SCAN_LIMIT || // 数据超限，兜底
                this.streamDone; // 流结束
            if (ready) {
                this._finalizeInit(false);
            }
            return;
        }
        this.queue.push(chunk);
        this._pump();
    }

    /**
     * 完成初始化：解析 avcC / mdhd / tfdt → 创建 SourceBuffer（如需）
     * → 应用 timestampOffset → 把积累的字节转入追加队列。
     * 初始创建与 seek 重启两条路径共用。
     *
     * @param {boolean} fallback - 数据不足时使用默认值兜底
     */
    _finalizeInit(fallback) {
        if (this.offsetResolved || this.destroyed) return;
        const initBytes = concatChunks(this.pendingInit);
        this.pendingInit = [];
        this.offsetResolved = true;

        const avcCodec = parseAvcCodecString(initBytes) || DEFAULT_AVC_CODEC;
        const tfdtBase = findFirstTfdtBase(initBytes);
        const timescale = parseMdhdTimescale(initBytes);
        const offset = computeTimestampOffset(this.pendingStart, tfdtBase, timescale);

        // 需要时创建 SourceBuffer
        if (!this.sourceBuffer && this.mediaSource) {
            const mime = buildMime(this.hasAudio, avcCodec);
            this.onLog('info', `MSE MIME: ${mime}`);
            if (typeof MediaSource !== 'undefined' && !MediaSource.isTypeSupported(mime)) {
                this.onError(`当前 WebView 不支持该编码: ${mime}`);
                return;
            }
            let sb;
            try {
                sb = this.mediaSource.addSourceBuffer(mime);
            } catch (err) {
                this.onError(`创建 SourceBuffer 失败: ${err}`);
                return;
            }
            this.sourceBuffer = sb;
            this._updateEndHandler = () => {
                this.removing = false;
                this._pump();
            };
            sb.addEventListener('updateend', this._updateEndHandler);
            sb.addEventListener('error', () => {
                if (!this.destroyed) this.onError('SourceBuffer 追加数据出错');
            });
        }

        // 时间戳重定位：适配 ffmpeg 两种输出时间戳行为
        if (this.sourceBuffer) {
            try {
                this.sourceBuffer.timestampOffset = offset;
            } catch {
                /* 忽略 */
            }
            this.onLog(
                'info',
                `timestampOffset=${offset.toFixed(3)} (tfdt=${tfdtBase}, ts=${timescale}${fallback ? ', fallback' : ''})`
            );
            this.queue.push(initBytes);
            this._pump();
        }
    }

    /** 追加队列泵：串行 appendBuffer */
    _pump() {
        if (this.destroyed || !this.sourceBuffer || this.removing) return;
        // 媒体元素已进入错误态：停止追加与日志刷屏，
        // 由 App 层的 error 监听决定是否整体重建一次
        if (this.videoEl && this.videoEl.error) {
            this.queue = [];
            return;
        }
        const sb = this.sourceBuffer;
        if (sb.updating) return;

        if (this.queue.length > 0) {
            const chunk = this.queue.shift();
            try {
                sb.appendBuffer(chunk);
            } catch (err) {
                if (err && err.name === 'QuotaExceededError') {
                    // 配额超限：修剪缓冲区后重试
                    this.queue.unshift(chunk);
                    this._trimBuffer(true);
                } else {
                    this.onLog('error', `appendBuffer 失败: ${err}`);
                }
            }
            return;
        }

        // 队列为空：修剪已播放缓冲 / 结束流
        if (this._trimBuffer(false)) return;

        if (this.streamDone && !this.ended && this.mediaSource && this.mediaSource.readyState === 'open') {
            this.ended = true;
            try {
                this.mediaSource.endOfStream();
            } catch {
                /* 忽略 */
            }
        }
    }

    /**
     * 修剪已播放缓冲区
     * @param {boolean} force - 强制修剪（QuotaExceeded 时）
     * @returns {boolean} 是否触发了修剪
     */
    _trimBuffer(force) {
        const sb = this.sourceBuffer;
        const video = this.videoEl;
        if (!sb || sb.updating || this.removing) return false;
        if (!sb.buffered || sb.buffered.length === 0) return false;

        const currentTime = video ? video.currentTime : 0;
        const start = sb.buffered.start(0);
        const shouldTrim = force || start < currentTime - TRIM_KEEP_SEC;
        if (!shouldTrim) return false;

        try {
            this.removing = true;
            sb.remove(0, Math.max(start + 0.1, currentTime - TRIM_KEEP_SEC / 2));
            return true;
        } catch {
            this.removing = false;
            return false;
        }
    }

    /** seek 处理：目标不在缓冲区时重新拉流 */
    async _handleSeeking() {
        if (this.destroyed || !this.videoEl) return;
        const target = this.videoEl.currentTime;

        // 起播恢复进度触发的 seek：当前流已启动在相同目标位置，
        // 且尚无媒体数据落入缓冲（或目标已在缓冲内）时跳过重建——
        // 无谓的"二次拉流 + 二次初始化"是媒体错误的竞态来源。
        if (!this.streamDone && Math.abs(target - this.pendingStart) <= SEEK_TOLERANCE_SEC) {
            const sb = this.sourceBuffer;
            const mediaBuffered = !!(sb && sb.buffered && sb.buffered.length > 0);
            if (!mediaBuffered || this._isInBuffered(target)) {
                this.onLog('info', `起播 seek ${target.toFixed(1)}s 与拉流目标一致，跳过重建`);
                return;
            }
        }

        if (this._isInBuffered(target)) return;

        this.onLog('info', `seek 到未缓冲区域 ${target.toFixed(1)}s，重新拉流转码流`);
        await this._restartAt(target);
    }

    /** 判断时间点是否已在缓冲区内 */
    _isInBuffered(time) {
        const sb = this.sourceBuffer;
        if (!sb || !sb.buffered) return false;
        for (let i = 0; i < sb.buffered.length; i++) {
            if (
                time >= sb.buffered.start(i) - SEEK_TOLERANCE_SEC &&
                time <= sb.buffered.end(i) + SEEK_TOLERANCE_SEC
            ) {
                return true;
            }
        }
        return false;
    }

    /** 从指定时间重新拉流（重置 SourceBuffer 时间线） */
    async _restartAt(target) {
        if (this.destroyed) return;
        // MediaSource 已 endOfStream 时无法再追加，整体重建
        if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
            await this._recreate(target);
            return;
        }

        const gen = ++this.generation;
        // 中断当前拉流
        if (this.abortController) this.abortController.abort();
        this.queue = [];
        this.pendingInit = [];
        this.offsetResolved = false;
        this.streamDone = false;
        this.ended = false;

        const sb = this.sourceBuffer;
        if (sb) {
            try {
                if (sb.updating) sb.abort();
            } catch {
                /* 忽略 */
            }
            // 清空已有缓冲（避免时间线混杂），然后重定位
            try {
                this.removing = true;
                sb.remove(0, this.duration > 0 ? this.duration : 1e9);
            } catch {
                this.removing = false;
            }
            await new Promise((resolve) => {
                const done = () => {
                    sb.removeEventListener('updateend', done);
                    resolve();
                };
                sb.addEventListener('updateend', done);
                setTimeout(done, 1500); // 兜底超时
            });
            this.removing = false;
            if (gen !== this.generation || this.destroyed) return;
        }

        this.pendingStart = target;
        await this._startStream(this.filePath, target);
    }

    /** 整体重建（MediaSource 已关闭时） */
    async _recreate(target) {
        const videoEl = this.videoEl;
        const filePath = this.filePath;
        if (!videoEl) return;
        this._teardown();
        this.destroyed = false;
        this.pendingStart = target;
        try {
            await this.attach(videoEl, filePath, { startAt: target });
        } catch (err) {
            this.onError(`重建转码播放失败: ${err}`);
        }
    }

    /** 拆除内部资源（可重复调用） */
    _teardown() {
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        if (this.sourceBuffer && this._updateEndHandler) {
            this.sourceBuffer.removeEventListener('updateend', this._updateEndHandler);
        }
        if (this.videoEl && this._onSeeking) {
            this.videoEl.removeEventListener('seeking', this._onSeeking);
        }
        if (this.objectUrl) {
            URL.revokeObjectURL(this.objectUrl);
            this.objectUrl = null;
        }
        if (this.mediaSource) {
            try {
                if (this.mediaSource.readyState === 'open') {
                    this.mediaSource.endOfStream();
                }
            } catch {
                /* 忽略 */
            }
        }
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.queue = [];
        this.pendingInit = [];
    }

    /** 销毁播放器，停止转码流 */
    destroy() {
        this.destroyed = true;
        this.generation++;
        this._teardown();
        this.videoEl = null;
    }
}

/** 当前活动的转码播放器实例（切换视频时销毁重建） */
let activePlayer = null;

/**
 * 启动转码播放（供 App 调用）
 * @param {HTMLVideoElement} videoEl
 * @param {string} filePath
 * @param {Object} opts - { baseUrl, startAt, probe, hwAccel, videoCopy, audioStream, channelMode, onError, onLog }
 * @returns {Promise<TranscodePlayer>}
 */
async function startTranscodedPlayback(videoEl, filePath, opts = {}) {
    stopTranscodedPlayback();
    const player = new TranscodePlayer({
        baseUrl: opts.baseUrl,
        onError: opts.onError,
        onLog: opts.onLog,
        probe: opts.probe,
        hwAccel: opts.hwAccel,
        videoCopy: opts.videoCopy,
        audioStream: opts.audioStream,
        channelMode: opts.channelMode,
    });
    activePlayer = player;
    await player.attach(videoEl, filePath, { startAt: opts.startAt || 0 });
    return player;
}

/** 停止当前转码播放 */
function stopTranscodedPlayback() {
    if (activePlayer) {
        activePlayer.destroy();
        activePlayer = null;
    }
}

/** 当前是否处于转码播放（音轨/声道切换据此决定重启方式） */
function isTranscodeActive() {
    return activePlayer !== null && !activePlayer.destroyed;
}

export {
    isNativelyPlayable,
    isHlsPath,
    isHttpUrl,
    ALL_VIDEO_EXTENSIONS,
    ALL_VIDEO_EXTENSION_LIST,
    NATIVE_EXTENSIONS,
    HLS_EXTENSIONS,
    parseAvcCodecString,
    parseMdhdTimescale,
    findFirstTfdtBase,
    computeTimestampOffset,
    buildMime,
    concatChunks,
    walkBoxes,
    TranscodePlayer,
    startTranscodedPlayback,
    stopTranscodedPlayback,
    isTranscodeActive,
};
