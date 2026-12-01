//! 媒体转码流式播放支持
//!
//! WebView2 (Chromium) 内置的 ffmpeg 是精简构建，仅包含 Web 容器
//! （MP4/MOV/WebM/Ogg/HLS）的解封装器，不包含 Matroska/AVI/ASF/FLV 等
//! 容器，因此 `.mkv`/`.avi`/`.wmv`/`.flv` 等文件即使编码（H.264/AAC）
//! 可解码也无法直接播放。
//!
//! 本模块通过外部 ffmpeg 将任意容器/编码转码为分片 fMP4
//! （fragmented MP4），经本地 HTTP 服务以流式方式输出，
//! 前端通过 Media Source Extensions (MSE) 播放，从而支持所有视频格式。
//!
//! 流程:
//! 1. [`find_ffmpeg`] 定位 ffmpeg 可执行文件（sidecar / PATH）
//! 2. [`probe_media`] 解析容器时长与音视频编码信息
//! 3. [`start_server`] 启动 127.0.0.1 HTTP 服务：
//!    - `GET /probe?path=...`  → JSON 媒体信息
//!    - `GET /stream?path=...&start=SEC` → 分片 fMP4 字节流

use log::{error, info, warn};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use tiny_http::{Header, Response, Server, StatusCode};

/// 全局保存媒体服务端口号，供前端命令读取
static SERVER_PORT: AtomicU16 = AtomicU16::new(0);

/// 媒体探测结果（通过 `ffmpeg -i` 解析得到）
#[derive(Clone, Debug, Default, Serialize)]
pub struct ProbeResult {
    /// 总时长（秒），无法解析时为 0.0
    pub duration: f64,
    /// 是否包含视频流
    pub has_video: bool,
    /// 是否包含音频流
    pub has_audio: bool,
    /// 视频编码名称（如 h264、mpeg4、wmv3）
    pub video_codec: Option<String>,
    /// 音频编码名称（如 aac、mp3、ac3）
    pub audio_codec: Option<String>,
    /// 像素格式（如 yuv420p、yuv420p10le）
    pub pix_fmt: Option<String>,
    /// 视频宽度
    pub width: Option<u32>,
    /// 视频高度
    pub height: Option<u32>,
    /// 视频帧率（fps，如 30.30）
    pub fps: Option<f64>,
    /// 全部音轨（用于音轨切换）
    pub audio_streams: Vec<AudioTrackInfo>,
    /// 全部字幕轨（用于内嵌字幕选择）
    pub subtitle_streams: Vec<SubtitleTrackInfo>,
}

/// 一条音轨的探测信息
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AudioTrackInfo {
    /// 全局流索引（`-map 0:N` 使用）
    pub index: u32,
    /// 编码名（aac/mp3/ac3/...）
    pub codec: String,
    /// 声道数（无法解析时为 None）
    pub channels: Option<u32>,
    /// 语言代码（如 eng/jpn，无则 None）
    pub lang: Option<String>,
}

/// 一条字幕轨的探测信息
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SubtitleTrackInfo {
    /// 全局流索引（`-map 0:N` 使用）
    pub index: u32,
    /// 编码名（subrip/ssa/hdmv_pgs_subtitle/...）
    pub codec: String,
    /// 语言代码（如 chs/eng，无则 None）
    pub lang: Option<String>,
    /// 是否为文本字幕（可转成 WebVTT；PGS 等图形字幕为 false）
    pub text: bool,
}

/// 声道输出模式（对应前端"声道选择"设置）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelMode {
    /// 保持原始声道布局
    Orig,
    /// 立体声（>2 声道时下混）
    Stereo,
    /// 单声道
    Mono,
    /// 仅左声道
    Left,
    /// 仅右声道
    Right,
}

impl ChannelMode {
    /// 从查询串值解析（未识别值回退为立体声）
    pub fn parse(s: &str) -> Self {
        match s {
            "orig" => Self::Orig,
            "mono" => Self::Mono,
            "left" => Self::Left,
            "right" => Self::Right,
            _ => Self::Stereo,
        }
    }
}

/// `/stream` 转码选项（查询串 + 探测结果共同决定实际 ffmpeg 参数）
#[derive(Clone, Debug)]
pub struct StreamOptions {
    /// 硬件解码加速（`-hwaccel auto`；设备初始化失败时 ffmpeg 回退软件解码）
    pub hwaccel: bool,
    /// 允许视频流直通（`-c:v copy`，仅限 WebView2 可解码的 h264/yuv420p 组合）
    pub video_copy: bool,
    /// 选定音轨的全局流索引（None → 第一条音轨）
    pub audio_index: Option<u32>,
    /// 声道输出模式
    pub channel: ChannelMode,
    /// 媒体探测结果（编码/声道等决策依据）
    pub probe: ProbeResult,
}

impl StreamOptions {
    /// 用探测结果构造默认选项（开硬解 + 开直通 + 默认音轨 + 立体声）
    #[allow(dead_code)] // 测试与后续调用方使用；生产路径按查询串逐项构造
    pub fn from_probe(probe: ProbeResult) -> Self {
        StreamOptions {
            hwaccel: true,
            video_copy: true,
            audio_index: None,
            channel: ChannelMode::Stereo,
            probe,
        }
    }
}

/// 仅当视频为 WebView2 可硬解/可直通的组合时允许 `-c:v copy`
///
/// 直通要求编码 h264 且像素格式为 8-bit 4:2:0（10-bit h264 / HEVC
/// 无法通过 MSE 播放，必须重编码）。
fn can_copy_video(probe: &ProbeResult) -> bool {
    matches!(probe.video_codec.as_deref(), Some("h264"))
        && matches!(
            probe.pix_fmt.as_deref(),
            Some("yuv420p" | "yuvj420p" | "nv12" | "nv21")
        )
        && probe.width.is_some()
}

/// 仅当音轨为 AAC 且声道模式兼容时允许 `-c:a copy`
fn can_copy_audio(codec: &str, channels: Option<u32>, channel: ChannelMode) -> bool {
    if codec != "aac" {
        return false;
    }
    match channel {
        // 原始声道：保持源布局（含 5.1 等）
        ChannelMode::Orig => true,
        // 立体声：源必须已是双声道（单声道需上混、多声道需下混，均需重编码）
        ChannelMode::Stereo => channels == Some(2),
        // 左/右声道提取需要声道混合，必须重编码
        _ => false,
    }
}

/// 解析 `Stream #0:1(eng): Audio: ...` 中的全局流索引与语言
fn parse_stream_header(line: &str) -> Option<(u32, Option<String>)> {
    let after = line.trim_start().strip_prefix("Stream #")?;
    // 形如 "0:1(eng): Audio: ..." → 第 2 段为 "1(eng)" 或 "1"
    let rest = after.split(':').nth(1)?;
    let (idx_str, lang) = match rest.split_once('(') {
        Some((i, l)) => (i, Some(l.trim_end_matches(')').to_string())),
        None => (rest, None),
    };
    idx_str.trim().parse::<u32>().ok().map(|i| (i, lang))
}

