#!/usr/bin/env bash
# The self-hosted API image contains Go. Scan the separate Rust resolver inputs
# even if a previous image check failed, and reject empty scanner output.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/rust"
cp "$root"/backend-rust/Cargo.{toml,lock} "$work/rust/"
status=0
trivy fs --no-progress --skip-version-check --offline-scan --scanners vuln \
  --list-all-pkgs --include-dev-deps --format json --output "$work/report.json" \
  --severity MEDIUM,HIGH,CRITICAL --exit-code 1 "$work/rust" || status=$?
python3 -B - "$work/rust/Cargo.lock" "$work/report.json" <<'PY'
from collections import Counter
import json
from pathlib import Path
import re
import sys
import tomllib

lock = tomllib.loads(Path(sys.argv[1]).read_text())
report = json.loads(Path(sys.argv[2]).read_text())
expected = Counter((pkg["name"], pkg["version"]) for pkg in lock["package"])
packages = Counter((pkg["Name"], pkg["Version"]) for run in report["Results"]
                   if run["Type"] == "cargo" for pkg in run["Packages"])
if not expected or packages != expected:
    sys.exit("Incomplete Rust dependency scan or different locked versions")
print(f"Rust dependency scan verified {sum(expected.values())} packages")
findings = [v["VulnerabilityID"] for row in report["Results"] for v in row.get("Vulnerabilities", [])]
for advisory in sorted(set(findings)):
    if re.fullmatch(r"(?:CVE-\d+-\d+|GHSA-[a-z0-9-]+|RUSTSEC-\d+-\d+)", advisory):
        print(advisory)
if findings:
    sys.exit("Rust dependency scan requires review")
PY
exit "$status"
