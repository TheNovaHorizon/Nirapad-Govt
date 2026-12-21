pub fn permissions_for(role: &str) -> &'static [&'static str] {
    match role {
        "viewer" => &["read:public"],
        "citizen" => &["recommend:submit"],
        "field_officer" => &["read:public", "alert:acknowledge", "field:submit"],
        "data_steward" => &[
            "read:public",
            "data:upload",
            "data:quarantine",
            "evaluate:run",
            "alert:propose",
            "alert:acknowledge",
            "field:review",
            "recommend:review",
            "geography:manage",
            "change:submit",
        ],
        "model_steward" => &[
            "read:public",
            "weights:propose",
            "weights:approve",
            "replay:run",
            "alert:propose",
            "alert:acknowledge",
            "change:submit",
        ],
        "alert_approver" => &["read:public", "alert:approve", "alert:acknowledge"],
        "data_reviewer" | "schema_steward" => &["read:public"],
        "auditor" => &["read:public", "audit:read"],
        "geography_admin" => &[
            "read:public",
            "geography:manage",
            "alert:acknowledge",
            "change:submit",
        ],
        "domain_admin" => &["read:public", "users:manage", "alert:acknowledge"],
        "admin" => &["*"],
        _ => &[],
    }
}

pub fn can(role: &str, permission: &str) -> bool {
    if role == "admin" && permission == "data:upload" {
        return false;
    }
    let permissions = permissions_for(role);
    permissions.contains(&"*") || permissions.contains(&permission)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_roles_are_denied_and_admin_cannot_upload_data() {
        assert!(!can("unknown", "read:public"));
        assert!(can("admin", "users:manage"));
        assert!(!can("admin", "data:upload"));
        assert!(can("data_steward", "data:upload"));
    }

    #[test]
    fn shadow_alert_and_field_review_permissions_are_role_scoped() {
        assert!(can("data_steward", "alert:propose"));
        assert!(can("alert_approver", "alert:approve"));
        assert!(can("data_steward", "field:review"));
        assert!(can("data_steward", "recommend:review"));
        assert!(!can("citizen", "alert:propose"));
        assert!(!can("citizen", "recommend:review"));
        assert!(!can("field_officer", "field:review"));
    }
}
