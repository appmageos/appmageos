//! Video off for a while: a phone that is only a touchpad needs no picture.
//!
//! The capture is paused and everything between it and the payloader (scaler, encoder, parser) is
//! stopped, which frees the encoder. The payloader and webrtcbin go on, so the stream keeps its
//! SSRC and numbering, and resuming needs no new offer: the new encoder starts with a keyframe.
use gstreamer::prelude::*;
use gstreamer::{Element, Pipeline, State};
use std::sync::Mutex;

/// Longest wait for a capture that is just starting.
const STARTING: gstreamer::ClockTime = gstreamer::ClockTime::from_seconds(6);

/// The elements that are off: the capture, and what follows it up to the payloader.
struct Off {
    source: Element,
    chain: Vec<Element>,
}

#[derive(Default)]
pub struct VideoPause(Mutex<Option<Off>>);

impl VideoPause {
    pub fn is_paused(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }

    /// Repeating a request changes nothing. Blocks until it is done; don't call it on a streaming thread.
    pub fn set(&self, pipeline: &Pipeline, paused: bool) -> Result<(), String> {
        let mut off = self.0.lock().unwrap();
        match (paused, off.take()) {
            (true, None) => *off = Some(stop(pipeline)?),
            (true, already) => *off = already,
            (false, Some(stopped)) => start(stopped)?,
            (false, None) => {}
        }
        Ok(())
    }

    /// Puts another video source in the place of the one there, while the video is off. The rest of the
    /// stream, its numbering included, goes on.
    pub fn replace_source(&self, pipeline: &Pipeline, next: Element) -> Result<(), String> {
        let mut off = self.0.lock().unwrap();
        let off = off.as_mut().ok_or("the video is on")?;
        off.source.set_state(State::Null).map_err(|_| "the capture did not stop")?;
        pipeline.remove(&off.source).map_err(|e| e.to_string())?;
        next.set_locked_state(true);
        pipeline.add(&next).map_err(|e| e.to_string())?;
        off.source = next;
        Ok(())
    }

    /// Before the whole pipeline stops: it would leave out the elements held here.
    pub fn release(&self) {
        if let Some(off) = self.0.lock().unwrap().take() {
            for element in off.chain.iter().chain([&off.source]) {
                element.set_locked_state(false);
            }
        }
    }
}

fn following(element: &Element) -> Option<Element> {
    element.static_pad("src")?.peer()?.parent_element()
}

fn stop(pipeline: &Pipeline) -> Result<Off, String> {
    let source = pipeline.by_name("videosrc").ok_or("no video source")?;
    let mut chain = Vec::new();
    let mut next = following(&source);
    while let Some(element) = next {
        if element.name() == "videopay" {
            break;
        }
        next = following(&element);
        chain.push(element);
    }
    let first = chain.first().ok_or("the video source is not linked")?.clone();
    for element in chain.iter().chain([&source]) {
        element.set_locked_state(true);
    }
    let (_, now, pending) = source.state(STARTING);
    if now.max(pending) > State::Paused {
        // A picture made of several monitors would catch up on every frame of the pause: it starts anew.
        let rest = if source.is::<gstreamer::Bin>() { State::Null } else { State::Paused };
        source.set_state(rest).map_err(|_| "the capture did not pause")?;
    }
    source.unlink(&first);
    for element in chain.iter().rev() {
        element.set_state(State::Null).map_err(|_| format!("{} did not stop", element.name()))?;
    }
    Ok(Off { source, chain })
}

