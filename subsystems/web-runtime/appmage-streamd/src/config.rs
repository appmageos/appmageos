use std::path::{Path, PathBuf};
use tracing::info;

#[derive(Debug, Clone)]
pub struct StreamdConfig {
    pub video_codec: String,
    pub video_bitrate: u32,
    pub video_fps: u32,
    pub audio_bitrate: u32,
    pub audio_sink: String,
    pub audio_source: Option<String>,
    pub hw_acceleration: bool,
    pub system_socket_path: PathBuf,
    pub user_socket_path: PathBuf,
}

impl Default for StreamdConfig {
    fn default() -> Self {
        let user_sock = std::env::var("XDG_RUNTIME_DIR")
            .map(|r| PathBuf::from(r).join("appmage").join("streamd.sock"))
            .unwrap_or_else(|_| PathBuf::from("/run/user/1000/appmage/streamd.sock"));

        Self {
            video_codec: "auto".to_string(),
            video_bitrate: 4_500_000,
            video_fps: 60,
            audio_bitrate: 64_000,
            audio_sink: "pulsesink client-name=appmage-remote-mic".to_string(),
            audio_source: None,
            hw_acceleration: true,
            system_socket_path: PathBuf::from("/run/appmage/streamd/streamd.sock"),
            user_socket_path: user_sock,
        }
    }
}

impl StreamdConfig {
    pub fn load() -> Self {
        let mut config = Self::default();

        // 1. Attempt to load from /etc/default/appmage-streamd or /etc/appmage/streamd.conf
        let config_files = [
            "/etc/default/appmage-streamd",
            "/etc/appmage/streamd.conf",
        ];

        for path_str in &config_files {
            let path = Path::new(path_str);
            if path.exists() {
                if let Ok(content) = std::fs::read_to_string(path) {
                    config.parse_key_values(&content);
                    info!(file = path_str, "Loaded configuration from file");
                }
            }
        }

        // 2. Override with explicit environment variables
        if let Ok(v) = std::env::var("STREAMD_VIDEO_CODEC") {
            config.video_codec = v.to_lowercase();
        }
        if let Ok(v) = std::env::var("STREAMD_VIDEO_BITRATE") {
            if let Ok(num) = v.parse::<u32>() {
                config.video_bitrate = num;
            }
        }
        if let Ok(v) = std::env::var("STREAMD_VIDEO_FPS") {
            if let Ok(num) = v.parse::<u32>() {
                config.video_fps = num;
            }
        }
        if let Ok(v) = std::env::var("STREAMD_AUDIO_BITRATE") {
            if let Ok(num) = v.parse::<u32>() {
                config.audio_bitrate = num;
            }
        }
        if let Ok(v) = std::env::var("STREAMD_AUDIO_SINK") {
            config.audio_sink = v;
        }
        if let Ok(v) = std::env::var("STREAMD_AUDIO_SOURCE") {
            config.audio_source = Some(v);
        }
        if let Ok(v) = std::env::var("STREAMD_SYSTEM_SOCKET") {
            config.system_socket_path = PathBuf::from(v);
        }
        if let Ok(v) = std::env::var("STREAMD_USER_SOCKET") {
            config.user_socket_path = PathBuf::from(v);
        }
        if let Ok(v) = std::env::var("STREAMD_HARDWARE_ACCELERATION").or_else(|_| std::env::var("STREAMD_HW_ACCEL")) {
            config.hw_acceleration = v != "0" && v.to_lowercase() != "false" && v.to_lowercase() != "no";
        }

        config
    }

    fn parse_key_values(&mut self, content: &str) {
        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim();
                let val = v.trim().trim_matches('"').trim_matches('\'');
                match key {
                    "STREAMD_VIDEO_CODEC" | "VIDEO_CODEC" => self.video_codec = val.to_lowercase(),
                    "STREAMD_VIDEO_BITRATE" | "VIDEO_BITRATE" => {
                        if let Ok(num) = val.parse::<u32>() {
                            self.video_bitrate = num;
                        }
                    }
                    "STREAMD_VIDEO_FPS" | "VIDEO_FPS" => {
                        if let Ok(num) = val.parse::<u32>() {
                            self.video_fps = num;
                        }
                    }
                    "STREAMD_AUDIO_BITRATE" | "AUDIO_BITRATE" => {
                        if let Ok(num) = val.parse::<u32>() {
                            self.audio_bitrate = num;
                        }
                    }
                    "STREAMD_HARDWARE_ACCELERATION" | "HARDWARE_ACCELERATION" | "STREAMD_HW_ACCEL" => {
                        self.hw_acceleration = val != "0" && val.to_lowercase() != "false" && val.to_lowercase() != "no";
                    }
                    "STREAMD_AUDIO_SINK" => self.audio_sink = val.to_string(),
                    "STREAMD_AUDIO_SOURCE" => self.audio_source = Some(val.to_string()),
                    _ => {}
                }
            }
        }
    }
}
