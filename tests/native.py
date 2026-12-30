"""Compile and run against a trusted, separately prebuilt Rust library."""

import re
import subprocess

from evaluator.judge import evaluate
from evaluator.sandbox import DEFAULT


def exercise():
    subprocess.run(["docker", "image", "inspect", DEFAULT], stdout=subprocess.DEVNULL, check=True)
    image = subprocess.check_output(
        ["docker", "build", "--network=none", "--pull=false", "--quiet", "tests/native"],
        text=True,
        timeout=120,
    ).strip()
    assert re.fullmatch("sha256:[a-f0-9]{64}", image)
    problem = dict(type="standard", profile="native", dependencies=["rust:forge_math@1"])
    source = dict(
        language="rust",
        files={
            "main.rs": 'fn main(){let mut s=String::new();std::io::stdin().read_line(&mut s).unwrap();println!("{}",forge_math::twice(s.trim().parse().unwrap()));}'
        },
    )
    case = dict(input="21\n", expected="42")
    assert evaluate(problem, case, source, image)["status"] == "ok"
    assert evaluate(dict(problem, dependencies=[]), case, source, image)["status"] == "compile"
    print("Rust: offline prebuilt rlib passed; undeclared extern rejected")


if __name__ == "__main__":
    exercise()
