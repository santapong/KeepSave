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


def combine(directory):
    """Preserve the develop branch's Trivy comparison across both images."""
    # GitHub accepts a single run of the same tool per category. Preserve every
    # result, including duplicates across images, and rebase local rule indices.
    reports = [json.loads((directory / f"trivy-{name}.sarif").read_text())
               for name in ("backend", "frontend")]
    output = reports[0]
    target = output["runs"][0]
    driver = target["tool"]["driver"]
    results, rules, images = [], [], []
    index = {}
    for report in reports:
        if report["version"] != "2.1.0" or len(report["runs"]) != 1:
            raise ValueError("expected a single SARIF 2.1.0 run")
        run = report["runs"][0]
        source = run["tool"]["driver"]
        if source["name"] != "Trivy" or source["version"] != driver["version"]:
            raise ValueError("unexpected scanner or version")
        images.append(run["properties"])
        for rule in source["rules"]:
            if rule["id"] not in index:
                index[rule["id"]] = len(rules)
                rules.append(rule)
        for result in run["results"]:
            rule_id = result["ruleId"]
            position = result["ruleIndex"]
            if (type(position) is not int or not 0 <= position < len(source["rules"])
                    or source["rules"][position]["id"] != rule_id):
                raise ValueError("inconsistent rule reference")
            results.append({**result, "ruleIndex": index[rule_id]})
    target["properties"] = {"images": images}
    target["results"] = results
    driver["rules"] = rules
    with (directory / "trivy.sarif").open("x") as dest:
        json.dump(output, dest)
    return len(results)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", choices=["backend", "frontend"])
    parser.add_argument("--directory", type=Path, default=Path("."))
    parser.add_argument("--image-id")
    parser.add_argument("--combine", action="store_true")
    args = parser.parse_args()
    if args.combine:
        if args.image or args.image_id is not None:
            parser.error("combine requires both previously checked reports")
        try:
            total = combine(args.directory)
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
            sys.exit("Failed to combine the two Trivy reports")
        print(f"Combined image comparison includes {total} results")
        sys.exit(0)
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
