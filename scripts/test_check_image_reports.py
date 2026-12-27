import json
import tempfile
import unittest
from pathlib import Path

from check_image_reports import summary


class ImageReportTests(unittest.TestCase):
    def summarize(self, runs):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory, "image.sarif")
            file.write_text(json.dumps({"runs": runs}))
            return summary(file)

    def test_clean_and_sensitive_reports(self):
        run = {"tool": {"driver": {"name": "Trivy"}}, "results": []}
        self.assertEqual(self.summarize([run]), (0, []))
        run["results"] = [
            {"ruleId": "CVE-2026-10000"},
            {"ruleId": "package/CVE-2026-10000"},
            {"ruleId": "GHSA-1234-5678-abcd"},
            {"ruleId": "credential-rule", "message": {"text": "do not print"}},
        ]
        self.assertEqual(self.summarize([run]), (4, ["CVE-2026-10000", "GHSA-1234-5678-abcd"]))

    def test_rejects_partial_or_unrelated_reports(self):
        tool = {"driver": {"name": "Trivy"}}
        for runs in ([], [{}], [{"tool": tool}], [{"tool": tool, "results": {}}],
                     [{"tool": tool, "results": [{}]}], [{"tool": tool, "results": None}],
                     [{"tool": {"driver": {"name": "not Trivy"}}, "results": []}]):
            with self.subTest(runs=runs), self.assertRaises((ValueError, KeyError)):
                self.summarize(runs)


if __name__ == "__main__":
    unittest.main()
