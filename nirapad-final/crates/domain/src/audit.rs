use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub seq: u64,
    pub prev_hash: String,
    pub actor: String,
    pub action: String,
    pub detail: Value,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuditError {
    Sequence { expected: u64, actual: u64 },
    PreviousHash { seq: u64 },
    HashMismatch { seq: u64 },
    InvalidDetail,
}

impl AuditEntry {
    pub fn calculate_hash(
        seq: u64,
        prev_hash: &str,
        actor: &str,
        action: &str,
        detail: &Value,
    ) -> Result<String, AuditError> {
        let detail = serde_json::to_vec(detail).map_err(|_| AuditError::InvalidDetail)?;
        let record = format!("{seq}\n{prev_hash}\n{actor}\n{action}\n");
        let mut digest = Sha256::new();
        digest.update(record.as_bytes());
        digest.update(detail);
        Ok(hex::encode(digest.finalize()))
    }
}

pub fn verify_audit_chain(entries: &[AuditEntry]) -> Result<(), AuditError> {
    let mut previous = "0".repeat(64);
    for (index, entry) in entries.iter().enumerate() {
        let expected_seq = index as u64 + 1;
        if entry.seq != expected_seq {
            return Err(AuditError::Sequence {
                expected: expected_seq,
                actual: entry.seq,
            });
        }
        if entry.prev_hash != previous {
            return Err(AuditError::PreviousHash { seq: entry.seq });
        }
        let calculated = AuditEntry::calculate_hash(
            entry.seq,
            &entry.prev_hash,
            &entry.actor,
            &entry.action,
            &entry.detail,
        )?;
        if entry.hash != calculated {
            return Err(AuditError::HashMismatch { seq: entry.seq });
        }
        previous = entry.hash.clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(seq: u64, prev_hash: String, action: &str) -> AuditEntry {
        let detail = json!({"unit": "cell-1", "result": "approved"});
        let hash =
            AuditEntry::calculate_hash(seq, &prev_hash, "reviewer", action, &detail).unwrap();
        AuditEntry {
            seq,
            prev_hash,
            actor: "reviewer".into(),
            action: action.into(),
            detail,
            hash,
        }
    }

    #[test]
    fn verifies_a_complete_chain_and_detects_tampering() {
        let first = entry(1, "0".repeat(64), "change.approve");
        let second = entry(2, first.hash.clone(), "change.apply");
        assert_eq!(verify_audit_chain(&[first.clone(), second.clone()]), Ok(()));

        let mut altered = second;
        altered.action = "change.reject".into();
        assert_eq!(
            verify_audit_chain(&[first, altered]),
            Err(AuditError::HashMismatch { seq: 2 })
        );
    }

    #[test]
    fn rejects_a_missing_sequence() {
        let entry = entry(2, "0".repeat(64), "change.approve");
        assert_eq!(
            verify_audit_chain(&[entry]),
            Err(AuditError::Sequence {
                expected: 1,
                actual: 2
            })
        );
    }
}

