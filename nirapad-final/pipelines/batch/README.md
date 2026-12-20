# Batch and climate pipelines

Batch jobs belong here and must submit artifacts to the Rust governed-ingestion
API. This directory intentionally has no database credentials or accepted-table
writer. GDAL, xarray, netCDF and the CMIP6 downscaling workflow are not yet
ported from the existing system. Do not enable a pipeline until the Rust API
implements authenticated staging, validation, quarantine and approval.

