"""Runs trusted, self-contained fixtures inside the real offline container boundary."""

import hashlib
import json
import subprocess

from examples.catalog import py
from runner.__main__ import work
from runner.judge import evaluate
from runner.sandbox import DEFAULT, docker_env, timings


def native_parameters():
    image = subprocess.check_output(
        ["docker", "image", "inspect", "--format", "{{.Id}}", DEFAULT],
        text=True,
        timeout=10,
        env=docker_env(),
    ).strip()
    problem = dict(type="standard", profile="standard", timeMs=3000, memoryMB=128)
    programs = {
        "cpp": {
            "main.cpp": '#include <cstdio>\n#include <cstdlib>\nint main(){puts(getenv("FORGE_PARAMS"));}'
        },
        "rust": {"main.rs": 'fn main(){println!("{}",std::env::var("FORGE_PARAMS").unwrap());}'},
    }
    cache = {}
    for language, files in programs.items():
        trace = []
        token = timings.set(trace)
        try:
            for params in [{"seed": 7}, {}, {"seed": 91}]:
                source = dict(language=language, files=files, params=params)
                task = dict(
                    job=f"{language}-{params.get('seed', 'default')}",
                    index=0,
                    token="fixture",
                    leaseSeconds=45,
                    stage="official",
                    source=source,
                    sourceHash=hashlib.sha256(json.dumps(source).encode()).hexdigest(),
                    problem=problem,
                    test=dict(input="", expected=json.dumps(source["params"])),
                )

                def call(op, payload):
                    if op == "claim":
                        return task
                    if op == "heartbeat":
                        return
                    assert op == "result" and payload["report"]["status"] == "ok", payload

                work(call, {"standard": image}, cache)
        finally:
            timings.reset(token)
        assert [s["mode"] for s in trace] == ["build", "run", "run", "run"], trace
        assert all(s["ready"] for s in trace)


def exercise():
    p = {"type": "standard", "timeMs": 3000, "memoryMB": 128}
    case = {"input": "21\n", "expected": "42"}
    native = dict(
        language="cpp",
        files={
            "main.cpp": "#include <zlib.h>\n#include <iostream>\nint main(){if(zlibVersion()[0])std::cout<<42;}"
        },
    )
    assert (
        evaluate(dict(p, profile="native", dependencies=["cpp:z@system"]), case, native)["status"]
        == "ok"
    )
    assert (
        evaluate(dict(p, profile="native", dependencies=["cpp:../bad@1"]), case, native)["status"]
        == "infra"
    )
    print("C++ prebuilt zlib and compiler argument validation passed", flush=True)
    rust = {"language": "rust", "files": {"lib.rs": "pub fn twice(n:i32)->i32{n*2}"}}
    cpp = {"language": "cpp", "files": {"lib.cpp": "int twice(int n){return 2*n;}"}}
    p["sdk"] = {
        "rust": {
            "main.rs": '#[path="lib.rs"] mod solution;fn main(){let mut s=String::new();std::io::stdin().read_line(&mut s).unwrap();println!("{}",solution::twice(s.trim().parse().unwrap()));}'
        },
        "cpp": {
            "main.cpp": "#include<iostream>\nint twice(int);int main(){int n;std::cin>>n;std::cout<<twice(n);}"
        },
    }
    for source, want in [
        (rust, "ok"),
        (cpp, "ok"),
        (py("print(0)"), "wrong"),
        (py("print("), "compile"),
        (py("while True: pass"), "timeout"),
        (py('print("a"*300000)'), "output"),
        (py("raise RuntimeError()"), "runtime"),
        (
            py("""
                        import os,socket
                        assert os.getuid()!=0 and 'FORGE_KEY' not in os.environ
                        assert not os.path.exists('/var/run/docker.sock')
                        assert [x[1] for x in socket.if_nameindex()]==['lo']
                        print(42)
                        """),
            "ok",
        ),
    ]:
        result = evaluate(p, case, source)
        assert result["status"] == want, (want, result)
        print(source["language"], want, flush=True)


if __name__ == "__main__":
    exercise()
    native_parameters()
