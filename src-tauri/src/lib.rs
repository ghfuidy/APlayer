use log::{error, info};
use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Clone, Serialize, Deserialize)]
pub struct VideoInfo {
    pub path: String,
    pub name: String,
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
    let name = std::path::Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "Unknown".to_string());
    
    info!("获取视频路径: {} -> {}", path, name);
    Ok(VideoInfo { path, name })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"))
        .init();
    
    info!("APlayer starting...");
    
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            info!("Application setup complete");
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("APlayer - 视频播放器");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![log_message, get_video_path])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
