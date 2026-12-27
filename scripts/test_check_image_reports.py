import json
import tempfile
import unittest
from pathlib import Path

from check_image_reports import summary


class ImageReportTests(unittest.TestCase):
    def summarize(self, runs, image_id=None):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory, "image.sarif")
            file.write_text(json.dumps({"runs": runs}))
            return summary(file, image_id)

    def test_report_is_for_the_exact_built_image(self):
        image_id = "sha256:" + "a" * 64
        run = {"tool": {"driver": {"name": "Trivy"}}, "results": [], "properties": {"imageID": image_id}}
        self.assertEqual(self.summarize([run], image_id), (0, []))
        for other in ("", "sha256:" + "b" * 64):
            with self.assertRaises(ValueError):
                self.summarize([run], other)
        del run["properties"]
        with self.assertRaises(KeyError):
            self.summarize([run], image_id)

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