/// 从音频流行解析声道数（`48000 Hz, stereo, fltp` → Some(2)）
fn parse_channels(line: &str) -> Option<u32> {
    let after_hz = line.split("Hz").nth(1)?;
    // "Hz" 后第一段是采样率残留，第二段是声道布局
    let token = after_hz.split(',').nth(1)?.trim();
    Some(match token {
        t if t.starts_with("mono") => 1,
        t if t.starts_with("stereo") => 2,
        t if t.starts_with("2.1") => 3,
        t if t.starts_with("3.1") || t.starts_with("quad") || t.starts_with("4.0") => 4,
        t if t.starts_with("5.0") => 5,
        t if t.starts_with("5.1") => 6,
        t if t.starts_with("6.1") => 7,
        t if t.starts_with("7.1") => 8,
        _ => return None,
    })
}

/// 从视频流行解析帧率（`..., 30.30 fps, 30.30 tbr` → Some(30.30)）
fn parse_fps(line: &str) -> Option<f64> {
    let idx = line.find(" fps")?;
    let before = &line[..idx];
    before.rsplit(", ").next()?.trim().parse().ok()
}

/// 文本类字幕编码（可经 ffmpeg 转成 WebVTT）
const TEXT_SUBTITLE_CODECS: &[&str] = &[
    "subrip", "ssa", "ass", "mov_text", "webvtt", "text", "eia_608", "eia_708",
];

/// ffmpeg 定位结果
pub struct FfmpegInfo {
    pub path: PathBuf,
    /// 来源说明（用于日志）
    pub source: String,
}

/// 解析 `ffmpeg -i` 输出中的 `Duration: HH:MM:SS.xx`
fn parse_duration_seconds(output: &str) -> f64 {
    for line in output.lines() {
        if let Some(idx) = line.find("Duration: ") {
            let rest = &line[idx + "Duration: ".len()..];
            let token = rest.split(',').next().unwrap_or("").trim();
            // 格式: 00:01:23.45
            let parts: Vec<&str> = token.split(':').collect();
            if parts.len() == 3 {
                let h: f64 = parts[0].trim().parse().unwrap_or(0.0);
                let m: f64 = parts[1].trim().parse().unwrap_or(0.0);
                let s: f64 = parts[2].trim().parse().unwrap_or(0.0);
                if h > 0.0 || m > 0.0 || s > 0.0 {
                    return h * 3600.0 + m * 60.0 + s;
                }
            }
            // Duration: N/A 时跳过
        }
    }
    0.0
}

/// 从一行 `Stream #...: Video: h264 (High) (avc1 / 0x...), yuv420p, 1920x1080, ...`
/// 中提取 (编码名, 像素格式, 宽, 高)
fn parse_video_stream_line(
    line: &str,
) -> (Option<String>, Option<String>, Option<u32>, Option<u32>) {
    let after = match line.find("Video: ") {
        Some(i) => &line[i + "Video: ".len()..],
        None => return (None, None, None, None),
    };
    // 编码名: "Video: " 之后第一个 '(' 之前的第一个词
    let codec = after
        .split('(')
        .next()
        .unwrap_or("")
        .split_whitespace()
        .next()
        .map(|s| s.trim_end_matches(',').to_string());

    // 逗号分割后各字段: [0]=编码信息, [1]=像素格式, [2]=分辨率 ...
    let fields: Vec<&str> = after.split(", ").collect();
    let mut pix_fmt = None;
    let mut width = None;
    let mut height = None;
    for field in &fields[1..] {
        let f = field.trim();
        // 像素格式: 如 "yuv420p(progressive)" 或 "yuv420p10le(tv, bt709)"
        if pix_fmt.is_none()
            && (f.starts_with("yuv")
                || f.starts_with("gbrp")
                || f.starts_with("nv12")
                || f.starts_with("nv21")
                || f.starts_with("rgb")
                || f.starts_with("bgr"))
        {
            pix_fmt = Some(f.split('(').next().unwrap_or(f).trim().to_string());
            continue;
        }
        // 分辨率: 1920x1080 [SAR ...]
        if width.is_none() {
            let res = f.split(' ').next().unwrap_or("");
            if let Some((w, h)) = res.split_once('x') {
                if let (Ok(w), Ok(h)) = (w.trim().parse::<u32>(), h.trim().parse::<u32>()) {
                    if w > 0 && h > 0 {
                        width = Some(w);
                        height = Some(h);
                    }
                }
            }
        }
    }
    (codec, pix_fmt, width, height)
}

/// 从一行 `Stream #...: Audio: aac (LC), 48000 Hz, ...` 中提取编码名
fn parse_audio_stream_line(line: &str) -> Option<String> {
    let after = line.find("Audio: ").map(|i| &line[i + "Audio: ".len()..])?;
    after
        .split('(')
        .next()
        .unwrap_or("")
        .split_whitespace()
        .next()
        .map(|s| s.trim_end_matches(',').to_string())
}

/// 解析 `ffmpeg -i` 的完整输出为 [`ProbeResult`]
///
/// 同时收集全部音轨/字幕轨（全局流索引、语言、声道、是否文本字幕）
/// 与视频帧率，供音轨切换、内嵌字幕与逐帧播放使用。
fn parse_probe_output(output: &str) -> ProbeResult {
    let duration = parse_duration_seconds(output);
    let mut result = ProbeResult {
        duration,
        ..Default::default()
    };
    for line in output.lines() {
        if !line.trim_start().starts_with("Stream #") {
            continue;
        }
        let (index, lang) = parse_stream_header(line).unwrap_or((u32::MAX, None));
        if line.contains("Video: ") && !result.has_video {
            let (codec, pix_fmt, w, h) = parse_video_stream_line(line);
            result.has_video = true;
            result.video_codec = codec;
            result.pix_fmt = pix_fmt;
            result.width = w;
            result.height = h;
            result.fps = parse_fps(line);
        } else if line.contains("Audio: ") {
            let codec = parse_audio_stream_line(line).unwrap_or_default();
            let channels = parse_channels(line);
            if result.audio_streams.is_empty() {
                // 兼容字段：保留第一条音轨的编码信息
                result.has_audio = true;
                result.audio_codec = if codec.is_empty() {
                    None
                } else {
                    Some(codec.clone())
                };
            }
            if index != u32::MAX && !result.audio_streams.iter().any(|t| t.index == index) {
                result.audio_streams.push(AudioTrackInfo {
                    index,
                    codec,
                    channels,
                    lang,
                });
            }
        } else if line.contains("Subtitle: ") {
            let codec = line
                .split("Subtitle: ")
                .nth(1)
                .map(|s| {
                    s.split('(')
                        .next()
                        .unwrap_or("")
                        .split_whitespace()
                        .next()
                        .unwrap_or("")
                        .trim_end_matches(',')
                        .to_string()
                })
                .unwrap_or_default();
            if index != u32::MAX && !result.subtitle_streams.iter().any(|t| t.index == index) {
                result.subtitle_streams.push(SubtitleTrackInfo {
                    index,
                    text: TEXT_SUBTITLE_CODECS.contains(&codec.as_str()),
                    codec,
                    lang,
                });
            }
        }
    }
    // 行级解析未拿到 has_audio（如异常输出）但存在音轨时兜底
    if !result.audio_streams.is_empty() {
        result.has_audio = true;
        if result.audio_codec.is_none() {
            result.audio_codec = Some(result.audio_streams[0].codec.clone());
        }
    }
    result
}

