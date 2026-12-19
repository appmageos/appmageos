use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum InputMessage {
    Pointer {
        x: f64,
        y: f64,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(rename = "sentAt", default)]
        sent_at: Option<f64>,
    },
    PointerButton {
        button: u32,
        down: bool,
        x: f64,
        y: f64,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(rename = "sentAt", default)]
        sent_at: Option<f64>,
    },
    Wheel {
        dx: f64,
        dy: f64,
        x: f64,
        y: f64,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(rename = "sentAt", default)]
        sent_at: Option<f64>,
    },
    Keydown {
        key: String,
        code: String,
        #[serde(rename = "keyCode", default)]
        key_code: Option<u32>,
        #[serde(default)]
        modifiers: Option<KeyModifiers>,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(rename = "sentAt", default)]
        sent_at: Option<f64>,
    },
    Keyup {
        key: String,
        code: String,
        #[serde(rename = "keyCode", default)]
        key_code: Option<u32>,
        #[serde(default)]
        modifiers: Option<KeyModifiers>,
        #[serde(default)]
        seq: Option<u64>,
        #[serde(rename = "sentAt", default)]
        sent_at: Option<f64>,
    },
    Focus {
        focused: bool,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct KeyModifiers {
    #[serde(default)]
    pub shift: bool,
    #[serde(default)]
    pub ctrl: bool,
    #[serde(default)]
    pub alt: bool,
    #[serde(default)]
    pub meta: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputAck {
    #[serde(rename = "type")]
    pub msg_type: String, // "input-ack"
    pub input_sequence: u64,
    pub client_sent_at: f64,
}

impl InputAck {
    pub fn new(input_sequence: u64, client_sent_at: f64) -> Self {
        Self {
            msg_type: "input-ack".to_string(),
            input_sequence,
            client_sent_at,
        }
    }
}
