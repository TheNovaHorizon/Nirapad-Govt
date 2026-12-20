use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

uniffi::setup_scaffolding!();

const MAX_PAYLOAD_BYTES: usize = 8 * 1024;
const SAFE_ID: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

#[derive(Debug, Clone, Serialize, Deserialize, uniffi::Record)]
pub struct OutboxEnvelope {
    pub client_id: String,
    pub idempotency_key: String,
    pub payload_json: String,
    pub payload_sha256: String,
}

#[uniffi::export]
pub fn create_outbox_envelope(
    user_id: String,
    device_id: String,
    client_id: String,
    payload_json: String,
) -> Result<OutboxEnvelope, String> {
    validate_id("user_id", &user_id)?;
    validate_id("device_id", &device_id)?;
    validate_id("client_id", &client_id)?;
    if payload_json.len() > MAX_PAYLOAD_BYTES {
        return Err(format!(
            "payload exceeds the {MAX_PAYLOAD_BYTES}-byte limit"
        ));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&payload_json).map_err(|_| "payload must be valid JSON".to_owned())?;
    if !parsed.is_object() {
        return Err("payload must be a JSON object".to_owned());
    }
    let payload_json =
        serde_json::to_string(&parsed).map_err(|_| "payload cannot be serialized".to_owned())?;
    let payload_sha256 = hex::encode(Sha256::digest(payload_json.as_bytes()));
    let idempotency_key = digest_parts(&[&user_id, &device_id, &client_id]);
    Ok(OutboxEnvelope {
        client_id,
        idempotency_key,
        payload_json,
        payload_sha256,
    })
}

#[uniffi::export]
pub fn media_sha256(bytes: Vec<u8>) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn validate_id(name: &str, value: &str) -> Result<(), String> {
    if !(8..=80).contains(&value.len()) || !value.chars().all(|c| SAFE_ID.contains(c)) {
        return Err(format!("{name} must be 8 to 80 safe characters"));
    }
    Ok(())
}

fn digest_parts(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part.as_bytes());
        hash.update([0]);
    }
    hex::encode(hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbox_identity_is_stable_and_content_is_checked() {
        let first = create_outbox_envelope(
            "user-0001".into(),
            "device-01".into(),
            "client-01".into(),
            r#"{"observation":"water-level"}"#.into(),
        )
        .unwrap();
        let retry = create_outbox_envelope(
            "user-0001".into(),
            "device-01".into(),
            "client-01".into(),
            r#"{"observation":"water-level"}"#.into(),
        )
        .unwrap();
        assert_eq!(first.idempotency_key, retry.idempotency_key);
        assert_eq!(first.payload_sha256, retry.payload_sha256);
        assert!(
            create_outbox_envelope(
                "user-0001".into(),
                "device-01".into(),
                "client-02".into(),
                "[]".into()
            )
            .is_err()
        );
    }
}

