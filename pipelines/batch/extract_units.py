#!/usr/bin/env python3
"""NIRAPAD batch extraction (architecture sections 3 and 4).

Turns public rasters and netCDF files into the per-unit CSVs that the Node connectors read
(services/api/connectors/). It refuses any source whose contract is not public and Phase 0 eligible.
It writes only files, never the governed store. Its output must pass
tools/scripts/check-batch-output.js before anyone relies on it.

Input conventions are in each contract's "input_convention" field.

  python pipelines/batch/extract_units.py --source sentinel-1 --units units.geojson --inputs in/ --out out/

Units GeoJSON: a FeatureCollection whose features have properties.unit_id and a Polygon or MultiPolygon geometry.
Requires the versions in pipelines/batch/requirements.txt.
"""
import argparse
import csv
import json
import pathlib
import re
import sys
from datetime import datetime, timezone

import numpy as np
import rasterio
from rasterio.mask import mask as raster_mask
from shapely.geometry import Point, shape

ROOT = pathlib.Path(__file__).resolve().parents[2]
TIME_RE = re.compile(r"(\d{8}T\d{6})")
DATE_RE = re.compile(r"(\d{4})[.\-](\d{2})[.\-](\d{2})")
S2_VALID_SCL = (4, 5, 6)  # vegetation, bare soil, water


def load_contract(source_id):
    for p in sorted((ROOT / "contracts" / "sources").glob("*.json")):
        c = json.loads(p.read_text(encoding="utf-8"))
        if c.get("id") == source_id:
            break
    else:
        sys.exit(f"no contract for {source_id}")
    if c.get("class") != "public" or c.get("phase0Eligible") is not True:
        sys.exit(f"{source_id} is not public and Phase 0 eligible: refusing to extract")
    if not c.get("columns"):
        sys.exit(f"{source_id} has no column mapping in its contract")
    return c


def load_units(path):
    gj = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    return [(f["properties"]["unit_id"], shape(f["geometry"])) for f in gj["features"]]


