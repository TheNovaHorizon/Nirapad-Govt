# Semgrep triage (local rule set, security/semgrep/nirapad.yml)

Run: `semgrep scan --config security/semgrep/nirapad.yml --metrics=off . --exclude node_modules --exclude web/shared/vendor --exclude web/shared/basemap`

Result of this review: 56 findings, all from `nirapad-innerhtml-assignment` (warning), in `web/admin/admin.js` (49) and `web/control-room/app.js` (7). No eval, no shell execution, no SQL built from strings, no unparameterised query was found.

Review of the innerHTML findings: every value that comes from the server, from an uploaded file or from a user's name is passed through `esc()` where it enters the markup. Checked in particular: approver and requester names and reasons (approvedBy, rejection), change-request summaries (summaryLine), schema form labels and help text, boundary and surface status text, flood-forecast output, unit names in the map and the sparkline label, and alert statuses. Static text comes from translation strings. These are false positives of the rule, which cannot see the escaping.

Limits of this rule set:
- It does not catch chained string concatenation in SQL (the positive control shows this miss).
- It is a local rule set, not the Semgrep registry's JavaScript and Node rule packs, which could not be downloaded from the build environment. Run the registry packs in CI before relying on this result.
- A regression guard for innerHTML is the review rule above: any new innerHTML assignment with a data value needs `esc()` at the point of use.
