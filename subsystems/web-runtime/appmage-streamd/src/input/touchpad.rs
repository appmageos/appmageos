//! A phone used as a touchpad. The numbers come from a remote peer: every one is checked here
//! before it goes to appmage-remote-inputd, and what is sent on is built anew, never the
//! peer's own text.
use serde_json::{json, Value};
use std::time::Instant;

/// wl_fixed has 1/256 pixel steps. Counting in them keeps the fractions of a slow finger.
const STEPS: f64 = 256.0;
/// Totals beyond this are nonsense (a million screens) and would lose their fractions.
const MAX_TOTAL: f64 = 1e9;
/// The most one message moves the pointer, as for the older dx/dy message.
const MAX_MOVE: i64 = 4096 * STEPS as i64;

fn finite(value: &Value, name: &str) -> Option<f64> {
    value.get(name)?.as_f64().filter(|n| n.is_finite())
}

/// `pointer-motion-relative` with totals, on the unordered `appmage-pointer` channel. A lost or
/// late message costs nothing: the next one carries the whole way since the channel opened.
#[derive(Debug, Default)]
pub struct RelativeTotals {
    sequence: Option<u64>,
    x: i64,
    y: i64,
}

impl RelativeTotals {
    /// The motion to apply, or None when there is nothing to move (old, invalid or no change).
    pub fn apply(&mut self, message: &Value) -> Option<Value> {
        let sequence = message.get("inputSequence")?.as_u64()?;
        let (x, y) = (finite(message, "totalX")?, finite(message, "totalY")?);
        if x.abs() > MAX_TOTAL || y.abs() > MAX_TOTAL { return None; }
        if self.sequence.is_some_and(|last| sequence <= last) { return None; }
        self.sequence = Some(sequence);
        let (x, y) = ((x * STEPS).round() as i64, (y * STEPS).round() as i64);
        let (dx, dy) = ((x - self.x).clamp(-MAX_MOVE, MAX_MOVE), (y - self.y).clamp(-MAX_MOVE, MAX_MOVE));
        (self.x, self.y) = (x, y);
        if dx == 0 && dy == 0 { return None; }
        Some(json!({ "type": "pointer-motion-relative", "dx": dx as f64 / STEPS, "dy": dy as f64 / STEPS }))
    }
}

/// The most one scroll or gesture message moves, in pixels.
const MAX_STEP: f64 = 1000.0;
/// Updates a second that are passed on; a phone screen reports at most 240. As many may come at
/// once, which is what a network pause of a second lets through.
const UPDATES_PER_SECOND: f64 = 500.0;

struct Budget { left: f64, at: Instant }

impl Budget {
    fn new() -> Self { Self { left: UPDATES_PER_SECOND, at: Instant::now() } }
    fn take(&mut self, now: Instant) -> bool {
        self.left = (self.left + now.duration_since(self.at).as_secs_f64() * UPDATES_PER_SECOND).min(UPDATES_PER_SECOND);
        self.at = now;
        if self.left < 1.0 { return false; }
        self.left -= 1.0;
        true
    }
}

/// Finger input on the reliable `appmage-input` channel that begins, goes on and ends. What has
/// begun always ends, also when the viewer is lost (`release`).
pub struct FingerInput {
    budget: Budget,
    scrolling: bool,
    gesture: Option<&'static str>,
}

impl Default for FingerInput {
    fn default() -> Self { Self { budget: Budget::new(), scrolling: false, gesture: None } }
}

impl FingerInput {
    /// Whether a message is for `accept`, and never for the source as it is.
    pub fn owns(message: &Value) -> bool {
        matches!(message.get("type").and_then(|v| v.as_str()), Some("scroll" | "gesture"))
    }

    /// What to pass on: nothing when the message is invalid, out of place or over the rate.
    pub fn accept(&mut self, message: &Value) -> Vec<Value> { self.accept_at(message, Instant::now()) }

    fn accept_at(&mut self, message: &Value, now: Instant) -> Vec<Value> {
        if message["type"] == "gesture" { return self.gesture(message, now).unwrap_or_default(); }
        self.scroll(message, now).into_iter().collect()
    }

