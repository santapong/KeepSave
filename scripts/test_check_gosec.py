import unittest

from pathlib import Path
from check_gosec import check, map_locations


class GosecReportTests(unittest.TestCase):
    def setUp(self):
        self.data = {"Golang errors": {}, "Stats": {"files": 2, "lines": 10, "found": 0}, "Issues": None}
        self.run = {"tool": {"driver": {"name": "gosec"}}, "results": []}
        self.sarif = {"runs": [self.run]}

    def test_complete_and_advisory(self):
        self.assertEqual(check(self.data, "", self.sarif), (2, 0))
        self.data["Issues"] = [{}]
        self.data["Stats"]["found"] = 1
        self.run["results"] = [{}]
        self.assertEqual(check(self.data, "", self.sarif), (2, 1))

    def test_repository_paths(self):
        module = Path(__file__).resolve().parents[1] / "backend"
        artifact = {"uri": "cmd/server/main.go"}
        self.run["results"] = [{"locations": [{"physicalLocation": {"artifactLocation": artifact}}]}]
        map_locations(self.sarif, module)
        self.assertEqual(artifact["uri"], "backend/cmd/server/main.go")
        artifact["uri"] = "../README.md"
        with self.assertRaises(ValueError):
            map_locations(self.sarif, module)

    def test_refuses_partial_analysis(self):
        for message in ("Panic when running SSA analyser", "Panic when running SSA analyzer",
                        "Error building the SSA representation of the package fixture"):
            with self.subTest(message=message), self.assertRaises(ValueError):
                check(self.data, message, self.sarif)
        for found in (False, -1, "0", 1):
            stats = {**self.data["Stats"], "found": found}
            with self.subTest(found=found), self.assertRaises(ValueError):
                check({**self.data, "Stats": stats}, "", self.sarif)
        for change in ({"Stats": {"files": True, "lines": 1}}, {"Issues": {}},
                       {"Golang errors": {"fixture": ["failed"]}},
                       {"Stats": {"files": 0, "lines": 0}}, {"Issues": [{}]}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check({**self.data, **change}, "", self.sarif)
        with self.assertRaises(ValueError):
            check(self.data, "", {"runs": []})
        with self.assertRaises(ValueError):
            check(self.data, "", {"runs": [{**self.run, "results": {}}]})


if __name__ == "__main__":
    unittest.main()
