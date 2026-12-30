import json
import math
import re
import statistics

from .sandbox import DEFAULT, Failure, Sandbox, run

# Process-local payload budget, including room for one 16 MiB binary in base64.
CACHE_ENTRIES = 4
CACHE_BYTES = 24 * 1024 * 1024


def libraries(p, language):
    names = []
    for dep in p.get("dependencies", []):
        if language not in ("cpp", "rust") or not dep.startswith(language + ":"):
            continue
        match = re.fullmatch(
            r"(?:cpp|rust):([a-zA-Z][a-zA-Z0-9_]{0,47})@[a-zA-Z0-9._+-]{1,64}", dep
        )
        if not match or match[1] in names or p.get("profile", "standard") == "standard":
            raise Failure("infra", "invalid prebuilt library declaration")
        names.append(match[1])
    return names


def executable(p, src, files, binary):
    return dict(
        files=files if src["language"] == "python" else {},
        binary=binary,
        params=src.get("params", {}),
        timeMs=p.get("timeMs", 3000),
    )


def build(image, p, src):
    language = src["language"]
    files = {**src["files"], **p.get("sdk", {}).get(language, {})}
    try:
        result = run(
            image,
            dict(mode="build", files=files, language=language, libraries=libraries(p, language)),
            1024,
            60,
        )
    except Failure as e:
        if e.status == "runtime":
            raise Failure("compile", str(e)) from e
        raise
    if not result["ok"]:
        raise Failure("compile", result["error"])
    return executable(p, src, files, result["binary"])


def cache_size(key, exe):
    # Guest binaries are ASCII base64. Don't copy them into another JSON buffer.
    metadata = json.dumps([key, exe["files"], exe["params"], exe["timeMs"]], ensure_ascii=True)
    return len(exe["binary"]) + len(metadata)


def cached_build(image, p, source, cache, key, python_checked=False):
    if cache is None or key is None:
        return build(image, p, source)
    if key in cache:
        # Dict order tracks the last use of each build.
        exe = cache.pop(key)
        cache[key] = exe
        return dict(exe, params=source.get("params", {}))

    if python_checked and source["language"] == "python":
        # Python's build only checked syntax. Reconstruct from this claim and
        # do not promote a peer's check to the local cross-submission cache.
        files = {**source["files"], **p.get("sdk", {}).get("python", {})}
        return executable(p, source, files, "")
    exe = build(image, p, source)
    # Runtime parameters belong to a single claim, not to the resident build.
    resident = dict(exe, params={})
    size = cache_size(key, resident)
    if size > CACHE_BYTES:
        return exe
    used = sum(cache_size(k, value) for k, value in cache.items())
    while len(cache) >= CACHE_ENTRIES or used + size > CACHE_BYTES:
        oldest = next(iter(cache))
        used -= cache_size(oldest, cache.pop(oldest))
    cache[key] = resident
    return exe


def verdict(raw):
    if not isinstance(raw, dict) or type(raw.get("valid")) is not bool:
        raise Failure("infra", "invalid checker response")
    if not raw["valid"]:
        raise Failure("wrong", str(raw.get("reason", ""))[:2000])
    score, metrics = raw.get("score", 1), raw.get("metrics", {})
    if (
        not isinstance(metrics, dict)
        or not all(
            type(x) in (float, int) and math.isfinite(x) and abs(x) <= 1e12
            for x in [score, *metrics.values()]
        )
        or score < 0
    ):
        raise Failure("infra", "invalid checker score")
    return score, metrics


def dialogue(image, executable, test, checker, memory, seconds):
    def referee_reply(ref):
        try:
            return ref.receive()
        except Failure as e:
            if e.status == "timeout":
                raise Failure("infra", "referee time limit exceeded") from e
            raise

    # Only the isolated referee receives the private case, never future events.
    with Sandbox(
        image,
        dict(mode="talk", files={"main.py": checker}, timeMs=executable["timeMs"] + 15000),
        256,
        seconds + 15,
    ) as ref:
        ref.send(json.dumps(test))
        message = json.loads(referee_reply(ref)["line"])
        with Sandbox(image, dict(mode="talk", **executable), memory, seconds) as player:
            for _ in range(100000):
                if "send" not in message:
                    score, metrics = verdict(message)
                    player.send(None)
                    stats = player.receive()
                    ref.send(None)
                    referee_reply(ref)
                    return stats, score, metrics
                if not isinstance(message["send"], str) or "\n" in message["send"]:
                    raise Failure("infra", "bad referee frame")
                player.send(message["send"])
                ref.send(player.receive()["line"])
                message = json.loads(referee_reply(ref)["line"])
            raise Failure("infra", "turn limit")


