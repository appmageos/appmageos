use crate::control::protocol::DisplayTarget;

/// The size of the picture of the monitor `name`, or of the first one when no name is given.
pub fn picture_size(name: Option<&str>) -> Option<(i32, i32)> {
    let monitors = super::monitors::connected();
    let monitor = match name {
        Some(name) => monitors.iter().find(|monitor| monitor.name == name),
        None => monitors.first(),
    }?;
    Some(monitor.picture_size()).filter(|(width, height)| *width > 0 && *height > 0)
}

/// Encoded output size for a SPICE VM stream: the browser's viewport in device
/// pixels (so text stays crisp at HiDPI), clamped to a sane maximum and rounded
/// to even. Software videoscale keeps the encoder pinned to this size;
/// it does not request a guest monitor resize. This may resample the desktop
/// and is not a guarantee of native-pixel viewing or preserved aspect ratio.
pub fn stream_output_size(target: &DisplayTarget) -> (i32, i32) {
    let dpr = if target.dpr > 0.0 { target.dpr.clamp(1.0, 3.0) } else { 1.0 };
    let w = if target.width > 0 { (target.width as f64 * dpr) as i32 } else { 1280 };
    let h = if target.height > 0 { (target.height as f64 * dpr) as i32 } else { 720 };
    let w = w.clamp(640, 1920) & !1;
    let h = h.clamp(480, 1200) & !1;
    (w, h)
}

/// Computes the exact encoded video frame dimensions that preserve the desktop's native aspect ratio.
/// This prevents `videoscale add-borders=true` from introducing letterbox/pillarbox bars into the stream,
/// which causes pointer offset/drift at non-center cursor positions.
pub fn fit_display_target(target: &DisplayTarget, source_size: Option<(i32, i32)>) -> (i32, i32) {
    let dpr = if target.dpr > 0.0 { target.dpr.clamp(0.5, 4.0) } else { 1.0 };
    let raw_w = if target.width > 0 { target.width as f64 * dpr } else { 1280.0 };
    let raw_h = if target.height > 0 { target.height as f64 * dpr } else { 720.0 };

    // Support display sizes up to 4K (3840x2160)
    let scale = f64::min(1.0, f64::min(3840.0 / raw_w.max(1.0), 2160.0 / raw_h.max(1.0)));
    let mut width = (raw_w * scale).round() as i32 & !1;
    let mut height = (raw_h * scale).round() as i32 & !1;
    width = width.clamp(320, 3840);
    height = height.clamp(240, 2160);

    if let Some((src_w, src_h)) = source_size {
        if src_w > 0 && src_h > 0 {
            // In shadow mode: never upscale smaller desktop resolutions (e.g. 720p or 1366x768) on the server.
            // Server-side upscaling introduces interpolation blur and wastes network bandwidth.
            // When client container is larger than or equal to source, stream at exact native source resolution.
            // When client container is smaller than source, scale down proportionally preserving exact aspect ratio.
            let fit = f64::min(1.0, f64::min(width as f64 / src_w as f64, height as f64 / src_h as f64));
            // A very wide picture keeps its shape: the smallest height counts for both sides.
            let fit = fit.max(f64::min(1.0, f64::max(320.0 / src_w as f64, 240.0 / src_h as f64)));
            width = ((src_w as f64 * fit).round() as i32) & !1;
            height = ((src_h as f64 * fit).round() as i32) & !1;
            width = width.clamp(320, 3840);
            height = height.clamp(240, 2160);
        }
    }

    (width, height)
}
