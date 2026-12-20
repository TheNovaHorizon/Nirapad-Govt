use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DatasetState {
    Uploaded,
    Scanning,
    SchemaMapping,
    Validation,
    Quarantined,
    ReadyForReview,
    Submitted,
    Approved,
    Processing,
    Published,
    Superseded,
    Rejected,
    Withdrawn,
    RolledBack,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowError {
    pub from: DatasetState,
    pub to: DatasetState,
}

pub fn can_transition(from: DatasetState, to: DatasetState) -> bool {
    use DatasetState::*;
    matches!(
        (from, to),
        (Uploaded, Scanning)
            | (Uploaded, Rejected)
            | (Scanning, SchemaMapping)
            | (Scanning, Rejected)
            | (SchemaMapping, Validation)
            | (SchemaMapping, Rejected)
            | (Validation, Quarantined)
            | (Validation, ReadyForReview)
            | (Validation, Rejected)
            | (Quarantined, ReadyForReview)
            | (Quarantined, Submitted)
            | (Quarantined, Rejected)
            | (Quarantined, Withdrawn)
            | (ReadyForReview, Submitted)
            | (ReadyForReview, Withdrawn)
            | (Submitted, Approved)
            | (Submitted, Rejected)
            | (Submitted, Withdrawn)
            | (Approved, Processing)
            | (Processing, Published)
            | (Processing, Rejected)
            | (Published, Superseded)
            | (Published, RolledBack)
            | (Superseded, Published)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publication_requires_a_review_and_approval_path() {
        assert!(can_transition(DatasetState::Submitted, DatasetState::Approved));
        assert!(!can_transition(DatasetState::Uploaded, DatasetState::Published));
        assert!(!can_transition(DatasetState::Published, DatasetState::Rejected));
    }
}

