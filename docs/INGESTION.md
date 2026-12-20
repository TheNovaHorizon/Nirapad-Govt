# Scheduled ingestion: how a source is approved

Scheduled ingestion is **off by default**. The shipped file `config/ingestion-sources.json` lists no sources, so the worker queues nothing. No source, licence or schedule has been approved by the code or by this document.

## What the code enforces (`services/api/ingestion.js`)

A source runs only when every rule below holds. A source that breaks a rule is skipped and logged by the worker; the others still run.

- It is listed in the configuration file (`NIRAPAD_INGESTION_CONFIG` overrides the path).
- `enabled` is `true`.
- `approvals` names two **distinct** people, each with `by` (email), `at` (date) and `role`.
- `licence` is the source's own licence, written out. The code does not guess licences.
- `url` is `https`, has no credentials, and does not point at a private, loopback or local host. Before each fetch the host is resolved, and the fetch is refused if any address is private. Redirects are refused.
- `format` is `csv`, `json` or `geojson`. `datasetId` names an existing dataset.
- `intervalMinutes` is at least 60. `maxBytes` is at most 5 MB.
- The response must not be a web page, must not exceed `maxBytes`, and must not be empty.

## Each run

1. The worker queues one run per source per interval. The job key is the source and the interval number, so a restart or a second worker never queues the same run twice.
2. The web process fetches the source, hashes it, and compares the hash with the last ingested version.
3. Unchanged content creates no new version. Changed content goes through the same validation as a manual upload, so bad rows are quarantined, never dropped.
4. The audit log records each run with the source, the dataset, the version, the hash and the licence.

## How to approve a source

1. A data steward proposes the source in a pull request that adds one entry to `config/ingestion-sources.json`, with `enabled: false`. The entry includes the licence, the address, the dataset and the interval.
2. The licence is checked against the source's published terms. This is a person's decision, recorded in the pull request.
3. Two distinct people add their approval (`by`, `at`, `role`) to the entry, in a second commit or review. A single approver is refused.
4. The entry is merged with `enabled: true`, and the worker is restarted or picks it up at its next cycle.

Remove a source by setting `enabled: false` or deleting its entry. Its past versions are kept.

## What is not decided here

- Which data sources NIRAPAD uses. This is a decision for the programme, not the code.
- The licence of each source, and whether it allows NIRAPAD's use.
- The schedule beyond the 60-minute minimum.
- The retention of ingested versions, which follows the retention classes for their dataset (`services/api/retention.js`).