def time_from_name(path):
    m = TIME_RE.search(path.name)
    if not m:
        sys.exit(f"{path.name}: no acquisition time (YYYYMMDDTHHMMSS) in the file name")
    t = datetime.strptime(m.group(1), "%Y%m%dT%H%M%S").replace(tzinfo=timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def date_from_name(path):
    m = DATE_RE.search(path.name)
    if not m:
        sys.exit(f"{path.name}: no YYYY.MM.DD date in the file name")
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


def mean_in_unit(src, geom, nodata):
    """Mean of valid pixels inside a unit, or None if the unit is outside the raster."""
    try:
        data, _ = raster_mask(src, [geom.__geo_interface__], crop=True, nodata=nodata)
    except ValueError:
        return None
    band = data[0].astype("float64")
    valid = np.isfinite(band)
    if nodata is not None:
        valid &= band != nodata
    if not valid.any():
        return None
    return float(band[valid].mean())


def extent_fraction(src, geom):
    """Share of valid pixels that are flood (value 1) in a flood-mask raster (1 flood, 0 dry, nodata invalid)."""
    try:
        data, _ = raster_mask(src, [geom.__geo_interface__], crop=True, nodata=src.nodata)
    except ValueError:
        return None
    band = data[0]
    valid = band != src.nodata if src.nodata is not None else np.ones(band.shape, dtype=bool)
    n = int(valid.sum())
    if n == 0:
        return None
    return round(int(((band == 1) & valid).sum()) / n, 4)


def ndvi_mean(red_path, nir_path, scl_path, geom):
    """Mean NDVI over valid pixels. The three files must share one 10 m grid (see the contract)."""
    with rasterio.open(red_path) as red, rasterio.open(nir_path) as nir, rasterio.open(scl_path) as scl:
        if not (red.shape == nir.shape == scl.shape):
            sys.exit(f"{red_path.name}: band and SCL grids differ; resample SCL to 10 m first")
        shapes = [geom.__geo_interface__]
        try:
            red_a = raster_mask(red, shapes, crop=True)[0][0].astype("float64")
            nir_a = raster_mask(nir, shapes, crop=True)[0][0].astype("float64")
            scl_a = raster_mask(scl, shapes, crop=True)[0][0]
        except ValueError:
            return None  # unit outside the scene
        if not (red_a.shape == nir_a.shape == scl_a.shape):
            return None
        ok = np.isin(scl_a, S2_VALID_SCL) & ((nir_a + red_a) > 0)
        if not ok.any():
            return None
        ndvi = (nir_a[ok] - red_a[ok]) / (nir_a[ok] + red_a[ok])
        return round(float(ndvi.mean()), 4)


def evi_mean(blue_path, red_path, nir_path, scl_path, geom):
    """Mean EVI over valid pixels. Inputs are reflectance on one 10 m grid (see the contract)."""
    with rasterio.open(blue_path) as blue, rasterio.open(red_path) as red, rasterio.open(nir_path) as nir, rasterio.open(scl_path) as scl:
        if not (blue.shape == red.shape == nir.shape == scl.shape):
            sys.exit(f"{blue_path.name}: band and SCL grids differ; resample SCL to 10 m first")
        shapes = [geom.__geo_interface__]
        try:
            b = raster_mask(blue, shapes, crop=True)[0][0].astype("float64")
            r = raster_mask(red, shapes, crop=True)[0][0].astype("float64")
            n = raster_mask(nir, shapes, crop=True)[0][0].astype("float64")
            s = raster_mask(scl, shapes, crop=True)[0][0]
        except ValueError:
            return None
        if not (b.shape == r.shape == n.shape == s.shape):
            return None
        denom = n + 6 * r - 7.5 * b + 1
        ok = np.isin(s, S2_VALID_SCL) & (denom != 0)
        if not ok.any():
            return None
        evi = 2.5 * (n[ok] - r[ok]) / denom[ok]
        return round(float(evi.mean()), 4)


def imerg_unit_means(nc_path, units):
    """Area mean of IMERG cells whose centres fall in each unit; the nearest cell is used when none do."""
    import xarray as xr

    ds = xr.open_dataset(nc_path)
    var = "precipitationCal" if "precipitationCal" in ds else "precipitation"
    lat = ds["lat"].values
    lon = ds["lon"].values
    rows = []
    for t in ds["time"].values:
        field = ds[var].sel(time=t).transpose("lon", "lat").values.astype("float64")
        field = np.where(field < 0, np.nan, field)
        stamp = np.datetime_as_string(t, unit="s") + "Z"
        for uid, geom in units:
            minx, miny, maxx, maxy = geom.bounds
            ii = np.where((lon >= minx) & (lon <= maxx))[0]
            jj = np.where((lat >= miny) & (lat <= maxy))[0]
            vals = [field[i, j] for i in ii for j in jj if geom.contains(Point(lon[i], lat[j])) and np.isfinite(field[i, j])]
            if not vals:
                c = geom.centroid
                i = int(np.argmin(np.abs(lon - c.x)))
                j = int(np.argmin(np.abs(lat - c.y)))
                if not np.isfinite(field[i, j]):
                    continue
                vals = [field[i, j]]
            rows.append((uid, stamp, round(float(np.mean(vals)), 4)))
    ds.close()
    return rows


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", required=True, choices=["sentinel-1", "sentinel-2", "sentinel-2-evi", "imerg-early", "chirps"])
    ap.add_argument("--units", required=True)
    ap.add_argument("--inputs", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    c = load_contract(a.source)
    cols = c["columns"]
    units = load_units(a.units)
    inputs = pathlib.Path(a.inputs)
    out_dir = pathlib.Path(a.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    rows = []  # (unit_id, time, value, scene_or_none)
    if a.source == "sentinel-1":
        for f in sorted(inputs.glob("*.tif")):
            t = time_from_name(f)
            with rasterio.open(f) as src:
                for uid, geom in units:
                    v = extent_fraction(src, geom)
                    if v is not None:
                        rows.append((uid, t, v, f.stem))
    elif a.source == "sentinel-2":
        for red in sorted(inputs.glob("*.B04.tif")):
            scene = red.name[: -len(".B04.tif")]
            nir = inputs / f"{scene}.B08.tif"
            scl = inputs / f"{scene}.SCL10m.tif"
            if not (nir.exists() and scl.exists()):
                sys.exit(f"{scene}: missing B08 or SCL10m file")
            t = time_from_name(red)
            for uid, geom in units:
                v = ndvi_mean(red, nir, scl, geom)
                if v is not None:
                    rows.append((uid, t, v, scene))
    elif a.source == "sentinel-2-evi":
        for blue in sorted(inputs.glob("*.B02.tif")):
            scene = blue.name[: -len(".B02.tif")]
            red = inputs / f"{scene}.B04.tif"
            nir = inputs / f"{scene}.B08.tif"
            scl = inputs / f"{scene}.SCL10m.tif"
            if not all(p.exists() for p in (red, nir, scl)):
                sys.exit(f"{scene}: missing B04, B08 or SCL10m file")
            t = time_from_name(blue)
            for uid, geom in units:
                v = evi_mean(blue, red, nir, scl, geom)
                if v is not None:
                    rows.append((uid, t, v, scene))
    elif a.source == "imerg-early":
        for f in sorted(inputs.glob("*.nc4")):
            for uid, t, v in imerg_unit_means(f, units):
                rows.append((uid, t, v, None))
    elif a.source == "chirps":
        for f in sorted(inputs.glob("*.tif")):
            d = date_from_name(f)
            with rasterio.open(f) as src:
                for uid, geom in units:
                    v = mean_in_unit(src, geom, src.nodata if src.nodata is not None else -9999)
                    if v is not None:
                        rows.append((uid, d, round(v, 2), None))

    header = [cols["unit_id"], cols["observed_at"], cols["value"]]
    if "scene_id" in cols:
        header.append(cols["scene_id"])
    out_file = out_dir / f"{a.source}.csv"
    with out_file.open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        for uid, t, v, scene in rows:
            line = [uid, t, v]
            if "scene_id" in cols:
                line.append(scene or "")
            w.writerow(line)
    print(f"{a.source}: {len(rows)} row(s) written to {out_file}")


if __name__ == "__main__":
    main()
