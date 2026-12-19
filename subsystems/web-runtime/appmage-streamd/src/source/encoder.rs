use gstreamer as gst;
use tracing::info;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    VP8,
}

#[derive(Debug, Clone)]
pub struct SelectedEncoder {
    pub codec: VideoCodec,
    pub encoding_name: &'static str,
    pub rtp_payload_type: u32,
    pub pipeline_str: String,
}

impl SelectedEncoder {
    pub fn uses_va_postprocessing(&self) -> bool {
        self.pipeline_str.contains("! vapostproc")
    }
}

/// Dynamically selects video encoder based on configuration and safely probed
/// hardware capabilities.
///
/// Probing hardware encoders directly in-process via `set_state(Ready)` can be lethal:
/// broken kernel drivers (e.g. AMD Polaris with failed UVD/VCE SMU firmware) cause
/// kernel OOPS (`drm_sched_job_arm`) and kill the calling process with SIGKILL (137).
/// Hardware encoders are therefore probed via an isolated child process with a 1-second timeout.
pub fn select_video_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    let cfg = crate::config::StreamdConfig::load();
    let hw_accel_enabled = cfg.hw_acceleration;
    let codec_pref = cfg.video_codec.to_lowercase();
    info!(codec_pref = %codec_pref, hw_accel = hw_accel_enabled, "Selecting video encoder");

    // 1. VP8 requested or default:
    // VP8 is universally encoded via software vp8enc (libvpx) with low latency, low CPU usage,
    // and complete isolation from broken GPU video engine firmware.
    if codec_pref == "vp8" {
        return build_vp8_encoder(bitrate, fps);
    }

    // 2. Explicit OpenH264 requested
    if codec_pref == "openh264" {
        if is_element_available("openh264enc") {
            return build_openh264_encoder(bitrate, fps);
        }
        return build_vp8_encoder(bitrate, fps);
    }

    // 3. H264 or Auto requested:
    // Only attempt hardware acceleration if explicitly enabled AND safe
    if hw_accel_enabled {
        if is_element_available("vapostproc") && is_hardware_encoder_functional("vah264enc") {
            return build_vah264_encoder(bitrate, fps);
        }
        if is_hardware_encoder_functional("vaapih264enc") {
            return build_vaapih264_encoder(bitrate, fps);
        }
        if is_hardware_encoder_functional("nvh264enc") {
            return build_nvh264_encoder(bitrate, fps);
        }
    }

    // Second, try software OpenH264 (H.264 Constrained Baseline, screen-content tuned)
    if is_element_available("openh264enc") {
        return build_openh264_encoder(bitrate, fps);
    }

    // Third, universal software VP8 fallback
    build_vp8_encoder(bitrate, fps)
}

fn build_vah264_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    info!("Selected hardware-accelerated video encoder: vah264enc (VA-API H.264)");
    let bitrate_kbps = (bitrate / 1000).max(500) as u32;
    let key_int_max = (fps * 2).max(60);
    let pipeline = format!(
        r#"
          ! vapostproc name=videoscale0
          ! capsfilter name=videocaps caps-change-mode=delayed caps=video/x-raw(memory:VAMemory),format=NV12
          ! vah264enc name=videoenc rate-control=cbr bitrate={bitrate_kbps} b-frames=0 key-int-max={key_int_max}
          ! video/x-h264,profile=constrained-baseline
          ! h264parse config-interval=-1
          ! rtph264pay name=videopay pt=102 config-interval=-1 aggregate-mode=zero-latency
        "#,
        bitrate_kbps = bitrate_kbps,
        key_int_max = key_int_max
    );
    SelectedEncoder {
        codec: VideoCodec::H264,
        encoding_name: "H264",
        rtp_payload_type: 102,
        pipeline_str: pipeline,
    }
}

fn build_vaapih264_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    info!("Selected hardware-accelerated video encoder: vaapih264enc (VAAPI H.264)");
    let bitrate_kbps = (bitrate / 1000).max(500) as u32;
    let key_int_max = (fps * 2).max(60);
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! vaapih264enc name=videoenc rate-control=cbr bitrate={bitrate_kbps} tune=low-power keyframe-period={key_int_max}
          ! video/x-h264,profile=constrained-baseline
          ! h264parse config-interval=-1
          ! rtph264pay name=videopay pt=102 config-interval=-1 aggregate-mode=zero-latency
        "#,
        bitrate_kbps = bitrate_kbps,
        key_int_max = key_int_max
    );
    SelectedEncoder {
        codec: VideoCodec::H264,
        encoding_name: "H264",
        rtp_payload_type: 102,
        pipeline_str: pipeline,
    }
}

fn build_nvh264_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    info!("Selected hardware-accelerated video encoder: nvh264enc (NVIDIA NVENC H.264)");
    let bitrate_kbps = (bitrate / 1000).max(500) as u32;
    let gop_size = (fps * 2).max(60) as i32;
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! nvh264enc name=videoenc rc-mode=cbr bitrate={bitrate_kbps} gop-size={gop_size} preset=low-latency-hq
          ! video/x-h264,profile=constrained-baseline
          ! h264parse config-interval=-1
          ! rtph264pay name=videopay pt=102 config-interval=-1 aggregate-mode=zero-latency
        "#,
        bitrate_kbps = bitrate_kbps,
        gop_size = gop_size
    );
    SelectedEncoder {
        codec: VideoCodec::H264,
        encoding_name: "H264",
        rtp_payload_type: 102,
        pipeline_str: pipeline,
    }
}