    /// Swipes and pinches, one at a time: `begin`, any number of `update`, then `end` or `cancel`.
    fn gesture(&mut self, message: &Value, now: Instant) -> Option<Vec<Value>> {
        let (kind, fewest) = match message.get("gesture")?.as_str()? {
            "swipe" => ("swipe", 3),
            "pinch" => ("pinch", 2),
            _ => return None,
        };
        let phase = message.get("phase")?.as_str()?;
        if phase == "begin" {
            let fingers = message.get("fingers")?.as_u64().filter(|n| (fewest..=5).contains(n))?;
            if !self.budget.take(now) { return None; }
            let mut out: Vec<Value> = self.gesture.replace(kind).map(gesture_cancel).into_iter().collect();
            out.push(json!({ "type": "gesture", "gesture": kind, "phase": "begin", "fingers": fingers }));
            return Some(out);
        }
        if self.gesture != Some(kind) { return None; }
        match phase {
            "update" => {
                let (dx, dy) = step(message)?;
                let scale = match message.get("scale") {
                    None | Some(Value::Null) if kind == "swipe" => 1.0,
                    _ => finite(message, "scale")?.clamp(0.05, 20.0),
                };
                if !self.budget.take(now) { return None; }
                Some(vec![json!({ "type": "gesture", "gesture": kind, "phase": "update", "dx": dx, "dy": dy, "scale": scale })])
            }
            "end" => { self.gesture = None; Some(vec![json!({ "type": "gesture", "gesture": kind, "phase": "end" })]) }
            "cancel" => { self.gesture = None; Some(vec![gesture_cancel(kind)]) }
            _ => None,
        }
    }

    fn scroll(&mut self, message: &Value, now: Instant) -> Option<Value> {
        if message.get("source")?.as_str()? != "finger" { return None; }
        match message.get("phase")?.as_str()? {
            "update" => {
                let (dx, dy) = step(message)?;
                if !self.budget.take(now) { return None; }
                self.scrolling = true;
                Some(json!({ "type": "scroll", "source": "finger", "phase": "update", "dx": dx, "dy": dy }))
            }
            "end" if std::mem::take(&mut self.scrolling) => Some(scroll_end()),
            _ => None,
        }
    }

    /// Ends what this viewer had begun.
    pub fn release(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        if std::mem::take(&mut self.scrolling) { out.push(scroll_end()); }
        out.extend(self.gesture.take().map(gesture_cancel));
        out
    }
}

fn scroll_end() -> Value { json!({ "type": "scroll", "source": "finger", "phase": "end" }) }

fn gesture_cancel(kind: &str) -> Value { json!({ "type": "gesture", "gesture": kind, "phase": "cancel" }) }

