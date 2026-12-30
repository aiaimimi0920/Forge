import { execFile } from 'node:child_process';

// Exercise the real Docker judge without persisting private cases or source files.
export const judge = (task) => execute(task, 'print(json.dumps(evaluate(*task)))');

async function execute({ problem, test, source }, program) {
  const output = await new Promise((resolve, reject) => {
    const child = execFile(
      'python',
      [
        '-B',
        '-X',
        'utf8',
        '-c',
        'import sys,json; from evaluator.judge import evaluate\ntask=json.load(sys.stdin)\n' + program,
      ],
      { encoding: 'utf8', timeout: 85000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify([problem, test, source]));
  });
  return JSON.parse(output);
}
