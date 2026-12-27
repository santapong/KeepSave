"""Check scan completion without echoing source snippets or suppression data."""

import json
from pathlib import Path
import re
import sys


def check(report, log, sarif):
    # gosec recovers some SSA panics internally, even with a zero exit code.
    if re.search(r"panic when running|^panic:|fatal error:|failed to build SSA|error building the SSA", log, re.I | re.M):
        raise ValueError("gosec reported an analyzer failure")
    if report["Golang errors"]:
        raise ValueError("gosec encountered Go package errors")
    files = report["Stats"]["files"]
    lines = report["Stats"]["lines"]
    if type(files) is not int or type(lines) is not int or files < 1 or lines < 1:
        raise ValueError("gosec did not scan source files")
    issues = report["Issues"] if report["Issues"] is not None else []
    if not isinstance(issues, list) or not all(isinstance(item, dict) for item in issues):
        raise ValueError("invalid gosec issue list")
    runs = sarif["runs"]
    if not isinstance(runs, list) or not runs or any(run["tool"]["driver"]["name"].lower() != "gosec" for run in runs):
        raise ValueError("gosec SARIF report missing")
    if not all(isinstance(run["results"], list) for run in runs):
        raise ValueError("invalid SARIF result list")
    results = sum(len(run["results"]) for run in runs)
    found = report["Stats"]["found"]
    if type(found) is not int or found < 0 or found != len(issues) or results != found:
        raise ValueError("gosec statistics and JSON or SARIF counts disagree")
    return files, results


def map_locations(sarif, module):
    # gosec reports relative to its invocation directory. GitHub resolves
    # paths against the repository root, one level above the Go module.
    for run in sarif["runs"]:
        for result in run["results"]:
            for location in result["locations"]:
                artifact = location["physicalLocation"]["artifactLocation"]
                path = (module / artifact["uri"]).resolve()
                if not path.is_relative_to(module) or not path.is_file():
                    raise ValueError("unresolved source location")
                artifact["uri"] = path.relative_to(module.parent).as_posix()


if __name__ == "__main__":
    try:
        summary, diagnostics, results = map(Path, sys.argv[1:])
        report = json.loads(results.read_text())
        count, findings = check(json.loads(summary.read_text()), diagnostics.read_text(), report)
        map_locations(report, Path(__file__).resolve().parents[1] / "backend")
        results.write_text(json.dumps(report) + "\n")
    except (ValueError, OSError, AttributeError, KeyError, TypeError) as error:
        sys.exit(f"Incomplete gosec analysis ({type(error).__name__}). Check analyzer and report integrity.")
    print(f"gosec scanned {count} files and reported {findings} advisory findings.")
