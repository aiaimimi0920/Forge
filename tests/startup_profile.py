"""Process-local cold-start experiment. Never installed with a runner."""

import os
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import copy_context
from unittest.mock import patch

from runner import io_profile, sandbox
from runner.io_profile import delta, disk_for


def counters(disk):
    return io_profile.counters(disk) if disk is not None else {}


@contextmanager
def profile(disk, overlap):
    """Instrument the synthetic sequential Python batch, not production jobs."""
    rows = []
    pending = None
    origin = time.monotonic()

    def stamp():
        return round((time.monotonic() - origin) * 1000)

    def drain():
        nonlocal pending
        if pending is not None:
            future, pending = pending, None
            future.result()

    class Measured(sandbox.Sandbox):
        def __init__(self, image, request, memory, seconds):
            self.row = {"mode": request["mode"], "launch": stamp()}
            rows.append(self.row)
            self.initial = counters(disk)
            self.passed = False
            super().__init__(image, request, memory, seconds)

        def send(self, request):
            self.row.update(ready=stamp(), startup=delta(self.initial, counters(disk)))
            drain()  # Never send data while the build is still being reaped.
            self._remaining()
            self.row["sent"] = stamp()
            super().send(request)

        def receive(self):
            result = super().receive()
            self.passed = self.mode == "build" and result.get("ok") is True
            return result

        def close(self):
            self.row["closing"] = stamp()
            try:
                before = counters(disk)
            finally:
                super().close()
            self.row.update(closed=stamp(), cleanup=delta(before, counters(disk)))
            if "startup" not in self.row:
                self.row["startup"] = delta(self.initial, before)

        def __exit__(self, exc, *args):
            nonlocal pending
            if overlap and exc is None and self.passed:
                pending = pool.submit(copy_context().run, self.close)
            else:
                self.close()

    with ThreadPoolExecutor(max_workers=1) as pool, patch.object(sandbox, "Sandbox", Measured):
        try:
            yield rows
        finally:
            drain()


def run_batch(tasks, work, call, image, cache, probe, overlap):
    disk = None
    if os.name != "nt":
        disk = disk_for(probe("info", "--format", "{{.DockerRootDir}}"))
    with profile(disk, overlap) as rows:
        before = counters(disk)
        start = time.monotonic()
        for _ in tasks:
            if not work(call, {"standard": image}, cache):
                raise RuntimeError("missing claim")
    elapsed = round((time.monotonic() - start) * 1000)
    return dict(phases=rows, disk=delta(before, counters(disk)), elapsed=elapsed)
