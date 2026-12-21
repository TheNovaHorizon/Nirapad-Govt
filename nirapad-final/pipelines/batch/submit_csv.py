#!/usr/bin/env python3
"""Submit CSV records to the quarantined NIRAPAD ingestion API."""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Iterator

MAX_ROWS_PER_BATCH = 1_000
MAX_REQUEST_BYTES = 4 * 1024 * 1024
TOKEN_ENV = "NIRAPAD_PIPELINE_BEARER_TOKEN"


class PipelineError(Exception):
    """A validation or API error safe to display to the operator."""


def _validate_origin(origin: str) -> str:
    parsed = urllib.parse.urlsplit(origin)
    if (
        parsed.scheme not in {"https", "http"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in {"", "/"}
        or (parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1"})
    ):
        raise PipelineError("API origin must be HTTPS (HTTP is limited to loopback)")
    return origin.rstrip("/")


def _read_batches(path: Path) -> Iterator[list[dict[str, object]]]:
    previous_field_limit = csv.field_size_limit()
    try:
        csv.field_size_limit(MAX_REQUEST_BYTES)
        with path.open("r", encoding="utf-8-sig", newline="") as source:
            reader = csv.DictReader(source)
            if not reader.fieldnames or any(not name or not name.strip() for name in reader.fieldnames):
                raise PipelineError("CSV must have non-empty column headers")
            if len(set(reader.fieldnames)) != len(reader.fieldnames):
                raise PipelineError("CSV column headers must be unique")

            batch: list[dict[str, object]] = []
            row_number = 0
            for raw_row in reader:
                row_number += 1
                if None in raw_row or any(value is None for value in raw_row.values()):
                    raise PipelineError(f"CSV row {row_number} has a different number of columns")
                row = {
                    "row_number": row_number,
                    "payload": {key: value for key, value in raw_row.items()},
                }
                row_size = len(
                    json.dumps([row], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                )
                if row_size > MAX_REQUEST_BYTES:
                    raise PipelineError(f"CSV row {row_number} exceeds the batch request limit")
                candidate = [*batch, row]
                encoded = json.dumps(candidate, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                if len(candidate) > MAX_ROWS_PER_BATCH or len(encoded) > MAX_REQUEST_BYTES:
                    yield batch
                    batch = [row]
                else:
                    batch = candidate
            if batch:
                yield batch
    except OSError as error:
        raise PipelineError("CSV input could not be read") from error
    except csv.Error as error:
        raise PipelineError("CSV field exceeds the batch request limit") from error
    finally:
        csv.field_size_limit(previous_field_limit)


def submit_csv(
    *,
    origin: str,
    source_id: str,
    version_id: str,
    csv_path: Path,
    token: str,
    timeout_seconds: float = 30,
) -> int:
    api_origin = _validate_origin(origin)
    if not token or len(token.encode("utf-8")) < 32:
        raise PipelineError("pipeline token must contain at least 32 bytes")
    try:
        version_id = str(uuid.UUID(version_id))
    except ValueError as error:
        raise PipelineError("version id must be a UUID") from error
    if not source_id or len(source_id) > 200:
        raise PipelineError("source id is invalid")
    if not csv_path.is_file():
        raise PipelineError("CSV input file does not exist")

    url = (
        f"{api_origin}/api/ingestion/sources/{urllib.parse.quote(source_id, safe='')}"
        f"/versions/{version_id}/batch"
    )
    staged = 0
    batches_sent = 0
    for rows in _read_batches(csv_path):
        body = json.dumps({"rows": rows}, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=body,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
                result = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            detail = error.read(4096).decode("utf-8", errors="replace")
            raise PipelineError(f"ingestion API returned HTTP {error.code}: {detail}") from error
        except urllib.error.URLError as error:
            raise PipelineError(f"ingestion API request failed: {error.reason}") from error
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise PipelineError("ingestion API returned an invalid response") from error
        if (
            not isinstance(result, dict)
            or result.get("staged") != len(rows)
            or result.get("quarantined") is not True
        ):
            raise PipelineError("ingestion API returned an unexpected batch result")
        staged += len(rows)
        batches_sent += 1
    if batches_sent == 0:
        raise PipelineError("CSV contains no data rows")
    return staged


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-origin", required=True)
    parser.add_argument("--source-id", required=True)
    parser.add_argument("--version-id", required=True)
    parser.add_argument("--csv", required=True, type=Path)
    args = parser.parse_args()

    token = os.environ.get(TOKEN_ENV, "")
    try:
        staged = submit_csv(
            origin=args.api_origin,
            source_id=args.source_id,
            version_id=args.version_id,
            csv_path=args.csv,
            token=token,
        )
    except PipelineError as error:
        print(f"pipeline submission failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps({"staged": staged, "quarantined": True}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())