fn build_openh264_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    info!("Selected software video encoder: openh264enc (OpenH264)");
    let bitrate_bps = bitrate.max(500_000);
    let gop_size = (fps * 2).max(60);
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! openh264enc name=videoenc usage-type=screen complexity=low rate-control=bitrate bitrate={bitrate_bps} gop-size={gop_size}
          ! video/x-h264,profile=constrained-baseline
          ! h264parse config-interval=-1
          ! rtph264pay name=videopay pt=102 config-interval=-1 aggregate-mode=zero-latency
        "#,
        bitrate_bps = bitrate_bps,
        gop_size = gop_size
    );
    SelectedEncoder {
        codec: VideoCodec::H264,
        encoding_name: "H264",
        rtp_payload_type: 102,
        pipeline_str: pipeline,
    }
}

fn build_vavp8_encoder(bitrate: u64) -> SelectedEncoder {
    info!("Selected hardware-accelerated video encoder: vavp8enc (VA-API VP8)");
    let bitrate_kbps = (bitrate / 1000).max(500) as u32;
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! vavp8enc name=videoenc bitrate={bitrate_kbps}
          ! rtpvp8pay name=videopay mtu=1200 picture-id-mode=15-bit
        "#,
        bitrate_kbps = bitrate_kbps
    );
    SelectedEncoder {
        codec: VideoCodec::VP8,
        encoding_name: "VP8",
        rtp_payload_type: 96,
        pipeline_str: pipeline,
    }
}

fn build_vaapivp8_encoder(bitrate: u64) -> SelectedEncoder {
    info!("Selected hardware-accelerated video encoder: vaapivp8enc (VAAPI VP8)");
    let bitrate_kbps = (bitrate / 1000).max(500) as u32;
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! vaapivp8enc name=videoenc bitrate={bitrate_kbps}
          ! rtpvp8pay name=videopay mtu=1200 picture-id-mode=15-bit
        "#,
        bitrate_kbps = bitrate_kbps
    );
    SelectedEncoder {
        codec: VideoCodec::VP8,
        encoding_name: "VP8",
        rtp_payload_type: 96,
        pipeline_str: pipeline,
    }
}

fn build_vp8_encoder(bitrate: u64, fps: u32) -> SelectedEncoder {
    info!("Selected software video encoder: vp8enc (libvpx)");
    let keyframe_dist = (fps * 2).max(60);
    let pipeline = format!(
        r#"
          ! videoconvert name=videoconvert_enc
          ! vp8enc name=videoenc deadline=1 cpu-used=16 threads=4 lag-in-frames=0 keyframe-max-dist={keyframe_dist} target-bitrate={bitrate} static-threshold=100
          ! queue name=encodedqueue max-size-buffers=2 max-size-bytes=0 max-size-time=0
          ! rtpvp8pay name=videopay mtu=1200 picture-id-mode=15-bit
        "#,
        keyframe_dist = keyframe_dist,
        bitrate = bitrate
    );
    SelectedEncoder {
        codec: VideoCodec::VP8,
        encoding_name: "VP8",
        rtp_payload_type: 96,
        pipeline_str: pipeline,
    }
}

pub fn is_element_available(factory_name: &str) -> bool {
    let _ = gst::init();
    gst::ElementFactory::find(factory_name).is_some()
}

pub fn is_hardware_encoder_functional(factory_name: &str) -> bool {
    if !is_element_available(factory_name) {
        return false;
    }

    // Hardware encoder requires either a DRI render node or an NVIDIA device node
    let has_dri = std::path::Path::new("/dev/dri/renderD128").exists();
    let has_nvidia = std::path::Path::new("/dev/nvidia0").exists();
    if !has_dri && !has_nvidia {
        return false;
    }

    // Strictly run probe inside an isolated child process with a bounded timeout.
    // If the probe fails, times out, or crashes, do NOT fall back to an un-timed invocation.
    // 1s was too tight: a cold Mesa/VA shader cache on the first session after boot
    // routinely takes 2-4s, and a spurious failure silently downgrades to software.
    let res = std::process::Command::new("timeout")
        .args(&[
            "6s",
            "gst-launch-1.0",
            "-q",
            "videotestsrc",
            "num-buffers=1",
            "!",
            factory_name,
            "!",
            "fakesink",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();

    res.map(|status| status.success()).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gstreamer::prelude::*;

    #[test]
    fn software_encoder_delivers_all_frames_under_backpressure() {
        gst::init().unwrap();
        let encoder = build_vp8_encoder(1_000_000, 30);
        let pipeline = gst::parse::launch(&format!(
            "videotestsrc num-buffers=12 ! video/x-raw,width=320,height=240,framerate=30/1 {} ! queue max-size-buffers=0 max-size-bytes=0 max-size-time=100000000 ! rtpvp8depay ! vp8dec ! identity sleep-time=50000 ! appsink name=frames sync=false",
            encoder.pipeline_str
        )).unwrap().downcast::<gst::Pipeline>().unwrap();
        let sink = pipeline.by_name("frames").unwrap().downcast::<gstreamer_app::AppSink>().unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        let mut count = 0;
        while sink.try_pull_sample(gst::ClockTime::from_seconds(5)).is_some() { count += 1; }
        pipeline.set_state(gst::State::Null).unwrap();
        assert_eq!(count, 12, "encoded frames must survive a slow downstream consumer");
    }
}
