#!/usr/bin/env python3
"""NIRAPAD CMIP6 downscaling batch (architecture 8, JALVAYU-ANUMAN).

Turns CMIP6 daily maximum temperature runs into the cmip6_downscaled CSV that services/api/jalvayu.js reads.
Indicator: heat days per year (days with tasmax above a threshold). For each unit and each ensemble member the
change is the mean annual count in the projection period minus the mean annual count in the baseline period.
Across members the job writes the minimum, median and maximum change, in days per year.

  python pipelines/batch/downscale_cmip6.py --units units.geojson --inputs in/ --out out/ \
      --scenario SSP2-4.5 --period 2041-2060 --baseline 1995-2014 --threshold-c 40

Inputs: one NetCDF per ensemble member in in/, named <model>_<scenario>.nc, holding tasmax daily over the baseline
and the projection years. Time coordinate must be daily. Temperature may be Kelvin or Celsius (detected from values).
Units GeoJSON: a FeatureCollection whose features have properties.unit_id and a Point or Polygon geometry (the
centroid of a Polygon is used). The job writes files only. Its output must pass tools/scripts/check-batch-output.js.
Requires the versions in pipelines/batch/requirements.txt.
"""
import argparse
import csv
import hashlib
import json
import pathlib
import statistics
import sys
from datetime import datetime, timezone

import numpy as np
import xarray as xr
from shapely.geometry import shape

VERSION = "downscale-cmip6-v1"
COLUMNS = ["unit_id", "scenario", "period", "baseline", "variable", "threshold_c",
           "change_min", "change_median", "change_max", "ensemble_members"]


def sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_range(text: str):
    a, b = text.split("-")
    return int(a), int(b)


def load_units(path: pathlib.Path):
    gj = json.loads(path.read_text())
    out = []
    for feat in gj["features"]:
        uid = feat["properties"].get("unit_id")
        if not uid:
            sys.exit("every feature needs properties.unit_id")
        geom = shape(feat["geometry"])
        pt = geom if geom.geom_type == "Point" else geom.centroid
        out.append((str(uid), float(pt.x), float(pt.y)))
    if not out:
        sys.exit("units file has no features")
    return out


def heat_days_by_year(tasmax: xr.DataArray, threshold_c: float) -> xr.DataArray:
    values = tasmax.values
    if np.nanmax(values) > 200:  # Kelvin
        tasmax = tasmax - 273.15
    hot = (tasmax > threshold_c).astype("int32")
    return hot.groupby("time.year").sum("time")


def member_change(path: pathlib.Path, units, threshold_c, baseline, period):
    ds = xr.open_dataset(path)
    if "tasmax" not in ds:
        sys.exit(f"{path.name}: no tasmax variable")
    lat_name = "lat" if "lat" in ds.coords else "latitude"
    lon_name = "lon" if "lon" in ds.coords else "longitude"
    results = {}
    for uid, lon, lat in units:
        cell = ds["tasmax"].sel({lat_name: lat, lon_name: lon}, method="nearest")
        years = heat_days_by_year(cell, threshold_c)
        base = years.sel(year=slice(*baseline)).mean().item()
        proj = years.sel(year=slice(*period)).mean().item()
        if np.isnan(base) or np.isnan(proj):
            results[uid] = None
        else:
            results[uid] = proj - base
    ds.close()
    return results


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--units", required=True, type=pathlib.Path)
    ap.add_argument("--inputs", required=True, type=pathlib.Path)
    ap.add_argument("--out", required=True, type=pathlib.Path)
    ap.add_argument("--scenario", required=True)
    ap.add_argument("--period", required=True)
    ap.add_argument("--baseline", required=True)
    ap.add_argument("--threshold-c", type=float, default=40.0)
    args = ap.parse_args()

    period = parse_range(args.period)
    baseline = parse_range(args.baseline)
    units = load_units(args.units)
    members = sorted(p for p in args.inputs.glob(f"*_{args.scenario}.nc"))
    if not members:
        sys.exit(f"no member files named *_{args.scenario}.nc in {args.inputs}")

    per_unit = {uid: [] for uid, _, _ in units}
    manifest_inputs = []
    for m in members:
        manifest_inputs.append({"file": m.name, "sha256": sha256(m)})
        changes = member_change(m, units, args.threshold_c, baseline, period)
        for uid, val in changes.items():
            if val is not None:
                per_unit[uid].append(val)

    args.out.mkdir(parents=True, exist_ok=True)
    csv_path = args.out / "cmip6_downscaled.csv"
    with csv_path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        for uid, _, _ in units:
            vals = per_unit[uid]
            if not vals:
                continue  # no row: the unit reads as insufficient_data, never as zero change
            w.writerow({
                "unit_id": uid,
                "scenario": args.scenario,
                "period": args.period,
                "baseline": args.baseline,
                "variable": "tasmax",
                "threshold_c": args.threshold_c,
                "change_min": round(min(vals), 2),
                "change_median": round(statistics.median(vals), 2),
                "change_max": round(max(vals), 2),
                "ensemble_members": len(vals),
            })

    manifest = {
        "job": VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "scenario": args.scenario, "period": args.period, "baseline": args.baseline,
        "threshold_c": args.threshold_c, "members": manifest_inputs,
        "units": len(units),
        "units_with_rows": sum(1 for v in per_unit.values() if v),
        "output": csv_path.name,
        "output_sha256": sha256(csv_path),
    }
    (args.out / "cmip6_downscaled.manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"wrote {csv_path} ({manifest['units_with_rows']} of {len(units)} units)")


if __name__ == "__main__":
    main()
