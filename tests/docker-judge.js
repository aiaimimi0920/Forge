import { execFile } from 'node:child_process';

// Exercise the real Docker judge without persisting private cases or source files.
export const judge = (task) => execute(task, 'print(json.dumps(evaluate(*task)))');

// Delay build and run handshakes, not the answer. Return only the claim hint and report.
export const judgeWithSlowStarts = (task) =>
  execute(
    task,
    `from runner import sandbox
from runner.__main__ import LanSession
session = LanSession()
sandbox.timings.set(session.startups)
sandbox.GUEST = 'import time; time.sleep(4.1)\\n' + sandbox.GUEST
print(json.dumps([evaluate(*task), session.startups.header()]))`,
  );

// Delay only the trusted run supervisor, not the build, candidate or control plane.
export const judgeWithStartupStall = (task) =>
  execute(
    task,
    `from runner import sandbox
from runner.judge import build
problem, case, source = task
cache = {1: build(sandbox.DEFAULT, problem, source)}
sandbox.GUEST = 'import time; time.sleep(10)\\n' + sandbox.GUEST
print(json.dumps(evaluate(*task, cache=cache, cache_key=1)))`,
  );

async function execute({ problem, test, source }, program) {
  const output = await new Promise((resolve, reject) => {
    const child = execFile(
      'python',
      [
        '-B',
        '-X',
        'utf8',
        '-c',
        'import sys,json; from runner.judge import evaluate\ntask=json.load(sys.stdin)\n' + program,
      ],
      { encoding: 'utf8', timeout: 85000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify([problem, test, source]));
  });
  return JSON.parse(output);
}
