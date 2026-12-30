import unittest
from unittest.mock import patch

from evaluator import judge


class BuildCacheTests(unittest.TestCase):
    def setUp(self):
        self.cache = {}
        self.problem = dict(type="standard", profile="standard", timeMs=3000)
        self.source = dict(language="cpp", files={"main.cpp": "int main(){}"})
        self.case = dict(input="x", expected="x")
        self.builds = []
        self.runs = []
        self.memory = []
        self.binary = "compiled"

        def run(image, request, memory, seconds):
            if request["mode"] == "build":
                self.builds.append(request)
                return dict(ok=True, binary=self.binary)
            self.runs.append(request)
            self.memory.append(memory)
            return dict(output=request["input"], ms=1, cpu=1, memory=1)

        stub = patch.object(judge, "run", side_effect=run)
        stub.start()
        self.addCleanup(stub.stop)

    def point(self, key):
        return judge.evaluate(self.problem, self.case, self.source, "image", self.cache, key)

    def test_lru_refreshes_and_runs_every_case(self):
        for key in "abcdae":
            self.assertEqual(self.point(key)["status"], "ok")
        self.assertEqual(list(self.cache), list("cdae"))
        self.case = dict(input="new", expected="x")
        self.assertEqual(self.point("a")["status"], "wrong")
        self.assertEqual(len(self.builds), 5)
        self.assertEqual(len(self.runs), 7)
        self.assertEqual(self.runs[-1]["input"], "new")
        self.assertEqual(self.point("b")["status"], "wrong")
        self.assertEqual(len(self.builds), 6)

    def test_failed_build_and_missing_key_never_insert_or_evict(self):
        self.point("a")
        with patch.object(judge, "run", return_value=dict(ok=False, error="invalid")):
            self.assertEqual(self.point("b")["status"], "compile")
        self.assertEqual(list(self.cache), ["a"])
        for key in (None, None, "b", "a"):
            self.assertEqual(self.point(key)["status"], "ok")
        self.assertEqual(len(self.builds), 4)
        self.assertEqual(list(self.cache), ["b", "a"])

    def test_payload_budget_and_oversized_bypass(self):
        self.point("a")
        size = judge.cache_size("a", self.cache["a"])
        with patch.object(judge, "CACHE_BYTES", 2 * size):
            self.point("b")
            self.assertEqual(list(self.cache), ["a", "b"])
            self.point("c")
            self.assertEqual(list(self.cache), ["b", "c"])
            self.assertEqual(self.point("k" * 1000)["status"], "ok")
            self.source = dict(language="python", files={"main.py": "文" * 1000})
            self.assertEqual(self.point("d")["status"], "ok")
            self.assertEqual(list(self.cache), ["b", "c"])
            self.assertEqual(len(self.runs), 5)

    def test_binary_can_evict_multiple_entries_but_not_if_oversized(self):
        self.point("a")
        size = judge.cache_size("a", self.cache["a"])
        with patch.object(judge, "CACHE_BYTES", 3 * size):
            self.point("b")
            self.point("c")
            self.binary += "x" * size
            self.assertEqual(self.point("d")["status"], "ok")
            self.assertEqual(list(self.cache), ["c", "d"])
            self.binary += "y" * (size + 1)
            for _ in range(2):
                self.assertEqual(self.point("e")["status"], "ok")
                self.assertEqual(self.runs[-1]["binary"], self.binary)
            self.assertEqual(list(self.cache), ["c", "d"])
            self.assertEqual(len(self.builds), 6)
