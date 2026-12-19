use appmage_streamd::input::protocol::{InputAck, InputMessage};
use appmage_streamd::session::capabilities::SourceCapabilities;
use appmage_streamd::webrtc::signaling::SignalingMessage;

#[test]
fn test_capabilities_intersection() {
    let source = SourceCapabilities::shadow_default();
    assert!(source.video);
    assert!(source.audio_out);
    assert!(source.audio_in);
    assert!(source.dynamic_resize); // Encoder scaling; physical output remains unchanged.

    let client = SourceCapabilities {
        video: true,
        audio_out: true,
        audio_in: false, // Client does not want audio in
        keyboard: true,
        pointer: true,
        clipboard: false, // Client does not want clipboard
        cursor: false,
        dynamic_resize: true,
        multi_monitor: false,
        login: false,
    };

    let negotiated = source.intersect(&client);
    assert!(negotiated.video);
    assert!(negotiated.audio_out);
    assert!(!negotiated.audio_in); // Disabled by client
    assert!(!negotiated.clipboard); // Disabled by client
    assert!(negotiated.dynamic_resize);
    assert!(!SourceCapabilities::spice_default().intersect(&client).dynamic_resize);
}

#[test]
fn test_input_messages_json_roundtrip() {
    // Pointer
    let pointer_json = r#"{"type":"pointer","x":0.55,"y":0.42,"seq":10,"sentAt":1725450000000.0}"#;
    let msg: InputMessage = serde_json::from_str(pointer_json).unwrap();
    match msg {
        InputMessage::Pointer { x, y, seq, sent_at } => {
            assert_eq!(x, 0.55);
            assert_eq!(y, 0.42);
            assert_eq!(seq, Some(10));
            assert_eq!(sent_at, Some(1725450000000.0));
        }
        _ => panic!("Expected Pointer message"),
    }

    // Keydown
    let key_json = r#"{"type":"keydown","key":"Enter","code":"Enter","keyCode":13,"modifiers":{"shift":true,"ctrl":false,"alt":false,"meta":false},"seq":11,"sentAt":1725450000001.0}"#;
    let msg: InputMessage = serde_json::from_str(key_json).unwrap();
    match msg {
        InputMessage::Keydown { key, code, key_code, modifiers, seq, .. } => {
            assert_eq!(key, "Enter");
            assert_eq!(code, "Enter");
            assert_eq!(key_code, Some(13));
            assert!(modifiers.unwrap().shift);
            assert_eq!(seq, Some(11));
        }
        _ => panic!("Expected Keydown message"),
    }

    // InputAck
    let ack = InputAck::new(11, 1725450000001.0);
    let ack_json = serde_json::to_string(&ack).unwrap();
    assert!(ack_json.contains(r#""type":"input-ack""#));
    assert!(ack_json.contains(r#""inputSequence":11"#));
    assert!(ack_json.contains(r#""clientSentAt":1725450000001"#));
}

#[test]
fn test_signaling_messages_json() {
    // WorkerReady
    let ready = SignalingMessage::WorkerReady {
        session_id: Some("test-session".to_string()),
        capabilities: serde_json::to_value(SourceCapabilities::shadow_default()).unwrap(),
        version: "1.0.0".to_string(),
    };
    let json = serde_json::to_string(&ready).unwrap();
    assert!(json.contains(r#""type":"worker-ready""#));
    assert!(json.contains(r#""version":"1.0.0""#));
    assert!(json.contains(r#""video":true"#));

    // Offer
    let offer = SignalingMessage::Offer { sdp: "v=0\r\no=...".to_string() };
    let json = serde_json::to_string(&offer).unwrap();
    let parsed: SignalingMessage = serde_json::from_str(&json).unwrap();
    match parsed {
        SignalingMessage::Offer { sdp } => assert_eq!(sdp, "v=0\r\no=..."),
        _ => panic!("Expected Offer message"),
    }

    // IceCandidate
    let candidate = SignalingMessage::IceCandidate {
        candidate: appmage_streamd::webrtc::signaling::IceCandidateObject {
            candidate: "candidate:1 1 UDP ...".to_string(),
            sdp_m_line_index: Some(0),
            sdp_mid: Some("0".to_string()),
        },
    };
    let json = serde_json::to_string(&candidate).unwrap();
    assert!(json.contains(r#""sdpMLineIndex":0"#));
    assert!(json.contains(r#""sdpMid":"0""#));

    // DisplayTarget
    let dt = SignalingMessage::DisplayTarget {
        width: 1920,
        height: 1080,
        dpr: 1.25,
    };
    let json = serde_json::to_string(&dt).unwrap();
    let parsed: SignalingMessage = serde_json::from_str(&json).unwrap();
    match parsed {
        SignalingMessage::DisplayTarget { width, height, dpr } => {
            assert_eq!(width, 1920);
            assert_eq!(height, 1080);
            assert_eq!(dpr, 1.25);
        }
        _ => panic!("Expected DisplayTarget message"),
    }
}
