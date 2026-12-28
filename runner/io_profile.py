"""Read-only, opt-in Linux disk and host pressure diagnostics for --check."""

import os
import re
import time
from pathlib import Path


def disk_for(root):
    if not root.startswith("/") or "\n" in root:
        raise ValueError("invalid Docker root")
    device = os.stat(root).st_dev
    path = Path(f"/sys/dev/block/{os.major(device)}:{os.minor(device)}").resolve(strict=True)
    # Partition stats omit flushes. Read the parent block device, not an
    # assumed /dev/sda. Do not report the host path or device name.
    if (path / "partition").exists():
        path = path.parent
    return path / "stat"


def parse(block, pressure):
    # Linux block/stat fields are one-based; field 9 is a gauge, not a counter.
    fields = block.split()
    if len(fields) < 17 or not all(v.isascii() and v.isdigit() for v in fields):
        raise ValueError("invalid block counters")
    totals = {}
    for line in pressure.splitlines():
        match = re.fullmatch(r"(some|full) .* total=([0-9]+)", line)
        if not match or match[1] in totals:
            raise ValueError("invalid I/O pressure counters")
        totals[match[1]] = int(match[2])
    if totals.keys() != {"some", "full"}:
        raise ValueError("missing I/O pressure counters")
    return dict(
        reads=int(fields[0]),
        writes=int(fields[4]),
        busyMs=int(fields[9]),
        flushes=int(fields[15]),
        flushMs=int(fields[16]),
        someUs=totals["some"],
        fullUs=totals["full"],
    )


def counters(disk):
    return parse(
        disk.read_text(encoding="ascii"), Path("/proc/pressure/io").read_text(encoding="ascii")
    )


def delta(before, after):
    values = {key: after[key] - value for key, value in before.items()}
    if any(value < 0 for value in values.values()):
        raise ValueError("counter reset during sample")
    return values


class DiskTrace(list):
    """One window per sequential smoke sandbox, ending after client cleanup."""

    def __init__(self, disk):
        super().__init__()
        self.disk = disk
        self.previous = counters(disk)
        self.at = time.monotonic()

    def append(self, sample):
        current = counters(self.disk)
        now = time.monotonic()
        window = delta(self.previous, current)
        window["windowMs"] = round((now - self.at) * 1000)
        super().append(dict(sample, hostIo=window))
        self.previous, self.at = current, now
