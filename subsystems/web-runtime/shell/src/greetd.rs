use serde::{Deserialize, Serialize};
use std::env;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Serialize)]
#[serde(tag = "type")]
enum GreetdRequest {
    #[serde(rename = "create_session")]
    CreateSession { username: String },
    #[serde(rename = "post_auth_message_response")]
    PostAuthMessageResponse { response: Option<String> },
    #[serde(rename = "start_session")]
    StartSession { cmd: Vec<String>, env: Vec<String> },
    #[serde(rename = "cancel_session")]
    CancelSession,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type")]
enum GreetdResponse {
    #[serde(rename = "success")]
    Success,
    #[serde(rename = "auth_message")]
    AuthMessage {
        #[serde(rename = "auth_message_type")]
        message_type: String,
        #[serde(rename = "auth_message")]
        message: String,
    },
    #[serde(rename = "error")]
    Error {
        #[serde(rename = "error_type")]
        error_type: String,
        description: String,
    },
}

async fn write_message<T: Serialize>(
    stream: &mut tokio::net::UnixStream,
    msg: &T,
) -> Result<(), String> {
    let payload = serde_json::to_string(msg).map_err(|e| e.to_string())?;
    let len = payload.len() as u32;
    stream
        .write_all(&len.to_ne_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn read_response(stream: &mut tokio::net::UnixStream) -> Result<GreetdResponse, String> {
    let mut len_bytes = [0u8; 4];
    stream
        .read_exact(&mut len_bytes)
        .await
        .map_err(|e| e.to_string())?;
    let len = u32::from_ne_bytes(len_bytes) as usize;

    let mut payload_bytes = vec![0u8; len];
    stream
        .read_exact(&mut payload_bytes)
        .await
        .map_err(|e| e.to_string())?;

    let payload = String::from_utf8(payload_bytes).map_err(|e| e.to_string())?;
    let resp = serde_json::from_str::<GreetdResponse>(&payload)
        .map_err(|e| format!("Failed to parse response '{}': {}", payload, e))?;
    Ok(resp)
}

async fn cancel_session(stream: &mut tokio::net::UnixStream) {
    if let Err(err) = write_message(stream, &GreetdRequest::CancelSession).await {
        eprintln!("[Greetd Client] Failed to send cancel_session: {}", err);
        return;
    }
    match read_response(stream).await {
        Ok(GreetdResponse::Success) => {
            println!("[Greetd Client] Cancelled pending greetd session.");
        }
        Ok(other) => {
            eprintln!(
                "[Greetd Client] Unexpected cancel_session response: {:?}",
                other
            );
        }
        Err(err) => {
            eprintln!(
                "[Greetd Client] Failed to read cancel_session response: {}",
                err
            );
        }
    }
}

async fn fail_after_cancel(
    stream: &mut tokio::net::UnixStream,
    message: String,
) -> Result<(), String> {
    cancel_session(stream).await;
    Err(message)
}

/// Creates the greetd session and answers PAM's messages. greetd waits for an answer to every
/// one of them, also to plain information, so each must get one: an unanswered message leaves
/// this attempt, and every later one, waiting forever (2026-12-17: one wrong password
/// blocked the sign-in screen, because pam_systemd_home reports it and then asks again).
async fn sign_in(
    stream: &mut tokio::net::UnixStream,
    username: &str,
    password: &str,
) -> Result<(), String> {
    write_message(
        stream,
        &GreetdRequest::CreateSession {
            username: username.to_string(),
        },
    )
    .await?;

    let mut asked = false;
    let mut password_given = false;
    let mut pam_error: Option<String> = None;
    loop {
        match read_response(stream).await? {
            GreetdResponse::Success => {
                println!("[Greetd Client] Authentication succeeded.");
                return Ok(());
            }
            GreetdResponse::AuthMessage {
                message_type,
                message,
            } => {
                println!("[Greetd Client] Received auth message ({})", message_type);
                asked = true;
                let response = match message_type.as_str() {
                    "secret" | "visible" if password_given => {
                        // Asked again. The page says "Incorrect password" only when PAM's own
                        // error says so; another question alone (a PIN, a key) is not that.
                        let (kind, reason) = match pam_error {
                            Some(text) => ("auth_error", text),
                            None => ("error", "asked for more than the password".to_string()),
                        };
                        return fail_after_cancel(
                            stream,
                            format!("Auth failed: {} - {}", kind, reason),
                        )
                        .await;
                    }
                    "secret" | "visible" => {
                        password_given = true;
                        Some(password.to_string())
                    }
                    kind => {
                        if kind == "error" && password_given {
                            // Without the account's name: the page reads words in this text.
                            let named = format!("user {}", username);
                            pam_error = Some(message.replace(&named, "this account"));
                        }
                        None
                    }
                };
                write_message(stream, &GreetdRequest::PostAuthMessageResponse { response })
                    .await?;
            }
            GreetdResponse::Error {
                error_type,
                description,
            } => {
                let failure = if asked {
                    format!("Auth failed: {} - {}", error_type, description)
                } else {
                    format!("Session creation failed: {} - {}", error_type, description)
                };
                return fail_after_cancel(stream, failure).await;
            }
        }
    }
}

fn start_session(token: Option<String>) -> GreetdRequest {
    GreetdRequest::StartSession {
        cmd: vec!["/usr/local/bin/appmage-start-session".to_string()],
        env: token.map(|token| format!("APPMAGE_OS_SESSION_TOKEN={token}")).into_iter().collect(),
    }
}

#[cfg(test)]
#[test]
fn the_session_token_is_in_no_command_line() {
    let GreetdRequest::StartSession { cmd, env } = start_session(Some("ada.token".into())) else { panic!("a start request") };
    assert!(!cmd.iter().any(|part| part.contains("ada.token")));
    assert_eq!(env, ["APPMAGE_OS_SESSION_TOKEN=ada.token"]);
    // As greetd reads it (greetd_ipc, Request::StartSession).
    let sent = serde_json::to_value(start_session(None)).unwrap();
    assert_eq!(sent, serde_json::json!({ "type": "start_session", "cmd": ["/usr/local/bin/appmage-start-session"], "env": [] }));
}

pub async fn authenticate_with_greetd(username: &str, password: &str) -> Result<(), String> {
    let socket_path = match env::var("GREETD_SOCK") {
        Ok(path) => path,
        Err(_) => {
            println!("[Greetd Mock] GREETD_SOCK not set. Mocking successful session creation.");
            return Ok(());
        }
    };

    println!(
        "[Greetd Client] Connecting to greetd socket at: {}",
        socket_path
    );
    let mut stream = tokio::net::UnixStream::connect(&socket_path)
        .await
        .map_err(|e| format!("Failed to connect to greetd socket: {}", e))?;

    // 1 and 2. Create the session and answer PAM until it accepts or refuses.
    sign_in(&mut stream, username, password).await?;

    // 3. Ask the AppMageOS backend for a desktop OS session token after PAM/greetd success.
    let os_session_token = issue_os_session_token(username).await.ok();

    // 4. Start the person's desktop session. The token goes in greetd's own environment field: a command line is
    // readable by every account of the computer, and a log line by whoever reads the log.
    println!("[Greetd Client] Requesting start session, with a session token: {}", os_session_token.is_some());
    write_message(&mut stream, &start_session(os_session_token)).await?;

    match read_response(&mut stream).await? {
        GreetdResponse::Success => {
            println!("[Greetd Client] Session started successfully. Exiting greeter.");
            Ok(())
        }
        GreetdResponse::Error {
            error_type,
            description,
        } => {
            fail_after_cancel(
                &mut stream,
                format!("Failed to start session: {} - {}", error_type, description),
            )
            .await
        }
        other => {
            fail_after_cancel(
                &mut stream,
                format!("Unexpected response starting session: {:?}", other),
            )
            .await
        }
    }
}

async fn issue_os_session_token(username: &str) -> Result<String, String> {
    let greeter_secret = env::var("APPMAGE_GREETER_TOKEN_SECRET").unwrap_or_default();
    let client = reqwest::Client::new();
    let res = client
        .post("http://localhost:7070/rpc")
        .json(&serde_json::json!({
            "method": "AuthRpc.issueGreetdSessionToken",
            "params": {
                "username": username,
                "greeterSecret": greeter_secret
            },
            "context": {}
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to request OS session token: {}", e))?;

    if !res.status().is_success() {
        return Err(format!(
            "OS session token RPC failed with HTTP {}",
            res.status()
        ));
    }

    let data: serde_json::Value = res
        .json()
        .await
        .map_err(|e| format!("Failed to parse OS session token response: {}", e))?;

    if let Some(error) = data["error"]["message"].as_str() {
        return Err(error.to_string());
    }

    data["result"]["sessionToken"]
        .as_str()
        .map(ToString::to_string)
        .ok_or_else(|| "OS session token missing in RPC response".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    async fn receive(stream: &mut tokio::net::UnixStream) -> serde_json::Value {
        let mut len = [0u8; 4];
        stream.read_exact(&mut len).await.unwrap();
        let mut payload = vec![0u8; u32::from_ne_bytes(len) as usize];
        stream.read_exact(&mut payload).await.unwrap();
        serde_json::from_slice(&payload).unwrap()
    }

    /// Plays greetd: sends each message only after the one before was answered, as greetd does.
    async fn run(script: Vec<serde_json::Value>) -> (Result<(), String>, Vec<serde_json::Value>) {
        let (mut client, mut greetd) = tokio::net::UnixStream::pair().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = vec![receive(&mut greetd).await];
            for message in script {
                write_message(&mut greetd, &message).await.unwrap();
                if message["type"] == "success" {
                    return seen;
                }
                let answer = receive(&mut greetd).await;
                let cancelled = answer["type"] == "cancel_session";
                seen.push(answer);
                if cancelled {
                    let done = serde_json::json!({"type": "success"});
                    write_message(&mut greetd, &done).await.unwrap();
                    return seen;
                }
            }
            seen
        });
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            sign_in(&mut client, "someone", "typed"),
        )
        .await
        .expect("the sign-in hangs: a message was not answered");
        (result, server.await.unwrap())
    }

    fn message(kind: &str, text: &str) -> serde_json::Value {
        serde_json::json!({"type": "auth_message", "auth_message_type": kind, "auth_message": text})
    }

    #[tokio::test]
    async fn a_wrong_password_is_reported_and_the_session_is_cancelled() {
        let (result, seen) = run(vec![
            message("secret", "Password: "),
            message("error", "Password incorrect or not sufficient for authentication of user someone."),
            message("secret", "Sorry, try again: "),
        ])
        .await;
        assert_eq!(
            result.unwrap_err(),
            "Auth failed: auth_error - Password incorrect or not sufficient for authentication of this account."
        );
        assert_eq!(seen[1]["response"], "typed");
        assert!(seen[2]["response"].is_null());
        assert_eq!(seen.last().unwrap()["type"], "cancel_session");
        assert_eq!(seen.iter().filter(|m| m["response"] == "typed").count(), 1);
    }

    #[tokio::test]
    async fn another_question_alone_is_not_a_wrong_password() {
        let (result, seen) = run(vec![
            message("secret", "Password: "),
            message("secret", "Security token PIN: "),
        ])
        .await;
        assert_eq!(
            result.unwrap_err(),
            "Auth failed: error - asked for more than the password"
        );
        assert_eq!(seen.last().unwrap()["type"], "cancel_session");
    }

    #[tokio::test]
    async fn the_password_answers_the_prompt_not_the_information_around_it() {
        let (result, seen) = run(vec![
            message("info", "Welcome"),
            message("secret", "Password: "),
            message("info", "Opening your home"),
            serde_json::json!({"type": "success"}),
        ])
        .await;
        assert!(result.is_ok());
        assert!(seen[1]["response"].is_null());
        assert_eq!(seen[2]["response"], "typed");
        assert!(seen[3]["response"].is_null());
    }

    #[tokio::test]
    async fn errors_keep_the_stage_the_sign_in_page_reads() {
        let failed = |text: &str| serde_json::json!({"type": "error", "error_type": "auth_error", "description": text});
        let (early, seen) = run(vec![failed("a session is already being configured")]).await;
        assert_eq!(
            early.unwrap_err(),
            "Session creation failed: auth_error - a session is already being configured"
        );
        assert_eq!(seen.last().unwrap()["type"], "cancel_session");
        let (late, _) = run(vec![message("secret", "Password: "), failed("AUTH_ERR")]).await;
        assert_eq!(late.unwrap_err(), "Auth failed: auth_error - AUTH_ERR");
    }
}