/// 定位 ffmpeg 可执行文件。
///
/// 查找顺序:
/// 1. 环境变量 `APLAYER_FFMPEG`
/// 2. 可执行文件同目录（sidecar 命名 `ffmpeg-<target-triple>.exe` 或 `ffmpeg.exe`）
/// 3. 工程内 `src-tauri/binaries/`
/// 4. 系统 PATH
pub fn find_ffmpeg() -> Result<FfmpegInfo, String> {
    let mut candidates: Vec<(PathBuf, String)> = Vec::new();

    // 1. 环境变量
    if let Ok(p) = std::env::var("APLAYER_FFMPEG") {
        if !p.is_empty() {
            candidates.push((PathBuf::from(&p), "环境变量 APLAYER_FFMPEG".into()));
        }
    }

    // 2. 可执行文件同目录（含 sidecar 命名）
    let exe_names: Vec<String> = if cfg!(windows) {
        vec![
            format!("ffmpeg-{}-msvc.exe", "x86_64-pc-windows"),
            "ffmpeg.exe".to_string(),
        ]
    } else {
        vec!["ffmpeg".to_string()]
    };

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
            // cargo run / tauri dev 时回溯到 src-tauri/binaries
            if let Some(parent) = dir.parent() {
                search_dirs.push(parent.join("binaries"));
                search_dirs.push(parent.join("src-tauri").join("binaries"));
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        search_dirs.push(cwd.join("binaries"));
        search_dirs.push(cwd.join("src-tauri").join("binaries"));
    }

    for dir in &search_dirs {
        for name in &exe_names {
            candidates.push((dir.join(name), format!("目录 {:?}", dir)));
        }
    }

    for (path, source) in &candidates {
        if path.is_file() {
            info!("找到 ffmpeg: {:?} ({})", path, source);
            return Ok(FfmpegInfo {
                path: path.clone(),
                source: source.clone(),
            });
        }
    }

    // 4. PATH
    for name in &exe_names {
        if let Ok(out) = Command::new(name)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            if out.success() {
                info!("找到 ffmpeg (PATH): {}", name);
                return Ok(FfmpegInfo {
                    path: PathBuf::from(name),
                    source: "系统 PATH".into(),
                });
            }
        }
    }

    Err("未找到 ffmpeg 可执行文件（请将其置于应用目录或安装到 PATH）".to_string())
}

/// 路径是否可交给 ffmpeg 读取（本地文件或 http/https 远程地址）
fn is_readable_media(path: &str) -> bool {
    path.starts_with("http://") || path.starts_with("https://") || Path::new(path).is_file()
}

/// 探测媒体文件信息（运行 `ffmpeg -i` 并解析输出）
///
/// 本地文件与 http/https 远程地址均支持。
pub fn probe_media(ffmpeg: &Path, path: &str) -> Result<ProbeResult, String> {
    if !is_readable_media(path) {
        return Err(format!("文件不存在: {}", path));
    }
    let output = Command::new(ffmpeg)
        .arg("-hide_banner")
        .arg("-i")
        .arg(path)
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .stdout(Stdio::null())
        .output()
        .map_err(|e| format!("运行 ffmpeg 失败: {}", e))?;

    // ffmpeg -i 不带输出目标时退出码非 0，信息输出在 stderr
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if stderr.contains("Invalid data found") || stderr.contains("moov atom not found") {
        return Err(format!("无法识别的媒体文件: {}", path));
    }
    if !stderr.contains("Stream #") && stderr.contains("Invalid") {
        return Err(format!("无法解析媒体文件: {}", path));
    }
    Ok(parse_probe_output(&stderr))
}

/// 单条探测缓存（键为路径 + 修改时间），避免一次加载重复运行 `ffmpeg -i`
static PROBE_CACHE: std::sync::Mutex<Option<(String, Option<std::time::SystemTime>, ProbeResult)>> =
    std::sync::Mutex::new(None);

/// 带缓存的探测：同一文件未被修改时直接返回缓存结果
pub fn probe_cached(ffmpeg: &Path, path: &str) -> Result<ProbeResult, String> {
    let mtime = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    if let Ok(cache) = PROBE_CACHE.lock() {
        if let Some((p, t, r)) = cache.as_ref() {
            if p == path && *t == mtime {
                return Ok(r.clone());
            }
        }
    }
    let result = probe_media(ffmpeg, path)?;
    if let Ok(mut cache) = PROBE_CACHE.lock() {
        *cache = Some((path.to_string(), mtime, result.clone()));
    }
    Ok(result)
}

/// 解析实际生效的音轨（优先选定音轨，回退第一条音轨）
fn resolve_audio_track(opts: &StreamOptions) -> Option<&AudioTrackInfo> {
    if !opts.probe.has_audio {
        return None;
    }
    opts.audio_index
        .and_then(|i| opts.probe.audio_streams.iter().find(|t| t.index == i))
        .or_else(|| opts.probe.audio_streams.first())
}

/// 构造 ffmpeg 输出分片 fMP4 的参数
///
/// 直通路径（`video_copy` 且编码为 WebView2 可解的 h264/yuv420p）：
/// `-c:v copy` 直接搬运视频流，不重编码——CPU 占用极低且无画质损失；
/// 否则重编码为 H.264 (libx264)，并在 `hwaccel` 开启时先尝试
/// `-hwaccel auto` 硬件解码（设备初始化失败时 ffmpeg 自动回退软件）。
///
/// - 音频默认 AAC-LC；源为 AAC 且声道模式兼容时同样 `-c:a copy` 直通
/// - 声道模式（`ChannelMode`）决定 `-ac`/`-af pan` 处理
/// - `frag_keyframe+empty_moov+default_base_moof` 输出可被 MSE 增量追加的 fMP4
/// - 重编码路径 `-force_key_frames` 每 2 秒一个关键帧；直通路径按源关键帧分片
/// - 输入 `-ss` 快速定位（重编码精确到目标时间点；直通为关键帧级定位）
fn build_stream_args(path: &str, start_sec: f64, opts: &StreamOptions) -> Vec<String> {
    let copy_video = opts.video_copy && can_copy_video(&opts.probe);
    let mut args = vec![
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-nostdin".to_string(),
    ];
    if start_sec > 0.0 {
        args.push("-ss".to_string());
        args.push(format!("{:.3}", start_sec));
    }
    // 硬件解码为输入侧选项，须置于 -i 之前；直通时不参与解码，无需设置
    if !copy_video && opts.hwaccel {
        args.push("-hwaccel".to_string());
        args.push("auto".to_string());
    }
    args.extend([
        "-fflags".to_string(),
        "+genpts".to_string(),
        "-i".to_string(),
        path.to_string(),
        // 视频: 第一个视频流（均可选）
        "-map".to_string(),
        "0:v:0?".to_string(),
    ]);
    // 音频: 选定音轨（全局流索引）或第一个音轨
    match resolve_audio_track(opts) {
        Some(track) => {
            args.push("-map".to_string());
            args.push(format!("0:{}?", track.index));
        }
        None => {
            args.push("-map".to_string());
            args.push("0:a:0?".to_string());
        }
    }

    // 视频编码：直通 or H.264 重编码（兼容性最好的编码，所有 WebView2 版本均可解码）
    if copy_video {
        args.push("-c:v".to_string());
        args.push("copy".to_string());
    } else {
        args.extend([
            "-c:v".to_string(),
            "libx264".to_string(),
            "-preset".to_string(),
            "veryfast".to_string(),
            "-crf".to_string(),
            "21".to_string(),
            "-pix_fmt".to_string(),
            "yuv420p".to_string(),
            // 每 2 秒强制一个关键帧（流式分片粒度）
            "-force_key_frames".to_string(),
            "expr:gte(t,n_forced*2)".to_string(),
            "-max_muxing_queue_size".to_string(),
            "1024".to_string(),
        ]);
    }

    // 音频编码：兼容时直通，否则 AAC-LC + 声道处理
    if opts.probe.has_audio {
        let track = resolve_audio_track(opts);
        let codec = track.map(|t| t.codec.as_str()).unwrap_or("");
        let channels = track.and_then(|t| t.channels);
        if can_copy_audio(codec, channels, opts.channel) {
            args.push("-c:a".to_string());
            args.push("copy".to_string());
        } else {
            args.extend([
                "-c:a".to_string(),
                "aac".to_string(),
                "-b:a".to_string(),
                "160k".to_string(),
            ]);
            match opts.channel {
                ChannelMode::Stereo => {
                    args.push("-ac".to_string());
                    args.push("2".to_string());
                }
                ChannelMode::Mono => {
                    args.push("-ac".to_string());
                    args.push("1".to_string());
                }
                // 单声道源没有右声道可取，退化为单声道
                ChannelMode::Left | ChannelMode::Right if channels == Some(1) => {
                    args.push("-ac".to_string());
                    args.push("1".to_string());
                }
                ChannelMode::Left => {
                    args.push("-af".to_string());
                    args.push("pan=mono|c0=c0".to_string());
                }
                ChannelMode::Right => {
                    args.push("-af".to_string());
                    args.push("pan=mono|c0=c1".to_string());
                }
                // 原始声道：不加 -ac，保持源布局（原生 AAC 编码器支持 5.1 等布局）
                ChannelMode::Orig => {}
            }
        }
    }
    args.extend([
        // fMP4 分片输出（MSE 可增量追加）
        "-movflags".to_string(),
        "+frag_keyframe+empty_moov+default_base_moof".to_string(),
        "-f".to_string(),
        "mp4".to_string(),
        "pipe:1".to_string(),
    ]);
    args
}

