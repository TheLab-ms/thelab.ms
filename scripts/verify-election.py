#!/usr/bin/env python3
"""Verify TheLab election CSV attestations without looking up member records."""

import argparse
import calendar
import csv
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit
from zoneinfo import ZoneInfo


URL_COLUMN = "Copy unique URL from thelab.ms/me (discord oauth)"
REQUIRED_PARAMS = {"member", "since", "last_visit", "expires", "sig"}
CENTRAL = ZoneInfo("America/Chicago")


def vote_time(value: str) -> datetime:
    # Google Forms exports the central timezone as a trailing CST/CDT label.
    match = re.fullmatch(r"(.+) (?:CST|CDT)", value.strip())
    if not match:
        raise ValueError(f"unrecognized submission timestamp: {value!r}")
    return datetime.strptime(match.group(1), "%Y/%m/%d %I:%M:%S %p").replace(tzinfo=CENTRAL)


def subtract_months(value: datetime, months: int) -> datetime:
    month_index = value.year * 12 + value.month - 1 - months
    year, month_index = divmod(month_index, 12)
    month = month_index + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return value.replace(year=year, month=month, day=day)


def attested_fields(value: str) -> tuple[dict[str, str], str | None]:
    try:
        parts = urlsplit(value)
        pairs = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True)
        valid_target = (
            parts.scheme.lower() == "https"
            and parts.hostname is not None
            and parts.hostname.lower() == "thelab.ms"
            and parts.port in (None, 443)
            and parts.username is None
            and parts.password is None
            and parts.path == "/me"
            and not parts.fragment
        )
    except ValueError:
        return {}, "malformed attestation URL"
    if not valid_target:
        return {}, "URL must be https://thelab.ms/me with no fragment"
    if len(pairs) != len(REQUIRED_PARAMS) or {key for key, _ in pairs} != REQUIRED_PARAMS:
        return {}, "URL must contain exactly one of each attestation parameter"
    return dict(pairs), None


def verify_with_curl(url: str) -> tuple[bool, str]:
    result = subprocess.run(
        [
            "curl",
            "--silent",
            "--show-error",
            "--fail-with-body",
            "--max-time",
            "20",
            "--write-out",
            "\n%{http_code}",
            "--",
            url,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    body, _, status = result.stdout.rpartition("\n")
    if result.returncode != 0 or status != "200":
        detail = f"HTTP {status or 'unknown'}"
        if result.stderr.strip():
            detail += f" ({result.stderr.strip()})"
        return False, detail
    if '<p role="status">OK</p>' not in body:
        return False, "response did not contain the attestation OK status"
    return True, "attestation OK"


def date_checks(fields: dict[str, str], submitted: datetime) -> list[str]:
    failures = []
    try:
        joined = datetime.fromisoformat(fields["since"])
        if joined.tzinfo is None:
            raise ValueError
        if joined > subtract_months(submitted, 6):
            failures.append("membership began less than six months before submission")
    except ValueError:
        failures.append("invalid attested join timestamp")

    try:
        if fields["last_visit"] == "never":
            failures.append("no qualifying member visit is attested")
            return failures
        visited = datetime.fromisoformat(fields["last_visit"])
        if visited.tzinfo is None:
            raise ValueError
        if not subtract_months(submitted, 12) <= visited <= submitted:
            failures.append("last visit was not within the year before submission")
    except ValueError:
        failures.append("invalid attested last-visit timestamp")
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv_file", type=Path, help="Google Forms election results CSV")
    args = parser.parse_args()

    passed = 0
    total = 0
    try:
        with args.csv_file.open(encoding="utf-8-sig", newline="") as source:
            rows = csv.DictReader(source)
            if not rows.fieldnames or "Timestamp" not in rows.fieldnames or URL_COLUMN not in rows.fieldnames:
                raise ValueError(f"CSV must include 'Timestamp' and {URL_COLUMN!r} columns")
            for line, row in enumerate(rows, start=2):
                if not any(value and value.strip() for value in row.values() if isinstance(value, str)):
                    continue
                total += 1
                problems: list[str] = []
                fields, url_error = attested_fields(row.get(URL_COLUMN) or "")
                if url_error:
                    problems.append(url_error)
                else:
                    verified, detail = verify_with_curl(row[URL_COLUMN])
                    if not verified:
                        problems.append(detail)
                    try:
                        submitted = vote_time(row.get("Timestamp") or "")
                        problems.extend(date_checks(fields, submitted))
                    except ValueError as error:
                        problems.append(str(error))

                if problems:
                    print(f"Line {line}: FAIL — {'; '.join(problems)}")
                else:
                    passed += 1
                    print(f"Line {line}: PASS — attestation valid; join and visit dates eligible")
    except (OSError, csv.Error, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2

    if total == 0:
        print("Error: CSV contains no election rows", file=sys.stderr)
        return 2
    print(f"\nElection verification: {passed}/{total} rows passed")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
