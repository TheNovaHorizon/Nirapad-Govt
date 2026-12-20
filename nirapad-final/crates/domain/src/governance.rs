use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Low,
    Medium,
    High,
    Critical,
}

impl Risk {
    pub fn required_approvals(self) -> usize {
        match self {
            Self::Low | Self::Medium => 1,
            Self::High | Self::Critical => 2,
        }
    }

    pub fn requires_authority_reference(self) -> bool {
        self == Self::Critical
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approval {
    pub by: String,
    pub role: String,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalStatus {
    Pending,
    Approved,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GovernanceError {
    ReasonRequired,
    AuthorityReferenceRequired,
    RequesterCannotApprove,
    DuplicateApprover,
    DifferentRoleRequired,
    AlreadyApproved,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeRequest {
    pub requested_by: String,
    pub risk: Risk,
    pub reason: String,
    pub authority_reference: Option<String>,
    pub require_role_diversity: bool,
    pub approvals: Vec<Approval>,
    pub rejected: bool,
}

impl ChangeRequest {
    pub fn new(
        requested_by: impl Into<String>,
        risk: Risk,
        reason: impl Into<String>,
        authority_reference: Option<String>,
        require_role_diversity: bool,
    ) -> Result<Self, GovernanceError> {
        let reason = reason.into();
        if reason.trim().chars().count() < 10 {
            return Err(GovernanceError::ReasonRequired);
        }
        if risk.requires_authority_reference()
            && authority_reference
                .as_deref()
                .is_none_or(|reference| reference.trim().is_empty())
        {
            return Err(GovernanceError::AuthorityReferenceRequired);
        }
        Ok(Self {
            requested_by: requested_by.into(),
            risk,
            reason,
            authority_reference,
            require_role_diversity,
            approvals: Vec::new(),
            rejected: false,
        })
    }

    pub fn approve(
        &mut self,
        by: impl Into<String>,
        role: impl Into<String>,
        note: Option<String>,
    ) -> Result<ApprovalStatus, GovernanceError> {
        if self.rejected || self.approvals.len() >= self.risk.required_approvals() {
            return Err(GovernanceError::AlreadyApproved);
        }
        let by = by.into();
        let role = role.into();
        if by == self.requested_by {
            return Err(GovernanceError::RequesterCannotApprove);
        }
        if self.approvals.iter().any(|approval| approval.by == by) {
            return Err(GovernanceError::DuplicateApprover);
        }
        if self.require_role_diversity
            && self.approvals.iter().any(|approval| approval.role == role)
        {
            return Err(GovernanceError::DifferentRoleRequired);
        }

        self.approvals.push(Approval { by, role, note });
        Ok(if self.approvals.len() >= self.risk.required_approvals() {
            ApprovalStatus::Approved
        } else {
            ApprovalStatus::Pending
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn high_risk_change() -> ChangeRequest {
        ChangeRequest::new("author", Risk::High, "update approved weights", None, false).unwrap()
    }

    #[test]
    fn high_risk_requires_two_distinct_people() {
        let mut change = high_risk_change();
        assert_eq!(
            change.approve("reviewer-a", "steward", None),
            Ok(ApprovalStatus::Pending)
        );
        assert_eq!(
            change.approve("reviewer-a", "admin", None),
            Err(GovernanceError::DuplicateApprover)
        );
        assert_eq!(
            change.approve("reviewer-b", "admin", None),
            Ok(ApprovalStatus::Approved)
        );
    }

    #[test]
    fn requester_cannot_approve_and_critical_needs_evidence() {
        assert_eq!(
            ChangeRequest::new("author", Risk::Critical, "emergency update", None, false)
                .unwrap_err(),
            GovernanceError::AuthorityReferenceRequired
        );
        let mut change = high_risk_change();
        assert_eq!(
            change.approve("author", "steward", None),
            Err(GovernanceError::RequesterCannotApprove)
        );
    }

    #[test]
    fn optional_role_diversity_is_enforced() {
        let mut change =
            ChangeRequest::new("author", Risk::High, "update approved weights", None, true)
                .unwrap();
        change.approve("reviewer-a", "steward", None).unwrap();
        assert_eq!(
            change.approve("reviewer-b", "steward", None),
            Err(GovernanceError::DifferentRoleRequired)
        );
    }
}

