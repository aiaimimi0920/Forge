import unittest

from examples.extra import CATALOG
from evaluator.judge import Failure, verdict


class Catalog(unittest.TestCase):
    def test_all_types_and_seeds(self):
        types = set()
        for generate, base, better, wrong in CATALOG:
            a, b = generate(1), generate(2)
            self.assertEqual(a, generate(1))
            self.assertEqual(a["cases"][:2], b["cases"][:2])
            self.assertNotEqual(a["cases"][2:], b["cases"][2:])
            self.assertEqual(
                [c["tier"] for c in a["cases"]], ["sample", "dev", "official", "final", "general"]
            )
            for src in [base, better, wrong]:
                compile(src["files"]["main.py"], "candidate", "exec")
            if "checker" in a:
                compile(a["checker"], "checker", "exec")
            types.add(a["type"])
        self.assertEqual(len(types), 8)

    def test_invalid_checker_fails_closed(self):
        for value in [
            None,
            {},
            {"valid": 1},
            {"valid": False},
            {"valid": True, "score": float("nan")},
            {"valid": True, "metrics": {"time": "1"}},
        ]:
            with self.assertRaises(Failure):
                verdict(value)
