"""Print only advisory IDs and counts. Never print matched text or secrets."""

import json
from pathlib import Path
import re
import sys


def summary(file):
    runs = json.loads(Path(file).read_text())["runs"]
    if not isinstance(runs, list) or len(runs) != 1:
        raise ValueError("expected one SARIF run per image")
    run = runs[0]
    if run["tool"]["driver"]["name"] != "Trivy" or not isinstance(run["results"], list):
        raise ValueError("incomplete Trivy report")
    results = run["results"]
    ids = set()
    for result in results:
        rule = result["ruleId"]
        if not isinstance(rule, str) or not rule:
            raise ValueError("missing rule ID")
        ids.update(re.findall(r"\b(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9-]{14})\b", rule))
    return len(results), sorted(ids)


if __name__ == "__main__":
    failed = False
    for name in ("backend", "frontend"):
        try:
            count, advisories = summary(f"trivy-{name}.sarif")
            print(f"{name} image: {count} SARIF results, {len(advisories)} distinct CVE/GHSA IDs")
            print(" ".join(advisories))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            print(f"::error::Missing or malformed {name} image report")
            failed = True
    sys.exit(int(failed))