fn step(message: &Value) -> Option<(f64, f64)> {
    Some((finite(message, "dx")?.clamp(-MAX_STEP, MAX_STEP), finite(message, "dy")?.clamp(-MAX_STEP, MAX_STEP)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scroll(phase: &str, dx: f64, dy: f64) -> Value {
        json!({ "type": "scroll", "source": "finger", "phase": phase, "dx": dx, "dy": dy })
    }

    #[test]
    fn finger_scroll_keeps_its_values_and_always_ends() {
        let mut input = FingerInput::default();
        assert!(input.accept(&scroll("end", 0.0, 0.0)).is_empty(), "nothing has begun");
        assert_eq!(input.accept(&scroll("update", 1.5, -12.25)), vec![scroll("update", 1.5, -12.25)]);
        assert_eq!(input.accept(&scroll("end", 0.0, 0.0)), vec![scroll_end()]);
        assert!(input.release().is_empty());
        input.accept(&scroll("update", 0.0, 3.0));
        assert_eq!(input.release(), vec![scroll_end()], "a lost viewer ends its scroll");
        assert!(input.release().is_empty());
    }

    #[test]
    fn a_gesture_begins_goes_on_and_ends_once() {
        let mut input = FingerInput::default();
        let g = |kind: &str, phase: &str, more: Value| {
            let mut m = json!({ "type": "gesture", "gesture": kind, "phase": phase });
            for (k, v) in more.as_object().unwrap() { m[k] = v.clone(); }
            m
        };
        assert!(input.accept(&g("swipe", "update", json!({"dx": 1, "dy": 1}))).is_empty(), "nothing has begun");
        assert_eq!(input.accept(&g("swipe", "begin", json!({"fingers": 3}))), vec![g("swipe", "begin", json!({"fingers": 3}))]);
        assert_eq!(input.accept(&g("swipe", "update", json!({"dx": -9e9, "dy": 2.5, "fingers": 3}))), vec![g("swipe", "update", json!({"dx": -1000.0, "dy": 2.5, "scale": 1.0}))]);
        assert!(input.accept(&g("pinch", "end", json!({}))).is_empty(), "another gesture's end");
        assert_eq!(input.accept(&g("pinch", "begin", json!({"fingers": 2}))),
            vec![g("swipe", "cancel", json!({})), g("pinch", "begin", json!({"fingers": 2}))], "a new gesture cancels the one it replaces");
        assert_eq!(input.accept(&g("pinch", "update", json!({"dx": 0, "dy": 0, "scale": 1e9})))[0]["scale"], 20.0);
        assert!(input.accept(&g("pinch", "update", json!({"dx": 0, "dy": 0}))).is_empty(), "a pinch needs its scale");
        assert_eq!(input.release(), vec![g("pinch", "cancel", json!({}))], "a lost viewer cancels");
        assert!(input.accept(&g("pinch", "end", json!({}))).is_empty());
        for bad in [g("swipe", "begin", json!({"fingers": 2})), g("swipe", "begin", json!({"fingers": 3.5})), g("pinch", "begin", json!({"fingers": 6})),
            g("swipe", "begin", json!({})), g("hold", "begin", json!({"fingers": 3}))] { assert!(input.accept(&bad).is_empty(), "{bad}"); }
    }

    #[test]
    fn scroll_numbers_and_rate_are_bounded() {
        let mut input = FingerInput::default();
        assert_eq!(input.accept(&scroll("update", 1e300, -5000.0)), vec![scroll("update", 1000.0, -1000.0)]);
        for bad in [
            json!({"type":"scroll","source":"finger","phase":"update","dx":1}), json!({"type":"scroll","source":"finger","phase":"update","dx":"1","dy":1}),
            json!({"type":"scroll","source":"finger","phase":"begin","dx":1,"dy":1}), json!({"type":"scroll","source":"wheel","phase":"update","dx":1,"dy":1}),
            json!({"type":"scroll","phase":"update","dx":1,"dy":1}),
        ] { assert!(input.accept(&bad).is_empty(), "{bad}"); }
        let now = Instant::now();
        let passed: usize = (0..5000).map(|_| input.accept_at(&scroll("update", 0.0, 1.0), now).len()).sum();
        assert!(passed <= UPDATES_PER_SECOND as usize, "{passed}");
        assert_eq!(input.accept_at(&scroll("end", 0.0, 0.0), now), vec![scroll_end()], "the end is never held back");
        assert_eq!(input.accept_at(&scroll("update", 0.0, 1.0), now + std::time::Duration::from_millis(100)).len(), 1);
    }

    fn total(sequence: u64, x: f64, y: f64) -> Value {
        json!({ "type": "pointer-motion-relative", "totalX": x, "totalY": y, "inputSequence": sequence })
    }
    fn moved(message: Option<Value>) -> Option<(f64, f64)> {
        message.map(|m| (m["dx"].as_f64().unwrap(), m["dy"].as_f64().unwrap()))
    }

    #[test]
    fn a_lost_or_late_total_leaves_the_pointer_where_the_finger_is() {
        let mut totals = RelativeTotals::default();
        assert_eq!(moved(totals.apply(&total(1, 10.0, -4.0))), Some((10.0, -4.0)));
        // 2 and 3 are lost; 4 carries their motion.
        assert_eq!(moved(totals.apply(&total(4, 25.5, 6.0))), Some((15.5, 10.0)));
        assert_eq!(totals.apply(&total(3, 20.0, 2.0)), None, "late");
        assert_eq!(totals.apply(&total(4, 99.0, 99.0)), None, "repeated");
        assert_eq!(moved(totals.apply(&total(5, 24.5, 6.0))), Some((-1.0, 0.0)));
    }

    #[test]
    fn a_slow_finger_loses_no_fractions() {
        let mut totals = RelativeTotals::default();
        let mut x = 0.0;
        for step in 1..=10_000u64 {
            if let Some((dx, _)) = moved(totals.apply(&total(step, step as f64 * 0.013, 0.0))) {
                assert_eq!(dx * 256.0, (dx * 256.0).round(), "exact in wl_fixed");
                x += dx;
            }
        }
        assert!((x - 130.0).abs() <= 1.0 / 256.0, "{x}");
    }

    #[test]
    fn numbers_from_the_peer_are_checked() {
        let mut totals = RelativeTotals::default();
        for bad in [
            json!({ "totalX": 1, "totalY": 1 }), json!({ "totalX": 1, "inputSequence": 1 }),
            json!({ "totalX": "1", "totalY": 1, "inputSequence": 1 }), json!({ "totalX": null, "totalY": 1, "inputSequence": 1 }),
            json!({ "totalX": 1, "totalY": 1, "inputSequence": -1 }), json!({ "totalX": 1e300, "totalY": 1, "inputSequence": 1 }),
        ] { assert_eq!(totals.apply(&bad), None, "{bad}"); }
        assert_eq!(moved(totals.apply(&total(1, 1e8, 1.0))), Some((4096.0, 1.0)), "one message moves a bounded distance");
        assert_eq!(moved(totals.apply(&total(2, 1e8 + 2.0, 1.0))), Some((2.0, 0.0)), "and the rest is not caught up");
    }
}
