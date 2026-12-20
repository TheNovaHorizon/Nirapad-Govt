use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::{self, BufRead},
    process::ExitCode,
};

#[derive(Deserialize)]
struct Entry {
    seq: u64,
    prev_hash: String,
    actor: String,
    action: String,
    detail: Value,
    hash: String,
}

fn expected_hash(entry: &Entry) -> Result<String, serde_json::Error> {
    let detail = serde_json::to_vec(&entry.detail)?;
    let mut digest = Sha256::new();
    digest.update(
        format!(
            "{}\n{}\n{}\n{}\n",
            entry.seq, entry.prev_hash, entry.actor, entry.action
        )
        .as_bytes(),
    );
    digest.update(detail);
    Ok(hex::encode(digest.finalize()))
}

fn run() -> Result<usize, String> {
    let stdin = io::stdin();
    let mut previous_hash = "0".repeat(64);
    let mut count = 0_u64;
    for (line_index, line) in stdin.lock().lines().enumerate() {
        let line = line.map_err(|error| format!("cannot read line {}: {error}", line_index + 1))?;
        if line.trim().is_empty() {
            continue;
        }
        let entry: Entry = serde_json::from_str(&line)
            .map_err(|error| format!("invalid JSON on line {}: {error}", line_index + 1))?;
        let expected_seq = count + 1;
        if entry.seq != expected_seq {
            return Err(format!(
                "sequence mismatch on line {}: expected {expected_seq}, got {}",
                line_index + 1,
                entry.seq
            ));
        }
        if entry.prev_hash != previous_hash {
            return Err(format!("previous-hash mismatch on sequence {}", entry.seq));
        }
        let hash = expected_hash(&entry)
            .map_err(|error| format!("cannot serialize detail at sequence {}: {error}", entry.seq))?;
        if entry.hash != hash {
            return Err(format!("hash mismatch on sequence {}", entry.seq));
        }
        previous_hash = entry.hash;
        count += 1;
    }
    println!("verified {count} audit entries");
    Ok(count as usize)
}

fn main() -> ExitCode {
    match run() {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("audit verification failed: {error}");
            ExitCode::FAILURE
        }
    }
}

