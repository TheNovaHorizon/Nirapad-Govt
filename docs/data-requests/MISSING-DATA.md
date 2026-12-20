# NIRAPAD: data that cannot be fetched from the build environment

These items could not be obtained from the build environment. The build environment allows only package registries and GitHub, so Copernicus, IMD, CWC, Census, LGD, CPCB and similar sources cannot be reached from it. Nothing here is blocked on code. Each item can be uploaded later through the NIYANTRAN upload workflow (PDF section 5) once the file is obtained and its licence is checked.

Status key. MISSING = not in the repo and not reachable from the build environment. LICENCE = present or obtainable, but its licence must be confirmed by a person before use.

| ID | Data needed | Used by | Expected dataset id and schema | Suggested source | Status | Licence or permission check |
|---|---|---|---|---|---|---|
| D01 | Official LGD code table: states, districts, sub-districts, blocks, gram panchayats, villages, with validity dates | Geography (G2.2) | `lgd_codes`: level, parent_code, code, name, valid_from, valid_to | Local Government Directory (lgdirectory.gov.in) | MISSING | Government open data, confirm terms |
| D02 | Urban code list: ULBs, zones and wards with codes and validity | Geography (G2.5) | `ulb_codes`: ulb_code, zone, ward_code, ward_name, valid_from, valid_to | Municipal bodies, state urban development departments | MISSING | Confirm per state |
| D03 | District and block boundary geometries (GeoJSON, CRS stated) | Geography (G2.4), SHAHR-SAANS, GAMYA | `boundaries`: unit_code, code_system, geometry, crs | Survey of India or the state GIS portal | MISSING | Confirm licence per state |
| D04 | Ward boundary geometries for the pilot city | Geography, SHAHR-SAANS | `ward_boundaries`: ward_code, geometry, crs | Municipal corporation | MISSING | Confirm |
| D05 | Historical flood warnings for the 2013 and 2019 Varanasi seasons, with times | Replay and lead-time metrics (VARSHA-DRISHTI) | `reference_warnings`: event_id, issued_at, unit_id, level | IMD and state disaster authority archives | MISSING | Official records; permission required |
| D06 | Measured gauge and rainfall readings for the same two seasons | Replay (VARSHA-DRISHTI) | `readings`: unit_id, observed_at, rainfall_mm, stage_m | CWC and IMD archives | MISSING | Restricted; needs agreement |
| D07 | Sentinel-1 scenes covering the pilot district | Batch extraction (flood extent) | Raw GeoTIFF per scene, named YYYYMMDDTHHMMSS | Copernicus Data Space | MISSING | Free and open (Copernicus policy); confirm in contract |
| D08 | Sentinel-2 scenes for the pilot district (bands B02, B04, B08, SCL) | Batch extraction (NDVI, EVI) | Raw GeoTIFF per scene | Copernicus Data Space | MISSING | Free and open; confirm |
| D09 | IMERG Early extract for the pilot district | Rainfall connector | Area-averaged CSV, per unit per half-hour | NASA GPM | MISSING | Free; confirm |
| D10 | CHIRPS extract for the pilot district | Rainfall connector | Area-averaged CSV, per unit per day | UCSB CHC | MISSING | Free; confirm |
| D11 | Facility registry: schools, colleges, PHCs, CHCs, district hospitals, with coordinates and capacity | GAMYA, GRAM-SUCHNA, facilities API | `facilities`: facility_id, type, unit_code, lat, lon, capacity, source | UDISE+, HMIS, district directories | MISSING | Restricted for HMIS; confirm |
| D12 | Population denominators by unit (census or projection) | GAMYA, SUCHAKANK | `population`: unit_code, population, year, source | Census of India | MISSING | Public; confirm |
| D13 | Digital elevation model and slope for the pilot district | BHUSKHALAN-NIGRANI | Raster, with slope per unit in `terrain` dataset | Copernicus DEM | MISSING | Confirm Copernicus DEM licence |
| D14 | Lithology or soil layer for the pilot district | BHUSKHALAN-NIGRANI | `terrain` dataset column lithology_class | Geological Survey of India | MISSING | Confirm |
| D15 | Land-cover classification for the pilot district, two dates | BHUMI-NETRA | `landcover` dataset: unit_id, class, version | ESA WorldCover or a state classification | MISSING | Confirm |
| D16 | Air-quality station readings (PM2.5) for the pilot city | SHAHR-SAANS | `air_quality`: station_id, unit_id, observed_at, pm25 | CPCB or state pollution board | MISSING | Confirm terms |
| D17 | Village profile indicators for the pilot block (literacy, water, roads, electrification, verification) | GRAM-SUCHNA | `village_profiles` dataset | Census village directory; field verification | MISSING | Aggregate only; confirm personal-data suppression |
| D18 | Downscaled climate projections (CMIP6) for the pilot district, one scenario and period | JALVAYU-ANUMAN | `cmip6_downscaled` dataset | IITM or CORDEX-South Asia | MISSING | Confirm |
| D19 | Basemap tiles (PMTiles) with a licence that allows embedding in the platform | Base map | PMTiles file and its licence text | OpenStreetMap extract, or a licensed provider | MISSING | Confirm the tile licence before publishing |
| D20 | Written licence confirmation for each source contract (IMERG, CHIRPS, Sentinel-1, Sentinel-2) | All connectors | Signed or written confirmation per source | Each provider's terms | LICENCE | A person must read and confirm each contract |

## Not data: people and external decisions

These are not files, so they are not in the upload workflow. They are listed so they are not forgotten.

- Officer feedback from the pilot district (PDF section 17 and the coverage table).
- Keyboard and screen-reader testing by people with disabilities.
- Independent security review and penetration test (PDF section 11).
- Data-sharing agreements with the providers above.
- Decisions on which account approves each change class (PDF section 18).