/// 简易 URL 查询串解析: `a=1&b=2` -> [("a","1"),("b","2")]
fn parse_query(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|s| !s.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (percent_decode(k), percent_decode(v))
        })
        .collect()
}

/// 简易 percent 解码（UTF-8）
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() + 1 && i + 2 <= bytes.len() - 1 + 1 => {
                let hex = bytes.get(i + 1..i + 3);
                match hex.and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()) {
                    Some(b) => {
                        out.push(b);
                        i += 3;
                    }
                    None => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 构造 CORS 响应头（本地媒体服务需允许 WebView 跨源 fetch）
fn cors_headers() -> Vec<Header> {
    vec![
        Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
        Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, OPTIONS"[..]).unwrap(),
        Header::from_bytes(&b"Access-Control-Allow-Headers"[..], &b"*"[..]).unwrap(),
    ]
}

/// 为响应附加 CORS 头
fn with_cors<R: std::io::Read>(mut response: Response<R>) -> Response<R> {
    for header in cors_headers() {
        response.add_header(header);
    }
    response
}

/// 构造 {"error": "..."} JSON 响应体（正确转义反斜杠/引号）
fn error_json(message: &str) -> String {
    serde_json::json!({ "error": message }).to_string()
}

/// 读取子进程 stderr 尾部（用于错误响应）
fn stderr_tail(bytes: &[u8], max_chars: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed: String = text
        .chars()
        .rev()
        .take(max_chars)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    trimmed.replace('\\', "\\\\").replace('"', "\\\"")
}

/// 从查询串取字符串参数
fn param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

/// 处理单个 HTTP 请求
fn handle_request(ffmpeg: &Path, request: tiny_http::Request) {
    let url = request.url().to_string();
    let (path_part, query) = match url.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (url.clone(), String::new()),
    };
    let params = parse_query(&query);

    // CORS 预检
    if request.method() == &tiny_http::Method::Options {
        let _ = request.respond(with_cors(Response::empty(204)));
        return;
    }

    match path_part.as_str() {
        "/probe" => {
            let response = match param(&params, "path") {
                Some(p) => match probe_cached(ffmpeg, p) {
                    Ok(info) => match serde_json::to_string(&info) {
                        Ok(json) => Response::from_string(json).with_header(
                            Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                                .unwrap(),
                        ),
                        Err(e) => {
                            Response::from_string(error_json(&e.to_string())).with_status_code(500)
                        }
                    },
                    Err(e) => Response::from_string(error_json(&e)).with_status_code(400),
                },
                None => Response::from_string(error_json("missing path")).with_status_code(400),
            };
            let _ = request.respond(with_cors(response));
        }
        "/stream" => {
            let start: f64 = param(&params, "start")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0.0);
            // 直通/硬解/音轨/声道选项（缺省：开直通、开硬解、默认音轨、立体声）
            let hwaccel = param(&params, "hw") != Some("0");
            let video_copy = param(&params, "copy") != Some("0");
            let audio_index: Option<u32> = param(&params, "audio").and_then(|v| v.parse().ok());
            let channel = param(&params, "ch")
                .map(ChannelMode::parse)
                .unwrap_or(ChannelMode::Stereo);

            let Some(file_path) = param(&params, "path").map(|s| s.to_string()) else {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"missing path\"}").with_status_code(400),
                ));
                return;
            };

            if !is_readable_media(&file_path) {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"file not found\"}").with_status_code(404),
                ));
                return;
            }

            let probe = match probe_cached(ffmpeg, &file_path) {
                Ok(p) => p,
                Err(e) => {
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&e)).with_status_code(400),
                    ));
                    return;
                }
            };
            let opts = StreamOptions {
                hwaccel,
                video_copy,
                audio_index,
                channel,
                probe,
            };
            let args = build_stream_args(&file_path, start, &opts);
            let copy_video = opts.video_copy && can_copy_video(&opts.probe);
            info!(
                "启动转码流: {} (start={:.2}s, copy_video={}, hwaccel={}, audio={:?}, ch={:?})",
                file_path, start, copy_video, opts.hwaccel, opts.audio_index, opts.channel
            );
            match Command::new(ffmpeg)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(mut child) => {
                    let stdout = child.stdout.take().expect("stdout 已捕获");
                    // 流式转发 ffmpeg 输出（data_length=None → chunked 传输）；
                    // ffmpeg 结束或客户端断开时自然终止
                    let response = Response::new(
                        StatusCode(200),
                        vec![Header::from_bytes(&b"Content-Type"[..], &b"video/mp4"[..]).unwrap()],
                        stdout,
                        None,
                        None,
                    );
                    let _ = request.respond(with_cors(response));
                    // 回收子进程（客户端断开后 ffmpeg 会因管道破裂退出）
                    match child.wait() {
                        Ok(status) if !status.success() => {
                            warn!("ffmpeg 转码进程退出: {:?} ({})", status, file_path);
                        }
                        Err(e) => warn!("等待 ffmpeg 退出失败: {}", e),
                        _ => {}
                    }
                }
                Err(e) => {
                    error!("启动 ffmpeg 失败: {}", e);
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&format!("spawn failed: {}", e)))
                            .with_status_code(500),
                    ));
                }
            }
        }
        "/thumbnail" => {
            // 进度条悬停缩略图：ffmpeg 抽单帧 → JPEG
            let file_path = param(&params, "path").map(|s| s.to_string());
            let t: f64 = param(&params, "t")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0.0);
            let w: u32 = param(&params, "w")
                .and_then(|v| v.parse().ok())
                .map(|v: u32| v.clamp(32, 640))
                .unwrap_or(160);

            let Some(file_path) = file_path else {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"missing path\"}").with_status_code(400),
                ));
                return;
            };
            if !is_readable_media(&file_path) {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"file not found\"}").with_status_code(404),
                ));
                return;
            }

            let args = vec![
                "-hide_banner".to_string(),
                "-loglevel".to_string(),
                "error".to_string(),
                "-nostdin".to_string(),
                "-ss".to_string(),
                format!("{:.3}", t.max(0.0)),
                "-i".to_string(),
                file_path.clone(),
                "-frames:v".to_string(),
                "1".to_string(),
                "-vf".to_string(),
                format!("scale={}:-2", w),
                "-q:v".to_string(),
                "4".to_string(),
                "-f".to_string(),
                "mjpeg".to_string(),
                "pipe:1".to_string(),
            ];
            match Command::new(ffmpeg)
                .args(&args)
                .stdin(Stdio::null())
                .output()
            {
                Ok(out) if out.status.success() && !out.stdout.is_empty() => {
                    let _ =
                        request.respond(with_cors(Response::from_data(out.stdout).with_header(
                            Header::from_bytes(&b"Content-Type"[..], &b"image/jpeg"[..]).unwrap(),
                        )));
                }
                Ok(out) => {
                    let tail = stderr_tail(&out.stderr, 300);
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&format!("缩略图提取失败: {}", tail)))
                            .with_status_code(500),
                    ));
                }
                Err(e) => {
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&format!("spawn failed: {}", e)))
                            .with_status_code(500),
                    ));
                }
            }
        }
        "/subtitle" => {
            // 外挂字幕转 WebVTT（path=字幕文件）或内嵌字幕轨提取（path=视频 + stream=N）
            let file_path = param(&params, "path").map(|s| s.to_string());
            let stream: Option<u32> = param(&params, "stream").and_then(|v| v.parse().ok());

            let Some(file_path) = file_path else {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"missing path\"}").with_status_code(400),
                ));
                return;
            };
            if !is_readable_media(&file_path) {
                let _ = request.respond(with_cors(
                    Response::from_string("{\"error\":\"file not found\"}").with_status_code(404),
                ));
                return;
            }

            let mut args = vec![
                "-hide_banner".to_string(),
                "-loglevel".to_string(),
                "error".to_string(),
                "-nostdin".to_string(),
                "-i".to_string(),
                file_path.clone(),
            ];
            if let Some(n) = stream {
                args.push("-map".to_string());
                args.push(format!("0:{}", n));
            }
            args.extend(["-f".to_string(), "webvtt".to_string(), "pipe:1".to_string()]);

            let mut out = Command::new(ffmpeg).args(&args).stdin(Stdio::null()).output();
            // UTF-8 解码失败时（GBK 编码中文字幕常见），按 -sub_charenc GBK 重试一次
            let failed = matches!(&out, Ok(o) if !o.status.success() || o.stdout.is_empty());
            if failed && stream.is_none() && !file_path.starts_with("http") {
                let mut gbk_args = args.clone();
                // -sub_charenc 为输入侧选项，须插在 -i 之前
                let pos = gbk_args.iter().position(|a| a == "-i").unwrap_or(4);
                gbk_args.insert(pos, "GBK".to_string());
                gbk_args.insert(pos, "-sub_charenc".to_string());
                if let Ok(retry) = Command::new(ffmpeg)
                    .args(&gbk_args)
                    .stdin(Stdio::null())
                    .output()
                {
                    if retry.status.success() && !retry.stdout.is_empty() {
                        info!("字幕按 GBK 重试成功: {}", file_path);
                        out = Ok(retry);
                    }
                }
            }

            match out {
                Ok(out) if out.status.success() && !out.stdout.is_empty() => {
                    let vtt = String::from_utf8_lossy(&out.stdout).into_owned();
                    let _ = request.respond(with_cors(
                        Response::from_string(vtt).with_header(
                            Header::from_bytes(
                                &b"Content-Type"[..],
                                &b"text/vtt; charset=utf-8"[..],
                            )
                            .unwrap(),
                        ),
                    ));
                }
                Ok(out) => {
                    let tail = stderr_tail(&out.stderr, 400);
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&format!("字幕提取失败: {}", tail)))
                            .with_status_code(400),
                    ));
                }
                Err(e) => {
                    let _ = request.respond(with_cors(
                        Response::from_string(error_json(&format!("spawn failed: {}", e)))
                            .with_status_code(500),
                    ));
                }
            }
        }
        "/health" => {
            let _ = request.respond(with_cors(Response::from_string("{\"ok\":true}")));
        }
        _ => {
            let _ = request.respond(with_cors(
                Response::from_string("{\"error\":\"not found\"}").with_status_code(404),
            ));
        }
    }
}

