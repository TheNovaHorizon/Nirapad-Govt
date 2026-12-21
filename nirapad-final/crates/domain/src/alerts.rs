use crate::AlertLevel;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertStatus {
    Draft,
    PendingReview,
    ApprovedInShadow,
    Rejected,
    Superseded,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertApproval {
    pub approver_id: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlertApprovalError {
    NotAwaitingReview,
    RequesterCannotApprove,
    DuplicateApprover,
    LevelDoesNotRequireApproval,
    RejectionReasonRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowAlert {
    pub level: AlertLevel,
    pub status: AlertStatus,
    pub requested_by: String,
    pub approvals: Vec<AlertApproval>,
}

impl ShadowAlert {
    pub fn new(level: AlertLevel, requested_by: impl Into<String>) -> Self {
        Self {
            level,
            status: AlertStatus::PendingReview,
            requested_by: requested_by.into(),
            approvals: Vec::new(),
        }
    }

    pub fn approve(
        &mut self,
        approver_id: impl Into<String>,
        role: impl Into<String>,
    ) -> Result<AlertStatus, AlertApprovalError> {
        if self.status != AlertStatus::PendingReview {
            return Err(AlertApprovalError::NotAwaitingReview);
        }
        let required = self.required_approvals();
        if required == 0 {
            return Err(AlertApprovalError::LevelDoesNotRequireApproval);
        }
        let approver_id = approver_id.into();
        if approver_id == self.requested_by {
            return Err(AlertApprovalError::RequesterCannotApprove);
        }
        if self
            .approvals
            .iter()
            .any(|approval| approval.approver_id == approver_id)
        {
            return Err(AlertApprovalError::DuplicateApprover);
        }
        self.approvals.push(AlertApproval {
            approver_id,
            role: role.into(),
        });
        if self.approvals.len() >= required {
            self.status = AlertStatus::ApprovedInShadow;
        }
        Ok(self.status)
    }

    pub fn reject(&mut self, reason: &str) -> Result<(), AlertApprovalError> {
        if self.status != AlertStatus::PendingReview {
            return Err(AlertApprovalError::NotAwaitingReview);
        }
        if reason.trim().chars().count() < 5 {
            return Err(AlertApprovalError::RejectionReasonRequired);
        }
        self.status = AlertStatus::Rejected;
        Ok(())
    }

    fn required_approvals(&self) -> usize {
        match self.level {
            AlertLevel::Normal | AlertLevel::Watch => 0,
            AlertLevel::Warning => 1,
            AlertLevel::Emergency => 2,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emergency_alert_requires_two_distinct_approvers_and_stays_shadow_only() {
        let mut alert = ShadowAlert::new(AlertLevel::Emergency, "requester");
        assert_eq!(
            alert.approve("approver-a", "alert_approver"),
            Ok(AlertStatus::PendingReview)
        );
        assert_eq!(
            alert.approve("approver-a", "admin"),
            Err(AlertApprovalError::DuplicateApprover)
        );
        assert_eq!(
            alert.approve("approver-b", "alert_approver"),
            Ok(AlertStatus::ApprovedInShadow)
        );
        assert_eq!(alert.status, AlertStatus::ApprovedInShadow);
    }

    #[test]
    fn requester_cannot_approve_and_warning_needs_one_other_person() {
        let mut alert = ShadowAlert::new(AlertLevel::Warning, "requester");
        assert_eq!(
            alert.approve("requester", "alert_approver"),
            Err(AlertApprovalError::RequesterCannotApprove)
        );
        assert_eq!(
            alert.approve("reviewer", "alert_approver"),
            Ok(AlertStatus::ApprovedInShadow)
        );
    }
}
