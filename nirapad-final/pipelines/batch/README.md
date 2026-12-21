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

`submit_csv.py` is a standard-library client for this route. Store its
`NIRAPAD_PIPELINE_BEARER_TOKEN` in the deployment secret manager, then run:

```sh
python submit_csv.py --api-origin https://api.example --source-id rainfall \
  --version-id 00000000-0000-4000-8000-000000000001 --csv rainfall.csv
python -m unittest -v test_submit_csv.py
```

CSV values are submitted as strings; type conversion and schema validation
remain server-side work. Each request is capped at 1,000 rows and 4 MiB. A
failed batch is reported explicitly; successful prior batches remain
quarantined and are not rolled back across requests.

