import csv
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from io import BytesIO

from submit_csv import MAX_REQUEST_BYTES, PipelineError, submit_csv


class _Response:
    def __init__(self, value: dict[str, object]) -> None:
        self.payload = json.dumps(value).encode("utf-8")

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def read(self, *_: object) -> bytes:
        return self.payload


class SubmitCsvTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.csv_path = Path(self.directory.name) / "rows.csv"
        self.version_id = str(uuid.uuid4())
        self.token = "pipeline-test-token-with-at-least-32-bytes"

    def tearDown(self) -> None:
        self.directory.cleanup()

    def write_csv(self, rows: list[list[str]]) -> None:
        with self.csv_path.open("w", encoding="utf-8", newline="") as output:
            writer = csv.writer(output)
            writer.writerow(["unit", "value"])
            writer.writerows(rows)

    @patch("submit_csv.urllib.request.urlopen")
    def test_submits_object_rows_and_requires_quarantine_response(self, urlopen: object) -> None:
        self.write_csv([["unit-01", "12.5"], ["unit-02", "8"]])
        urlopen.return_value = _Response({"staged": 2, "quarantined": True})

        staged = submit_csv(
            origin="https://api.example.test",
            source_id="monthly-rainfall",
            version_id=self.version_id,
            csv_path=self.csv_path,
            token=self.token,
        )

        self.assertEqual(staged, 2)
        request = urlopen.call_args.args[0]
        self.assertEqual(request.method, "POST")
        self.assertEqual(
            json.loads(request.data),
            {
                "rows": [
                    {"row_number": 1, "payload": {"unit": "unit-01", "value": "12.5"}},
                    {"row_number": 2, "payload": {"unit": "unit-02", "value": "8"}},
                ]
            },
        )
        self.assertEqual(request.get_header("Authorization"), f"Bearer {self.token}")

    def test_refuses_plain_http_outside_loopback(self) -> None:
        self.write_csv([["unit-01", "12.5"]])
        with self.assertRaises(PipelineError):
            submit_csv(
                origin="http://api.example.test",
                source_id="monthly-rainfall",
                version_id=self.version_id,
                csv_path=self.csv_path,
                token=self.token,
            )

    def test_rejects_empty_csv_and_oversized_single_rows(self) -> None:
        self.write_csv([])
        with self.assertRaisesRegex(PipelineError, "no data rows"):
            submit_csv(
                origin="https://api.example.test",
                source_id="monthly-rainfall",
                version_id=self.version_id,
                csv_path=self.csv_path,
                token=self.token,
            )

        self.write_csv([["x" * MAX_REQUEST_BYTES, "value"]])
        with self.assertRaisesRegex(PipelineError, "exceeds the batch request limit"):
            submit_csv(
                origin="https://api.example.test",
                source_id="monthly-rainfall",
                version_id=self.version_id,
                csv_path=self.csv_path,
                token=self.token,
            )

    @patch("submit_csv.urllib.request.urlopen")
    def test_reports_api_failures_without_treating_them_as_success(self, urlopen: object) -> None:
        self.write_csv([["unit-01", "12.5"]])
        urlopen.side_effect = HTTPError(
            "https://api.example.test", 409, "Conflict", {}, BytesIO(b'{"code":"duplicate"}')
        )
        with self.assertRaisesRegex(PipelineError, "HTTP 409"):
            submit_csv(
                origin="https://api.example.test",
                source_id="monthly-rainfall",
                version_id=self.version_id,
                csv_path=self.csv_path,
                token=self.token,
            )
        urlopen.side_effect = URLError("offline")
        with self.assertRaisesRegex(PipelineError, "request failed"):
            submit_csv(
                origin="https://api.example.test",
                source_id="monthly-rainfall",
                version_id=self.version_id,
                csv_path=self.csv_path,
                token=self.token,
            )


if __name__ == "__main__":
    unittest.main()