fn start(off: Off) -> Result<(), String> {
    for element in off.chain.iter().rev() {
        element.set_locked_state(false);
        element.sync_state_with_parent().map_err(|_| format!("{} did not start", element.name()))?;
    }
    // Linking sends the picture's format again, which the stopped elements have forgotten.
    off.source.link(&off.chain[0]).map_err(|e| e.to_string())?;
    off.source.set_locked_state(false);
    off.source.sync_state_with_parent().map_err(|_| "the capture did not start".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn stream() -> (Pipeline, Arc<AtomicUsize>, Arc<Mutex<Vec<u32>>>) {
        gstreamer::init().unwrap();
        let pipeline = gstreamer::parse::launch(
            "videotestsrc name=videosrc is-live=true ! queue ! videoscale ! video/x-raw,width=320,height=240,framerate=30/1 \
             ! vp8enc name=videoenc deadline=1 ! rtpvp8pay name=videopay ! fakesink name=out sync=false async=false",
        ).unwrap().downcast::<Pipeline>().unwrap();
        let (packets, senders) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(Vec::new())));
        let (count, seen) = (packets.clone(), senders.clone());
        pipeline.by_name("out").unwrap().static_pad("sink").unwrap().add_probe(gstreamer::PadProbeType::BUFFER | gstreamer::PadProbeType::BUFFER_LIST, move |_, info| {
            let buffer = info.buffer().map(|buffer| buffer.as_ref()).or_else(|| info.buffer_list()?.get(0)).unwrap();
            let map = buffer.map_readable().unwrap();
            let ssrc = u32::from_be_bytes(map[8..12].try_into().unwrap());
            let mut seen = seen.lock().unwrap();
            if !seen.contains(&ssrc) { seen.push(ssrc); }
            count.fetch_add(1, Ordering::Relaxed);
            gstreamer::PadProbeReturn::Ok
        });
        (pipeline, packets, senders)
    }

    fn during(packets: &AtomicUsize, ms: u64) -> usize {
        let before = packets.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(ms));
        packets.load(Ordering::Relaxed) - before
    }

    /// Whether more packets come, however slow the machine is.
    fn flows(packets: &AtomicUsize) -> bool {
        let before = packets.load(Ordering::Relaxed);
        (0..200).any(|_| { std::thread::sleep(Duration::from_millis(50)); packets.load(Ordering::Relaxed) > before + 5 })
    }

    #[test]
    fn paused_video_frees_the_encoder_and_resumes_as_the_same_stream() {
        let (pipeline, packets, senders) = stream();
        let pause = VideoPause::default();
        pipeline.set_state(State::Playing).unwrap();
        assert!(flows(&packets));
        for _ in 0..3 {
            pause.set(&pipeline, true).unwrap();
            pause.set(&pipeline, true).unwrap();
            assert_eq!(pipeline.by_name("videoenc").unwrap().current_state(), State::Null);
            assert_eq!(during(&packets, 300), 0, "nothing is sent while paused");
            pause.set(&pipeline, false).unwrap();
            assert!(flows(&packets), "video is back");
        }
        assert_eq!(senders.lock().unwrap().len(), 1, "the viewer knows only the first SSRC");
        pipeline.set_state(State::Null).unwrap();
    }

    #[test]
    fn a_pause_before_the_start_keeps_the_encoder_off_until_resumed() {
        let (pipeline, packets, _) = stream();
        let pause = VideoPause::default();
        pipeline.set_state(State::Ready).unwrap();
        pause.set(&pipeline, true).unwrap();
        pipeline.set_state(State::Playing).unwrap();
        assert_eq!(during(&packets, 400), 0);
        assert_eq!(pipeline.by_name("videoenc").unwrap().current_state(), State::Null);
        pause.set(&pipeline, false).unwrap();
        assert!(flows(&packets));
        pipeline.set_state(State::Null).unwrap();
    }

    #[test]
    fn a_paused_session_closes_completely() {
        let (pipeline, _, _) = stream();
        let pause = VideoPause::default();
        pipeline.set_state(State::Playing).unwrap();
        pause.set(&pipeline, true).unwrap();
        pause.release();
        pipeline.set_state(State::Null).unwrap();
        for element in pipeline.iterate_elements().into_iter().flatten() {
            assert_eq!(element.current_state(), State::Null, "{}", element.name());
        }
    }

    #[test]
    fn another_source_takes_over_and_the_stream_goes_on() {
        let (pipeline, packets, senders) = stream();
        let pause = VideoPause::default();
        pipeline.set_state(State::Playing).unwrap();
        assert!(flows(&packets));
        let next = |description: &str| {
            let bin = gstreamer::parse::bin_from_description(description, true).unwrap();
            bin.set_property("name", "videosrc");
            bin.upcast::<Element>()
        };
        assert!(pause.replace_source(&pipeline, next("videotestsrc is-live=true")).is_err(), "only while the video is off");
        for description in ["videotestsrc is-live=true pattern=ball ! capsfilter caps=video/x-raw,width=800,height=200",
                            "compositor name=c start-time-selection=first ! capsfilter caps=video/x-raw,width=640,height=100,framerate=30/1 videotestsrc is-live=true ! c."] {
            pause.set(&pipeline, true).unwrap();
            pause.replace_source(&pipeline, next(description)).unwrap();
            assert_eq!(during(&packets, 200), 0, "still off");
            pause.set(&pipeline, false).unwrap();
            assert!(flows(&packets), "{description}");
        }
        // The composed picture does not catch up on the pause.
        pause.set(&pipeline, true).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        pause.set(&pipeline, false).unwrap();
        assert!(flows(&packets));
        assert!(during(&packets, 500) < 60, "a burst of old pictures");
        assert_eq!(senders.lock().unwrap().len(), 1);
        pipeline.set_state(State::Null).unwrap();
    }
}
