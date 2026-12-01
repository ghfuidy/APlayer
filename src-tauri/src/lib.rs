mod media;

use log::{error, info, warn};
use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Clone, Serialize, Deserialize)]
pub struct VideoInfo {
    pub path: String,
    pub name: String,
}

/// 媒体服务状态（前端据此构造转码流 URL）
#[derive(Clone, Serialize, Deserialize)]
pub struct MediaServerStatus {
    /// 转码服务是否可用
    pub available: bool,
    /// 服务基地址，如 http://127.0.0.1:12345
    pub base_url: String,
    /// ffmpeg 路径（未找到时为空）
    pub ffmpeg_path: String,
    /// 错误信息（可用时为空）
    pub error: String,
}

#[tauri::command]
fn log_message(level: &str, message: &str) {
    match level {
        "info" => info!("{}", message),
        "error" => error!("{}", message),
        _ => info!("{}", message),
    }
}

#[tauri::command]
fn get_video_path(path: String) -> Result<VideoInfo, String> {
    // URL 时取最后一个路径段（去掉查询串/片段）作为显示名
    let name = if path.starts_with("http://") || path.starts_with("https://") {
        path.split(['?', '#'])
            .next()
            .unwrap_or(&path)
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "网络视频".to_string())
    } else {
        std::path::Path::new(&path)
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "Unknown".to_string())
    };

    info!("获取视频路径: {} -> {}", path, name);
    Ok(VideoInfo { path, name })
}

/// 启动时通过命令行参数传入、等待前端取走的待打开媒体路径
static PENDING_OPEN: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// 取走并清空命令行待打开路径（前端启动时调用一次，避免事件竞态）
#[tauri::command]
fn pending_open_files() -> Vec<String> {
    PENDING_OPEN
        .lock()
        .map(|mut p| std::mem::take(&mut *p))
        .unwrap_or_default()
}

/// 保存截图字节到磁盘，返回写入的完整路径
///
/// 目录选择：优先 `context_path`（当前视频）所在目录；
/// 否则回退到 `图片/APlayer`（不存在则创建）。
/// 文件名已存在时追加时间戳避免覆盖。
#[tauri::command]
fn save_screenshot(
    data: Vec<u8>,
    context_path: String,
    file_name: String,
) -> Result<String, String> {
    use std::io::Write;

    if data.is_empty() {
        return Err("截图数据为空".to_string());
    }
    if file_name.is_empty() || file_name.contains(['/', '\\']) {
        return Err(format!("非法文件名: {}", file_name));
    }

    let dir = std::path::Path::new(&context_path)
        .parent()
        .filter(|p| p.exists())
        .map(|p| p.to_path_buf())
        .or_else(|| {
            std::env::var("USERPROFILE").ok().map(|home| {
                std::path::PathBuf::from(home)
                    .join("Pictures")
                    .join("APlayer")
            })
        })
        .ok_or_else(|| "无法确定截图保存目录".to_string())?;

    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败: {}", e))?;

    let mut path = dir.join(&file_name);
    if path.exists() {
        let stem = std::path::Path::new(&file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("screenshot");
        let ext = std::path::Path::new(&file_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("png");
        let stamp = chrono_lite_stamp();
        path = dir.join(format!("{}_{}.{}", stem, stamp, ext));
    }

    let mut file = std::fs::File::create(&path).map_err(|e| format!("创建截图文件失败: {}", e))?;
    file.write_all(&data)
        .map_err(|e| format!("写入截图失败: {}", e))?;
    info!("截图已保存: {:?}", path);
    Ok(path.to_string_lossy().into_owned())
}

/// 简易时间戳（yyyyMMdd_HHmmss，无额外依赖）
fn chrono_lite_stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 转本地时间近似：直接用 UTC+8 简化（仅用于防重名后缀）
    let secs = now + 8 * 3600;
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // 日期换算（Howard Hinnant civil_from_days 算法）
    let z = days + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!("{:04}{:02}{:02}_{:02}{:02}{:02}", y, mo, d, h, m, s)
}

/// 返回转码媒体服务状态（启动后端口固定）
#[tauri::command]
fn media_server_status() -> MediaServerStatus {
    let port = media::server_port();
    if port == 0 {
        return MediaServerStatus {
            available: false,
            base_url: String::new(),
            ffmpeg_path: String::new(),
            error: "媒体转码服务未启动".to_string(),
        };
    }
    let ffmpeg_path = media::find_ffmpeg()
        .map(|i| i.path.to_string_lossy().into_owned())
        .unwrap_or_default();
    MediaServerStatus {
        available: true,
        base_url: format!("http://127.0.0.1:{}", port),
        ffmpeg_path,
        error: String::new(),
    }
}

/// 探测媒体文件信息（时长、编码、音轨/字幕轨、帧率；带缓存）
#[tauri::command]
fn probe_media(path: String) -> Result<media::ProbeResult, String> {
    let ffmpeg = media::find_ffmpeg()?;
    media::probe_cached(&ffmpeg.path, &path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    info!("APlayer starting...");

    // 命令行传入的媒体路径（文件关联 / `aplayer <path>` 启动）：
    // 先存入 PENDING_OPEN，前端启动后通过 pending_open_files 取走，
    // 避免事件在监听器注册前发出而丢失。
    let open_args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .collect();
    if !open_args.is_empty() {
        if let Ok(mut pending) = PENDING_OPEN.lock() {
            pending.extend(open_args);
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            info!("Application setup complete");
            // 启动媒体转码服务（ffmpeg → fMP4 流，供 MSE 播放任意格式）
            match media::find_ffmpeg() {
                Ok(ff) => {
                    info!("使用 ffmpeg: {:?} ({})", ff.path, ff.source);
                    match media::start_server(ff.path.clone()) {
                        Ok(port) => info!("媒体转码服务就绪，端口: {}", port),
                        Err(e) => error!("媒体转码服务启动失败: {}", e),
                    }
                }
                Err(e) => {
                    warn!(
                        "未找到 ffmpeg，非 Web 格式（avi/mkv/wmv/flv 等）将无法播放: {}",
                        e
                    );
                }
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("APlayer - 视频播放器");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            log_message,
            get_video_path,
            media_server_status,
            probe_media,
            save_screenshot,
            pending_open_files
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
