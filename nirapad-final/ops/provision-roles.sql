GRANT USAGE ON SCHEMA public TO nirapad_app, nirapad_pipeline;

GRANT SELECT, INSERT, UPDATE ON app_users, user_roles, user_scopes,
    passkey_credentials, user_sessions TO nirapad_app;
GRANT SELECT, INSERT, UPDATE ON geographic_units, datasets, dataset_versions,
    dataset_version_events, ingestion_staging, quarantine_reviews,
    ingestion_sources, ingestion_source_approvals, observations, index_weights,
    indicators, alerts, alert_transitions, change_requests, change_events,
    change_approvals, alert_approvals, field_devices, field_submissions,
    field_reviews,
    citizen_recommendations, jobs, worker_leases, processing_manifests,
    transactional_outbox, report_requests, audit_checkpoints TO nirapad_app;
GRANT SELECT, INSERT ON recommendation_reviews TO nirapad_app;
GRANT SELECT, INSERT ON report_artifacts TO nirapad_app;
GRANT SELECT, INSERT ON audit_entries TO nirapad_app;
GRANT SELECT, UPDATE ON audit_head TO nirapad_app;

GRANT SELECT ON datasets, dataset_versions TO nirapad_pipeline;
GRANT INSERT ON ingestion_staging TO nirapad_pipeline;
GRANT SELECT ON ingestion_sources, ingestion_source_approvals TO nirapad_pipeline;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON observations, indicators, alerts,
    change_requests, audit_entries FROM nirapad_pipeline;