def segmented(image, executable, p, test, resume, save):
    progress = resume or dict(step=0, state=None, ms=0, cpu=0, memory=0)
    while progress["step"] < p["steps"]:
        left = executable["timeMs"] - progress["ms"]
        if left <= 0:
            raise Failure("timeout", "total execution budget exhausted")
        data = (
            json.dumps(dict(input=test["input"], state=progress["state"], step=progress["step"]))
            + "\n"
        )
        stats = run(
            image,
            {**executable, "mode": "run", "input": data, "timeMs": left},
            p.get("memoryMB", 256),
            left / 1000,
        )
        stats["ms"] += progress["ms"]
        stats["cpu"] += progress["cpu"]
        stats["memory"] = max(stats["memory"], progress["memory"])
        if stats["ms"] > executable["timeMs"]:
            raise Failure("timeout", "total execution budget exhausted")
        try:
            frame = json.loads(stats.pop("output"))
            if (
                isinstance(frame, dict)
                and set(frame) == {"output"}
                and isinstance(frame["output"], str)
            ):
                return dict(**stats, output=frame["output"])
            if (
                not isinstance(frame, dict)
                or set(frame) != {"checkpoint"}
                or not isinstance(frame["checkpoint"], str)
                or len(frame["checkpoint"].encode("utf-8")) > 65536
            ):
                raise ValueError("bad frame")
        except (ValueError, RecursionError) as e:
            raise Failure("runtime", "invalid segmented protocol") from e
        progress = dict(
            step=progress["step"] + 1,
            state=frame["checkpoint"],
            ms=stats["ms"],
            cpu=stats["cpu"],
            memory=stats["memory"],
        )
        if progress["step"] >= p["steps"]:
            break
        if progress["ms"] >= executable["timeMs"]:
            raise Failure("timeout", "total execution budget exhausted")
        if save:
            save(progress)
    raise Failure("runtime", "segment limit exceeded")


def once(image, executable, p, test, resume=None, save=None):
    memory, seconds = p.get("memoryMB", 256), executable["timeMs"] / 1000
    if p["type"] in ("interactive", "online", "simulation"):
        return dialogue(image, executable, test, p["checker"], memory, seconds)
    if p.get("steps", 1) > 1:
        stats = segmented(image, executable, p, test, resume, save)
    else:
        stats = run(image, dict(mode="run", input=test["input"], **executable), memory, seconds)
    output = stats.pop("output")
    if p.get("checker"):
        try:
            result = run(
                image,
                dict(
                    mode="run",
                    files={"main.py": p["checker"]},
                    input=json.dumps(dict(test=test, output=output)),
                ),
            )
            score, metrics = verdict(json.loads(result["output"]))
        except Failure as e:
            if e.status == "wrong":
                raise
            raise Failure("infra", "checker error") from e
    else:
        if output.split() != test["expected"].split():
            raise Failure("wrong", "actual: " + output[:2000])
        score, metrics = 1, {}
    return stats, score, metrics


def evaluate(
    p,
    test,
    source,
    image=DEFAULT,
    cache=None,
    cache_key=None,
    resume=None,
    save=None,
    python_checked=False,
    *,
    inline_python=False,
):
    try:
        # On a cold, single-shot Python point the trusted guest can check
        # syntax before starting the contestant timer in the same container.
        cold = (inline_python and not python_checked and source["language"] == "python"
                and p["type"] == "standard" and p.get("steps", 1) == p.get("repeat", 1) == 1
                and cache is not None and cache_key is not None and cache_key not in cache)
        exe = cached_build(image, p, source, cache, cache_key, python_checked or cold)
        if cold:
            exe["checkSyntax"] = True
        if p["type"] == "benchmark":
            once(image, exe, p, test)
        runs = [once(image, exe, p, test, resume, save) for _ in range(p.get("repeat", 1))]
        if cold and not cache:
            # Only a successful guest run is evidence. Never retain runtime parameters.
            exe.pop("checkSyntax")
            resident = dict(exe, params={})
            if cache_size(cache_key, resident) <= CACHE_BYTES:
                cache[cache_key] = resident
        times = sorted(s["ms"] for s, _, _ in runs)
        score = statistics.mean(r[1] for r in runs)
        metrics = {k: statistics.mean(r[2][k] for r in runs) for k in runs[0][2]}
        metrics["jitter"] = statistics.pstdev(times)
        return dict(
            status="ok",
            score=score,
            metrics=metrics,
            ms=statistics.median(times),
            p95=times[math.ceil(0.95 * len(times)) - 1],
            p99=times[math.ceil(0.99 * len(times)) - 1],
            memory=max(r[0]["memory"] for r in runs),
            cpu=statistics.mean(r[0]["cpu"] for r in runs),
        )
    except Failure as e:
        return failed(e.status, str(e))
    except (KeyError, ValueError, TypeError, OverflowError) as e:
        return failed("infra", type(e).__name__)


def failed(status, msg):
    return dict(status=status, score=0, ms=0, memory=0, cpu=0, p95=0, p99=0, diagnostic=msg[:3000])
