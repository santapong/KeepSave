"""Print only advisory IDs and counts. Never print matched text or secrets."""

import argparse
import json
from pathlib import Path
import re
import sys


def summary(file, image_id=None):
    runs = json.loads(Path(file).read_text())["runs"]
    if not isinstance(runs, list) or len(runs) != 1:
        raise ValueError("expected one SARIF run per image")
    run = runs[0]
    if run["tool"]["driver"]["name"] != "Trivy" or not isinstance(run["results"], list):
        raise ValueError("incomplete Trivy report")
    if image_id is not None:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id) or run["properties"]["imageID"] != image_id:
            raise ValueError("scan does not match the image built for this job")
    results = run["results"]
    ids = set()
    for result in results:
        rule = result["ruleId"]
        if not isinstance(rule, str) or not rule:
            raise ValueError("missing rule ID")
        ids.update(re.findall(r"\b(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9-]{14})\b", rule))
    return len(results), sorted(ids)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", choices=["backend", "frontend"])
    parser.add_argument("--directory", type=Path, default=Path("."))
    parser.add_argument("--image-id")
    args = parser.parse_args()
    selected = args.image
    if bool(selected) != (args.image_id is not None):
        parser.error("supply --image and --image-id together")
    failed = False
    for name in ([selected] if selected else ["backend", "frontend"]):
        try:
            count, advisories = summary(args.directory / f"trivy-{name}.sarif", args.image_id)
            print(f"{name} image: {count} SARIF results, {len(advisories)} distinct CVE/GHSA IDs")
            print(" ".join(advisories))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            print(f"::error::Missing or malformed {name} image report")
            failed = True
    sys.exit(int(failed))
