# Runbook: incident response (architecture section 9.2)

1. Declare the incident and name a lead. Record the time in the audit log.
2. Contain: deactivate affected accounts (**Users and roles**), rotate the admin password, and revoke sessions by deactivating the account. The server drops all sessions for a deactivated user.
3. Preserve evidence: run **Audit log** → verify the chain, then download the export. Do not edit the store file.
4. Assess whether the event is reportable under CERT-In directions. In Phase 1, reporting must happen within six hours of identifying a reportable incident. The Phase 0 build has no reporting integration, so the incident lead must make the report by hand.
5. Recover and record the root cause. Add an entry to `docs/security/known-risks.md` if the cause is a known gap.
