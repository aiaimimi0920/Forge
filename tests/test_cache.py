import io
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from runner import judge
from runner.__main__ import WarmCache, build_identity, work
from runner.calibration import inventory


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

    @patch.dict("os.environ", FORGE_DEPENDENCIES="{}")
    def test_python_check_is_claim_local_not_a_resident_build(self):
        image = "sha256:" + "a" * 64
        profiles = {"standard": image}
        source = dict(language="python", files={"main.py": "print(input())"}, params={"x": 42})
        sdk = {"helper.py": "x = 1"}
        self.problem["sdk"] = {"python": sdk}
        self.binary = ""
        key = dict(job="fixture", sourceHash="b" * 64)
        hint = dict(**key, environment=inventory(profiles)["environment"])
        task = dict(
            **key,
            problem=self.problem,
            source=source,
            stage="official",
            index=1,
            token="fixture",
            leaseSeconds=45,
            test=self.case,
            pythonChecked=hint,
        )
        cache = WarmCache()

        def invoke(op, data):
            if op == "claim":
                return task
            self.assertEqual(op, "result")
            self.assertEqual(data["report"]["status"], "ok")
            return {"state": "running"}

        with redirect_stdout(io.StringIO()):
            work(invoke, profiles, cache)
            self.assertEqual(len(self.builds), 0)
            self.assertEqual(cache, {})
            self.assertEqual(cache.header(), "")
            self.assertEqual(self.runs[-1]["params"], source["params"])
            self.assertEqual(self.runs[-1]["files"], {**source["files"], **sdk})
            del task["pythonChecked"]
            work(invoke, profiles, cache)
            self.assertEqual(len(self.builds), 1)
            self.assertEqual(self.runs[0], self.runs[1])

            def fallback(config=profiles, **changes):
                with patch.dict(task, {"pythonChecked": hint, **changes}):
                    before = len(self.builds), len(self.runs)
                    work(invoke, config, WarmCache())
                    self.assertEqual(
                        (len(self.builds), len(self.runs)), tuple(n + 1 for n in before)
                    )

            for invalid in [
                None,
                True,
                dict(hint, extra=True),
                dict(hint, job="other"),
                dict(hint, sourceHash="c" * 64),
                dict(hint, environment="d" * 64),
            ]:
                with self.subTest(invalid=invalid):
                    fallback(pythonChecked=invalid)
            fallback(leaseSeconds=90)
            fallback(stage="verify")
            fallback(stage="final")
            fallback(source=self.source)
            fallback(problem=dict(self.problem, policy="benchmark"))
            fallback({"standard": "sha256:" + "e" * 64})
            unpinned = {"standard": "image:latest"}
            fallback(
                unpinned, pythonChecked=dict(hint, environment=inventory(unpinned)["environment"])
            )

    @patch.dict("os.environ", FORGE_DEPENDENCIES="{}")
    def test_only_acknowledged_incomplete_jobs_label_real_resident_builds(self):
        cache = WarmCache()
        ids = [f"00000000-0000-4000-8000-{i:012d}" for i in range(9)]

        def invoke(op, payload):
            if op == "claim":
                return dict(
                    job=ids[i],
                    index=0,
                    token="fixture",
                    sourceHash=str(i),
                    stage="official",
                    source=self.source,
                    problem=self.problem,
                    test=self.case,
                )
            self.assertEqual(op, "result")
            if i == 6:
                raise TimeoutError()
            return {"state": "done" if i == 5 else "running"}

        with redirect_stdout(io.StringIO()), patch("time.monotonic", return_value=500) as clock:
            for i in range(6):
                work(invoke, {"standard": "image"}, cache)
            self.assertEqual(cache.header(), ":".join(ids[2:5]))
            i = 6
            with self.assertRaises(TimeoutError):
                work(invoke, {"standard": "image"}, cache)
            self.assertEqual(cache.header(), ":".join(ids[3:5]))
            i = 7
            with patch.object(judge, "CACHE_BYTES", 1):
                work(invoke, {"standard": "image"}, cache)
            self.assertEqual(cache.header(), ":".join(ids[3:5]))
            i = 8
            self.case = dict(input="wrong", expected="x")
            work(invoke, {"standard": "image"}, cache)
            self.assertEqual(cache.header(), ids[4])
            clock.return_value = 530
            self.assertEqual(cache.header(), "")
            self.assertEqual(len(cache), 4)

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

    @patch.dict("os.environ", FORGE_DEPENDENCIES="{}")
    def test_parameter_trials_reuse_only_the_build_and_replace_the_warm_label(self):
        image = "sha256:" + "a" * 64
        for language, name in [("python", "main.py"), ("cpp", "main.cpp"), ("rust", "main.rs")]:
            cache = WarmCache()
            self.builds.clear()
            self.runs.clear()
            self.binary = "" if language == "python" else "compiled"
            source = dict(language=language, files={name: "same files"})
            trials = [{}, {"seed": 1}, {"seed": 2}, {}]
            jobs = [f"00000000-0000-4000-8000-{i:012d}" for i in range(len(trials))]

            def call(op, data):
                if op == "claim":
                    return dict(
                        job=job,
                        index=0,
                        token="fixture",
                        leaseSeconds=45,
                        stage="dev" if i == 0 else "official",
                        sourceHash=str(trials[i].get("seed", 0)) * 64,
                        source=dict(source, params=trials[i]),
                        problem=dict(self.problem, memoryMB=128 + i),
                        test=self.case,
                    )
                self.assertEqual(op, "result")
                self.assertEqual(data["report"]["status"], "ok")
                self.assertEqual(cache.header(), "")
                return {"state": "done" if job == jobs[-1] else "running"}

            with self.subTest(language=language), redirect_stdout(io.StringIO()):
                for i, job in enumerate(jobs):
                    work(call, {"standard": image}, cache)
                    self.assertEqual(cache.header(), "" if job == jobs[-1] else job)
                self.assertEqual(len(self.builds), 1)
                self.assertEqual(len(cache), 1)
                self.assertEqual([r["params"] for r in self.runs], trials)
                self.assertEqual(self.memory[-4:], [128, 129, 130, 131])
                self.assertTrue(all(r["binary"] == self.binary for r in self.runs))
                self.assertEqual(next(iter(cache.values()))["params"], {})

    def test_parameter_identity_requires_pinned_standard_claim_and_matching_files(self):
        image = "sha256:" + "a" * 64
        source = dict(self.source, params={"seed": 1})
        task = dict(
            leaseSeconds=45, stage="dev", problem=self.problem, source=source, sourceHash="b" * 64
        )
        original = task["sourceHash"]
        built = build_identity(task, image)
        self.assertNotEqual(built, original)
        self.assertEqual(original, task["sourceHash"])
        defaults = dict(task, source=dict(source, params={}), sourceHash="c" * 64)
        self.assertEqual(build_identity(defaults, image), built)
        self.assertEqual(build_identity(task, "image:latest"), original)
        for change in [
            dict(stage="final"),
            dict(stage="verify"),
            dict(stage="experiment"),
            dict(leaseSeconds=90),
            dict(source=self.source),
            dict(source=dict(source, params=None)),
            dict(source=dict(source, params=[])),
            dict(sourceHash="invalid"),
            dict(problem=dict(self.problem, steps=2)),
            dict(problem=dict(self.problem, type="interactive")),
            dict(problem=dict(self.problem, profile="native")),
            dict(problem=dict(self.problem, policy="benchmark")),
        ]:
            other = dict(task, **change)
            self.assertEqual(build_identity(other, image), other["sourceHash"])
        for changed in [
            dict(source, language="rust"),
            dict(source, files={"main.cpp": "int main(){return 1;}"}),
            dict(source, files={**source["files"], "lib.h": "// extra"}),
        ]:
            self.assertNotEqual(build_identity(dict(task, source=changed), image), built)

    @patch.dict("os.environ", FORGE_DEPENDENCIES='{"extended":["cpp:lib@1"]}')
    def test_real_work_keys_and_fresh_limits(self):
        def invoke(op, payload):
            if op == "claim":
                return dict(
                    job="fixture",
                    index=0,
                    token="test",
                    sourceHash=source_hash,
                    problem=problem,
                    source=self.source,
                    test=self.case,
                )
            self.assertEqual(op, "result")
            self.assertEqual(payload["report"]["status"], "ok")

        with redirect_stdout(io.StringIO()):
            for image, source_hash, change in [
                ("first", "A", {}),
                ("first", "B", {}),
                ("first", "A", {"memoryMB": 128}),
                ("first", "A", {"profile": "another"}),
                ("second", "A", {}),
                ("first", "A", {"sdk": {"cpp": {"a.h": "int a;"}}}),
                ("first", "A", {"timeMs": 1200}),
                ("first", "A", {"profile": "extended", "dependencies": ["cpp:lib@1"]}),
            ]:
                problem = {**self.problem, **change}
                self.assertTrue(work(invoke, {problem["profile"]: image}, self.cache))
        self.assertEqual(len(self.builds), 7)
        self.assertEqual(len(self.runs), 8)
        self.assertEqual(self.runs[-2]["timeMs"], 1200)
        self.assertEqual(self.builds[-1]["libraries"], ["lib"])
        self.assertEqual(self.memory[2], 128)
