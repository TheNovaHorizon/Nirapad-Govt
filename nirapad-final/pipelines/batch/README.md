# Batch and climate pipelines

Batch jobs belong here and must submit through the Rust governed-ingestion API.
This directory intentionally has no database credentials or accepted-table
writer. GDAL, xarray, netCDF and the CMIP6 downscaling workflow are not yet
ported from the existing system.

The API currently supports authenticated, approved-source staging through
`POST /api/ingestion/sources/{source_id}/versions/{version_id}/batch`. The
pipeline service uses its restricted `PIPELINE_DATABASE_URL` pool and a
`PIPELINE_BEARER_TOKEN`; it has no accepted-table write access. Every row is
kept in quarantine. Do not enable production pipelines until source-specific
validation, review, and governed publication have been implemented.

