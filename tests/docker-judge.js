import { execFile } from 'node:child_process';

// Exercise the real Docker judge without persisting private cases or source files.
export async function judge({ problem, test, source }) {
  const output = await new Promise((resolve, reject) => {
    const child = execFile(
      'python',
      [
        '-B',
        '-X',
        'utf8',
        '-c',
        'import sys,json; from runner.judge import evaluate; print(json.dumps(evaluate(*json.load(sys.stdin))))',
      ],
      { encoding: 'utf8', timeout: 85000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify([problem, test, source]));
  });
  return JSON.parse(output);
}
