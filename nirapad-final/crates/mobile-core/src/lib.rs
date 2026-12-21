use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use rand::{RngCore, rngs::OsRng};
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

#[derive(Debug, Clone, Serialize, Deserialize, uniffi::Record)]
pub struct SealedPayload {
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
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

#[uniffi::export]
pub fn seal_payload(key: Vec<u8>, plaintext: Vec<u8>) -> Result<SealedPayload, String> {
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| "encryption key must contain exactly 32 bytes".to_owned())?;
    let mut nonce = [0_u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext.as_ref())
        .map_err(|_| "payload encryption failed".to_owned())?;
    Ok(SealedPayload {
        nonce: nonce.to_vec(),
        ciphertext,
    })
}

#[uniffi::export]
pub fn open_payload(
    key: Vec<u8>,
    nonce: Vec<u8>,
    ciphertext: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| "encryption key must contain exactly 32 bytes".to_owned())?;
    let nonce: [u8; 12] = nonce
        .try_into()
        .map_err(|_| "encryption nonce must contain exactly 12 bytes".to_owned())?;
    cipher
        .decrypt(Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| "payload authentication failed".to_owned())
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

    #[test]
    fn authenticated_encryption_round_trips_and_rejects_tampering() {
        let key = vec![7; 32];
        let sealed = seal_payload(key.clone(), b"offline evidence".to_vec()).unwrap();
        assert_eq!(
            open_payload(key.clone(), sealed.nonce.clone(), sealed.ciphertext.clone()).unwrap(),
            b"offline evidence"
        );
        let mut tampered = sealed.ciphertext;
        tampered[0] ^= 1;
        assert!(open_payload(key, sealed.nonce, tampered).is_err());
    }
}

