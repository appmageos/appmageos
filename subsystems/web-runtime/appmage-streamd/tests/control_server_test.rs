use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

use appmage_streamd::control::protocol::{
    CloseSessionParams, ControlRequest, ControlResponse, CreateSessionParams, DisplayTarget,
    GetSessionParams, ListSessionsParams, SessionDetails, SessionSummary, UpdateSessionParams,
};
use appmage_streamd::control::StreamControlServer;
use appmage_streamd::runtime::GlibBridge;
use appmage_streamd::session::SessionManager;

#[tokio::test]
async fn test_stream_control_server_lifecycle() {
    let socket_path = PathBuf::from(format!("/tmp/test-streamd-{}.sock", std::process::id()));
    if socket_path.exists() {
        let _ = std::fs::remove_file(&socket_path);
    }

    let (bridge, _glib_thread) = GlibBridge::new();
    let manager = SessionManager::new(bridge);
    let server = StreamControlServer::new(socket_path.clone(), manager);

    let srv_task = tokio::spawn(async move {
        let _ = server.run().await;
    });

    // Give server time to bind
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Connect client
    let stream = UnixStream::connect(&socket_path)
        .await
        .expect("Failed to connect to test StreamControlServer");
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();

    // 1. ListSessions (initially empty)
    let list_req = ControlRequest::ListSessions(ListSessionsParams {});
    let json = serde_json::to_string(&list_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<Vec<SessionSummary>> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    assert_eq!(resp.data.unwrap().len(), 0);
    line.clear();

    // 2. Create a pre-login session: this control test needs no desktop portal.
    let create_req = ControlRequest::CreateSession(CreateSessionParams {
        session_id: "test-sess-1".to_string(),
        signaling_url: "ws://127.0.0.1:9999/agent/remote-worker/test-sess-1".to_string(),
        signaling_token: "mock-token".to_string(),
        source_type: "private".to_string(),
        source_config: serde_json::json!({ "waylandDisplay": "wayland-1" }),
        ice_servers: vec![],
        requested_capabilities: None,
        display_target: None,
    });
    let json = serde_json::to_string(&create_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<SessionSummary> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    let summary = resp.data.unwrap();
    assert_eq!(summary.session_id, "test-sess-1");
    assert_eq!(summary.source_type, "private");
    line.clear();

    // 3. GetSession
    let get_req = ControlRequest::GetSession(GetSessionParams {
        session_id: "test-sess-1".to_string(),
    });
    let json = serde_json::to_string(&get_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<SessionDetails> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    assert_eq!(resp.data.unwrap().session_id, "test-sess-1");
    line.clear();

    // 4. UpdateSession
    let update_req = ControlRequest::UpdateSession(UpdateSessionParams {
        session_id: "test-sess-1".to_string(),
        display_target: Some(DisplayTarget {
            width: 1920,
            height: 1080,
            dpr: 1.0,
        }),
    });
    let json = serde_json::to_string(&update_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<String> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    line.clear();

    // 5. CloseSession
    let close_req = ControlRequest::CloseSession(CloseSessionParams {
        session_id: "test-sess-1".to_string(),
        reason: Some("test_done".to_string()),
    });
    let json = serde_json::to_string(&close_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<String> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    line.clear();

    // 6. ListSessions (should be empty again)
    let list_req = ControlRequest::ListSessions(ListSessionsParams {});
    let json = serde_json::to_string(&list_req).unwrap();
    write_half.write_all(format!("{}\n", json).as_bytes()).await.unwrap();

    reader.read_line(&mut line).await.unwrap();
    let resp: ControlResponse<Vec<SessionSummary>> = serde_json::from_str(&line).unwrap();
    assert!(resp.success);
    assert_eq!(resp.data.unwrap().len(), 0);

    srv_task.abort();
    let _ = std::fs::remove_file(&socket_path);
}