/// 启动本地媒体 HTTP 服务（后台线程），返回绑定端口
///
/// 每个请求在独立线程处理：`/stream` 会持续占用连接直到播放结束，
/// 单线程循环会被长连接阻塞，导致播放期间 /probe、/thumbnail、
/// /subtitle 等请求全部排队超时。
pub fn start_server(ffmpeg: PathBuf) -> Result<u16, String> {
    let server = Server::http("127.0.0.1:0").map_err(|e| format!("启动媒体服务失败: {}", e))?;
    let port = server.server_addr().to_ip().map(|a| a.port()).unwrap_or(0);
    SERVER_PORT.store(port, Ordering::SeqCst);
    info!("媒体转码服务已启动: http://127.0.0.1:{}", port);

    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            let ffmpeg = ffmpeg.clone();
            // 每请求一线程，避免 /stream 长连接阻塞其它端点
            std::thread::spawn(move || handle_request(&ffmpeg, request));
        }
    });
    Ok(port)
}

/// 获取媒体服务端口号（0 表示未启动）
pub fn server_port() -> u16 {
    SERVER_PORT.load(Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_OUTPUT: &str = r#"
Input #0, matroska,webm, from 'test.mkv':
  Metadata:
    title           : Sample
  Duration: 00:01:23.45, start: 0.000000, bitrate: 1234 kb/s
    Stream #0:0: Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 25 fps, 25 tbr, 1k tbn, 50 tbc (default)
    Stream #0:1(eng): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s (default)
"#;

    const AVI_OUTPUT: &str = r#"
Input #0, avi, from 'test.avi':
  Duration: 00:00:10.00, start: 0.000000, bitrate: 500 kb/s
    Stream #0:0: Video: mpeg4 (Simple Profile) (FMP4 / 0x34504D46), yuv420p, 640x480 [SAR 1:1 DAR 4:3], 30 fps, 30 tbr, 30 tbn, 30 tbc
    Stream #0:1: Audio: mp3 (U[0][0][0] / 0x0055), 44100 Hz, stereo, s16p, 128 kb/s
"#;

    #[test]
    fn test_parse_duration() {
        assert!((parse_duration_seconds(SAMPLE_OUTPUT) - 83.45).abs() < 0.01);
        assert_eq!(parse_duration_seconds("Duration: N/A"), 0.0);
        assert_eq!(parse_duration_seconds("no duration here"), 0.0);
    }

    #[test]
    fn test_parse_probe_mkv() {
        let r = parse_probe_output(SAMPLE_OUTPUT);
        assert!(r.has_video);
        assert!(r.has_audio);
        assert_eq!(r.video_codec.as_deref(), Some("h264"));
        assert_eq!(r.audio_codec.as_deref(), Some("aac"));
        assert_eq!(r.pix_fmt.as_deref(), Some("yuv420p"));
        assert_eq!(r.width, Some(1920));
        assert_eq!(r.height, Some(1080));
    }

    #[test]
    fn test_parse_probe_avi_mpeg4_mp3() {
        let r = parse_probe_output(AVI_OUTPUT);
        assert!(r.has_video);
        assert!(r.has_audio);
        assert_eq!(r.video_codec.as_deref(), Some("mpeg4"));
        assert_eq!(r.audio_codec.as_deref(), Some("mp3"));
        assert_eq!(r.width, Some(640));
        assert_eq!(r.height, Some(480));
    }

    #[test]
    fn test_parse_probe_no_audio() {
        let out = r#"
Input #0, matroska,webm, from 'silent.mkv':
  Duration: 00:00:05.00, start: 0.000000, bitrate: 100 kb/s
    Stream #0:0: Video: vp9, yuv420p(tv, bt709), 1280x720, 30 fps, 30 tbr, 1k tbn, 1k tbc (default)
"#;
        let r = parse_probe_output(out);
        assert!(r.has_video);
        assert!(!r.has_audio);
        assert_eq!(r.video_codec.as_deref(), Some("vp9"));
        assert_eq!(r.pix_fmt.as_deref(), Some("yuv420p"));
    }

    #[test]
    fn test_parse_query_and_percent_decode() {
        let q = parse_query("path=C%3A%5CVideos%5Ctest.mkv&start=12.5");
        assert_eq!(q.len(), 2);
        assert_eq!(q[0].1, "C:\\Videos\\test.mkv");
        assert_eq!(q[1].1, "12.5");

        let q2 = parse_query("path=%2Fhome%2Fuser%2Fa+b.mkv");
        assert_eq!(q2[0].1, "/home/user/a b.mkv");
    }

    /// 构造测试用 ProbeResult
    fn probe_of(video: &str, pix: &str, audio: &str, channels: Option<u32>) -> ProbeResult {
        let mut p = ProbeResult {
            duration: 10.0,
            has_video: !video.is_empty(),
            has_audio: !audio.is_empty(),
            video_codec: (!video.is_empty()).then(|| video.to_string()),
            audio_codec: (!audio.is_empty()).then(|| audio.to_string()),
            pix_fmt: (!pix.is_empty()).then(|| pix.to_string()),
            width: Some(1920),
            height: Some(1080),
            fps: Some(30.0),
            audio_streams: Vec::new(),
            subtitle_streams: Vec::new(),
        };
        if !audio.is_empty() {
            p.audio_streams.push(AudioTrackInfo {
                index: 1,
                codec: audio.to_string(),
                channels,
                lang: None,
            });
        }
        p
    }

    fn default_opts(probe: ProbeResult) -> StreamOptions {
        StreamOptions::from_probe(probe)
    }

    #[test]
    fn test_stream_args_h264_aac_copy_path() {
        // h264 + yuv420p + aac 立体声 → 视频/音频全部直通，无硬解参数
        let probe = probe_of("h264", "yuv420p", "aac", Some(2));
        let args = build_stream_args("C:\\test.mkv", 0.0, &default_opts(probe));
        assert!(args.contains(&"-c:v".to_string()) && args.contains(&"copy".to_string()));
        let v = args.iter().position(|a| a == "-c:v").unwrap();
        assert_eq!(args[v + 1], "copy", "h264 应直通");
        assert!(!args.contains(&"libx264".to_string()), "直通时不应重编码");
        assert!(!args.contains(&"-hwaccel".to_string()), "直通时不参与解码");
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "copy", "aac 立体声应直通");
        assert!(args.contains(&"+frag_keyframe+empty_moov+default_base_moof".to_string()));
        assert!(args.contains(&"pipe:1".to_string()));
        // start=0 时不带 -ss
        assert!(!args.contains(&"-ss".to_string()));
    }

    #[test]
    fn test_stream_args_reencode_with_hwaccel() {
        // 非 h264（mpeg4/mp3）→ libx264 重编码 + -hwaccel auto + AAC
        let probe = probe_of("mpeg4", "yuv420p", "mp3", Some(2));
        let args = build_stream_args("C:\\test.avi", 0.0, &default_opts(probe));
        assert!(args.contains(&"libx264".to_string()));
        assert!(args.contains(&"-force_key_frames".to_string()));
        let hw = args
            .iter()
            .position(|a| a == "-hwaccel")
            .expect("应包含 -hwaccel");
        assert_eq!(args[hw + 1], "auto");
        // -hwaccel 须在 -i 之前
        let i = args.iter().position(|a| a == "-i").unwrap();
        assert!(hw < i, "-hwaccel 必须是输入侧选项");
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "aac");
        // 立体声默认 -ac 2
        assert!(args.contains(&"-ac".to_string()) && args.contains(&"2".to_string()));
    }

    #[test]
    fn test_stream_args_hw_disabled_and_copy_disabled() {
        let probe = probe_of("h264", "yuv420p", "aac", Some(2));

        let mut opts = default_opts(probe.clone());
        opts.hwaccel = false;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        assert!(!args.contains(&"-hwaccel".to_string()));

        // 关闭直通 → 即使 h264 也重编码
        let mut opts = default_opts(probe);
        opts.video_copy = false;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        assert!(args.contains(&"libx264".to_string()));
    }

    #[test]
    fn test_stream_args_start_ss() {
        let probe = probe_of("mpeg4", "yuv420p", "mp3", Some(2));
        let args = build_stream_args("C:\\t.mkv", 30.5, &default_opts(probe));
        let ss = args.iter().position(|a| a == "-ss").expect("应包含 -ss");
        assert_eq!(args[ss + 1], "30.500");
    }

    #[test]
    fn test_stream_args_10bit_h264_not_copyable() {
        // 10-bit h264 WebView2 无法解码 → 重编码
        let probe = probe_of("h264", "yuv420p10le", "aac", Some(2));
        let args = build_stream_args("C:\\t.mkv", 0.0, &default_opts(probe));
        assert!(args.contains(&"libx264".to_string()));
    }

    #[test]
    fn test_stream_args_channel_modes() {
        // 左声道提取 → pan 滤镜且音频重编码
        let probe = probe_of("h264", "yuv420p", "aac", Some(2));
        let mut opts = default_opts(probe.clone());
        opts.channel = ChannelMode::Left;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let af = args
            .iter()
            .position(|a| a == "-af")
            .expect("左声道应有 -af");
        assert_eq!(args[af + 1], "pan=mono|c0=c0");
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "aac", "声道提取需重编码");

        // 单声道
        let mut opts = default_opts(probe.clone());
        opts.channel = ChannelMode::Mono;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let ac = args.iter().position(|a| a == "-ac").unwrap();
        assert_eq!(args[ac + 1], "1");

        // 单声道源 + 右声道请求 → 退化为单声道（避免 pan 取不存在的 c1）
        let probe_mono = probe_of("h264", "yuv420p", "aac", Some(1));
        let mut opts = default_opts(probe_mono);
        opts.channel = ChannelMode::Right;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        assert!(!args.contains(&"-af".to_string()));
        let ac = args.iter().position(|a| a == "-ac").unwrap();
        assert_eq!(args[ac + 1], "1");
    }

    #[test]
    fn test_stream_args_audio_track_selection() {
        // 多音轨：选择第二条（全局索引 3，mp3）→ map 0:3 且重编码
        let mut probe = probe_of("h264", "yuv420p", "aac", Some(2));
        probe.audio_streams.push(AudioTrackInfo {
            index: 3,
            codec: "mp3".to_string(),
            channels: Some(2),
            lang: Some("jpn".into()),
        });
        let mut opts = default_opts(probe);
        opts.audio_index = Some(3);
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let map_pos = args
            .windows(2)
            .position(|w| w[0] == "-map" && w[1] == "0:3?")
            .expect("应 map 选定音轨");
        assert!(map_pos > 0);
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "aac", "mp3 音轨需重编码为 AAC");

        // 选定音轨为 aac 立体声 → 直通
        let mut opts = default_opts(probe_of("h264", "yuv420p", "aac", Some(2)));
        opts.audio_index = Some(1);
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "copy");
    }

    #[test]
    fn test_stream_args_aac_51_orig_kept() {
        // 5.1 AAC + 原始声道 → 直通保留布局
        let probe = probe_of("h264", "yuv420p", "aac", Some(6));
        let mut opts = default_opts(probe.clone());
        opts.channel = ChannelMode::Orig;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "copy");
        assert!(!args.contains(&"-ac".to_string()));

        // 5.1 AAC + 立体声请求 → 下混重编码
        let mut opts = default_opts(probe);
        opts.channel = ChannelMode::Stereo;
        let args = build_stream_args("C:\\t.mkv", 0.0, &opts);
        let a = args.iter().position(|a| a == "-c:a").unwrap();
        assert_eq!(args[a + 1], "aac");
        let ac = args.iter().position(|a| a == "-ac").unwrap();
        assert_eq!(args[ac + 1], "2");
    }

    #[test]
    fn test_stream_args_no_audio_stream() {
        let probe = probe_of("h264", "yuv420p", "", None);
        let args = build_stream_args("C:\\t.mkv", 0.0, &default_opts(probe));
        assert!(args.windows(2).any(|w| w[0] == "-map" && w[1] == "0:a:0?"));
        assert!(!args.contains(&"-c:a".to_string()));
    }

    #[test]
    fn test_parse_probe_streams_and_fps() {
        let out = r#"
Input #0, matroska,webm, from 'multi.mkv':
  Duration: 00:10:00.00, start: 0.000000, bitrate: 4000 kb/s
    Stream #0:0: Video: h264 (High), yuv420p, 1920x1080 [SAR 1:1 DAR 16:9], 30.30 fps, 30.30 tbr, 1k tbn (default)
    Stream #0:1(jpn): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s (default)
    Stream #0:2(chi): Audio: ac3, 48000 Hz, 5.1(side), fltp, 448 kb/s
    Stream #0:3(chs): Subtitle: subrip (default)
    Stream #0:4(eng): Subtitle: hdmv_pgs_subtitle
    Stream #0:5: Attachment: TTF (default)
"#;
        let r = parse_probe_output(out);
        assert_eq!(r.fps, Some(30.30));
        assert!(r.has_video && r.has_audio);
        assert_eq!(r.audio_streams.len(), 2);
        assert_eq!(r.audio_streams[0].index, 1);
        assert_eq!(r.audio_streams[0].codec, "aac");
        assert_eq!(r.audio_streams[0].channels, Some(2));
        assert_eq!(r.audio_streams[0].lang.as_deref(), Some("jpn"));
        assert_eq!(r.audio_streams[1].index, 2);
        assert_eq!(r.audio_streams[1].codec, "ac3");
        assert_eq!(r.audio_streams[1].channels, Some(6));
        assert_eq!(r.subtitle_streams.len(), 2);
        assert_eq!(r.subtitle_streams[0].index, 3);
        assert!(r.subtitle_streams[0].text, "subrip 是文本字幕");
        assert_eq!(r.subtitle_streams[0].lang.as_deref(), Some("chs"));
        assert_eq!(r.subtitle_streams[1].codec, "hdmv_pgs_subtitle");
        assert!(!r.subtitle_streams[1].text, "PGS 是图形字幕");
    }

    #[test]
    fn test_channel_mode_parse() {
        assert_eq!(ChannelMode::parse("orig"), ChannelMode::Orig);
        assert_eq!(ChannelMode::parse("mono"), ChannelMode::Mono);
        assert_eq!(ChannelMode::parse("left"), ChannelMode::Left);
        assert_eq!(ChannelMode::parse("right"), ChannelMode::Right);
        assert_eq!(ChannelMode::parse("stereo"), ChannelMode::Stereo);
        assert_eq!(ChannelMode::parse("whatever"), ChannelMode::Stereo);
    }

    #[test]
    fn test_find_ffmpeg_locates_bundled_binary() {
        // 工程内置 ffmpeg（src-tauri/binaries/）应能被找到
        match find_ffmpeg() {
            Ok(info) => {
                println!("ffmpeg: {:?} ({})", info.path, info.source);
                assert!(info.path.exists() || info.source.contains("PATH"));
            }
            Err(e) => panic!("未找到 ffmpeg: {}", e),
        }
    }

    /// 通过 stdin->HTTP 拉取流式响应的前 N 字节
    fn http_get_prefix(port: u16, path: &str, max_bytes: usize) -> Vec<u8> {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("连接媒体服务");
        stream
            .write_all(
                format!(
                    "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                    path
                )
                .as_bytes(),
            )
            .expect("发送请求");
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        while buf.len() < max_bytes {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        buf
    }

    /// 读取完整的非流式响应（Connection: close）
    fn http_get_full(port: u16, path: &str) -> String {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("连接媒体服务");
        stream
            .write_all(
                format!(
                    "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                    path
                )
                .as_bytes(),
            )
            .expect("发送请求");
        let mut buf = String::new();
        stream.read_to_string(&mut buf).expect("读取响应");
        buf
    }

    /// 端到端冒烟测试：生成 AVI/MKV 测试文件 → 探测 → 流式转码输出 fMP4
    #[test]
    fn test_stream_pipeline_end_to_end() {
        let ff = find_ffmpeg().expect("需要 ffmpeg");
        let dir = std::env::temp_dir().join("aplayer_test_media");
        std::fs::create_dir_all(&dir).expect("创建测试目录");

        // 1. 生成 3 秒 AVI 测试文件（mpeg4 + mp3 —— WebView2 无法解封装的典型组合）
        let avi = dir.join("test.avi");
        let status = Command::new(&ff.path)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=3:size=320x240:rate=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:v",
                "mpeg4",
                "-c:a",
                "mp3",
                avi.to_str().unwrap(),
            ])
            .status()
            .expect("生成 AVI 测试文件");
        assert!(status.success(), "生成 AVI 测试文件失败");

        // 2. 生成 3 秒 MKV 测试文件（mpeg2video + mp3）
        let mkv = dir.join("test.mkv");
        let status = Command::new(&ff.path)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=3:size=320x240:rate=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:v",
                "mpeg2video",
                "-c:a",
                "mp3",
                mkv.to_str().unwrap(),
            ])
            .status()
            .expect("生成 MKV 测试文件");
        assert!(status.success(), "生成 MKV 测试文件失败");

        // 3. 探测 AVI（应识别 mpeg4/mp3 与时长）
        let probe = probe_media(&ff.path, avi.to_str().unwrap()).expect("探测 AVI");
        println!("AVI probe: {:?}", probe);
        assert!(probe.has_video);
        assert!(probe.has_audio);
        assert_eq!(probe.video_codec.as_deref(), Some("mpeg4"));
        assert_eq!(probe.audio_codec.as_deref(), Some("mp3"));
        assert!(
            (probe.duration - 3.0).abs() < 0.5,
            "时长偏差过大: {}",
            probe.duration
        );

        // 4. 探测 MKV（应识别 mpeg2video 与容器）
        let probe = probe_media(&ff.path, mkv.to_str().unwrap()).expect("探测 MKV");
        println!("MKV probe: {:?}", probe);
        assert!(probe.has_video);
        assert!(probe.has_audio);
        assert_eq!(probe.video_codec.as_deref(), Some("mpeg2video"));
        assert!((probe.duration - 3.0).abs() < 0.5);

        // 5. 启动媒体服务并验证 /probe 端点
        let port = start_server(ff.path.clone()).expect("启动媒体服务");
        let resp = http_get_full(
            port,
            &format!("/probe?path={}", urlencoding_lite(avi.to_str().unwrap())),
        );
        assert!(resp.contains("\"duration\""), "/probe 响应异常: {}", resp);
        assert!(resp.contains("mpeg4"), "/probe 应包含编码信息: {}", resp);

        // 6. 验证 /stream 输出分片 fMP4（ftyp + moov + moof）
        let resp = http_get_prefix(
            port,
            &format!(
                "/stream?path={}&start=0",
                urlencoding_lite(mkv.to_str().unwrap())
            ),
            256 * 1024,
        );
        let resp_str = String::from_utf8_lossy(&resp);
        assert!(resp_str.contains("ftyp"), "流输出缺少 ftyp box");
        assert!(resp_str.contains("moov"), "流输出缺少 moov box");
        assert!(resp_str.contains("moof"), "流输出缺少 moof 分片");
        assert!(resp_str.contains("mdat"), "流输出缺少 mdat 数据");

        // 7. 验证带 -ss 的流（seek 路径）同样输出 fMP4
        let resp = http_get_prefix(
            port,
            &format!(
                "/stream?path={}&start=1.5",
                urlencoding_lite(avi.to_str().unwrap())
            ),
            128 * 1024,
        );
        let resp_str = String::from_utf8_lossy(&resp);
        assert!(resp_str.contains("ftyp"), "seek 流输出缺少 ftyp box");
        assert!(resp_str.contains("moov"), "seek 流输出缺少 moov box");

        // 8. /health 端点
        let resp = http_get_full(port, "/health");
        assert!(resp.contains("\"ok\":true"));
    }

    /// 读取完整响应并分离 HTTP 头，返回响应体字节
    fn http_get_body(port: u16, path: &str) -> Vec<u8> {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("连接媒体服务");
        stream
            .write_all(
                format!(
                    "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                    path
                )
                .as_bytes(),
            )
            .expect("发送请求");
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).expect("读取响应");
        let pos = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|p| p + 4)
            .unwrap_or(0);
        buf[pos..].to_vec()
    }

    /// 端到端：缩略图 / 字幕（外挂 + 内嵌）/ 扩展探测端点
    #[test]
    fn test_thumbnail_and_subtitle_endpoints() {
        let ff = find_ffmpeg().expect("需要 ffmpeg");
        let dir = std::env::temp_dir().join("aplayer_test_media");
        std::fs::create_dir_all(&dir).expect("创建测试目录");

        // 生成 3 秒 h264+aac 测试视频
        let mkv = dir.join("thumb_src.mkv");
        let status = Command::new(&ff.path)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=3:size=320x240:rate=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                mkv.to_str().unwrap(),
            ])
            .status()
            .expect("生成视频");
        assert!(status.success(), "生成测试视频失败");

        // 生成外挂 SRT
        let srt = dir.join("test_subs.srt");
        std::fs::write(
            &srt,
            "1\n00:00:00,500 --> 00:00:02,000\nHello APlayer\n\n2\n00:00:02,000 --> 00:00:03,000\n第二行字幕\n",
        )
        .expect("写入 SRT");

        let port = start_server(ff.path.clone()).expect("启动媒体服务");

        // 1) /thumbnail → JPEG (FF D8 开头)
        let thumb = http_get_body(
            port,
            &format!(
                "/thumbnail?path={}&t=1.0&w=160",
                urlencoding_lite(mkv.to_str().unwrap())
            ),
        );
        assert!(thumb.len() > 100, "缩略图过小: {} 字节", thumb.len());
        assert_eq!(&thumb[..2], &[0xFF, 0xD8], "应为 JPEG 数据");

        // 2) 外挂字幕 → WebVTT
        let vtt = http_get_body(
            port,
            &format!("/subtitle?path={}", urlencoding_lite(srt.to_str().unwrap())),
        );
        let vtt_text = String::from_utf8_lossy(&vtt);
        assert!(
            vtt_text.starts_with("WEBVTT"),
            "应为 WebVTT: {:?}",
            &vtt_text[..vtt_text.len().min(80)]
        );
        assert!(vtt_text.contains("Hello APlayer"));
        // ffmpeg 的 WebVTT 编码器使用 MM:SS.mmm 时间码
        assert!(vtt_text.contains("00:00.500"), "时间码应为 VTT 格式");

        // 3) 内嵌字幕：把 SRT 封装进 MKV 后按轨提取
        let mkv_sub = dir.join("with_subs.mkv");
        let status = Command::new(&ff.path)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                mkv.to_str().unwrap(),
                "-i",
                srt.to_str().unwrap(),
                "-map",
                "0:v",
                "-map",
                "0:a",
                "-map",
                "1:0",
                "-c:v",
                "copy",
                "-c:a",
                "copy",
                "-c:s",
                "srt",
                mkv_sub.to_str().unwrap(),
            ])
            .status()
            .expect("封装字幕");
        assert!(status.success(), "封装内嵌字幕失败");

        let probe = probe_cached(&ff.path, mkv_sub.to_str().unwrap()).expect("探测");
        let sub = probe.subtitle_streams.first().expect("应有内嵌字幕轨");
        assert!(sub.text);
        let vtt2 = http_get_body(
            port,
            &format!(
                "/subtitle?path={}&stream={}",
                urlencoding_lite(mkv_sub.to_str().unwrap()),
                sub.index
            ),
        );
        let vtt2_text = String::from_utf8_lossy(&vtt2);
        assert!(
            vtt2_text.contains("Hello APlayer"),
            "内嵌字幕提取失败: {:?}",
            &vtt2_text[..vtt2_text.len().min(200)]
        );

        // 4) /probe 返回音轨/字幕轨/帧率（扩展字段）
        let resp = http_get_full(
            port,
            &format!(
                "/probe?path={}",
                urlencoding_lite(mkv_sub.to_str().unwrap())
            ),
        );
        assert!(resp.contains("\"fps\""), "/probe 应含 fps: {}", resp);
        assert!(resp.contains("\"audio_streams\""), "/probe 应含音轨列表");
        assert!(
            resp.contains("\"subtitle_streams\""),
            "/probe 应含字幕轨列表"
        );
        assert!(resp.contains("\"channels\""), "/probe 应含声道数");
    }

    /// 测试用极简 URL 编码（路径含空格/非 ASCII 时使用）
    fn urlencoding_lite(s: &str) -> String {
        let mut out = String::new();
        for b in s.bytes() {
            match b {
                b'A'..=b'Z'
                | b'a'..=b'z'
                | b'0'..=b'9'
                | b'-'
                | b'_'
                | b'.'
                | b'~'
                | b'/'
                | b':'
                | b'\\' => out.push(b as char),
                _ => out.push_str(&format!("%{:02X}", b)),
            }
        }
        out
    }
}
