import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';

// Keep the remote command constant across POSIX ssh and Windows OpenSSH/WSL.
// All variable data travels on stdin, never through either machine's shell.
const peer = [
  'import hashlib,json,os,socket,subprocess,sys',
  'from pathlib import Path',
  'host,image,task=json.load(sys.stdin.buffer)',
  'host==socket.gethostname() or sys.exit(70)',
  "root=Path.cwd() if os.name=='nt' else Path('/opt/forge-node')",
  "os.name=='nt' or Path('/var/run/docker.sock').is_socket() or sys.exit(71)",
  'sys.path.insert(0,str(root))',
  'from runner.lan import Engine',
  'from runner.sandbox import docker_command,docker_env',
  'from runner.judge import evaluate',
  "engine=Engine(image,native=os.name!='nt')",
  'docker_command.set(engine.command)',
  'probe=lambda *args:subprocess.check_output(engine.docker+list(args),env=docker_env(),timeout=10,text=True).strip()',
  "probe('image','inspect','--format','{{.Id}}:{{.Os}}',image)==image+':linux' or sys.exit(72)",
  "daemon=probe('info','--format','{{.ID}}') or sys.exit(73)",
  'digest=lambda data:hashlib.sha256(data).hexdigest()',
  "code=[digest((root/'runner'/name).read_bytes()) for name in ('judge.py','guest.py','sandbox.py')]",
  'print(json.dumps([digest(daemon.encode()),code,evaluate(*task,image) if task else None],allow_nan=False))',
].join(';');

const ssh = [
  '-T',
  '-a',
  '-x',
  '-oBatchMode=yes',
  '-oStrictHostKeyChecking=yes',
  '-oClearAllForwardings=yes',
  '-oConnectTimeout=7',
  '-oControlMaster=no',
  '-oControlPath=none',
];

function connect(script, name, host, image, alias, wsl = false) {
  const remote = `${wsl ? 'wsl.exe -d ForgeNode --exec ' : ''}/usr/bin/python3 -I -B -c "${script}"`;
  const args = alias ? [...ssh, alias, remote] : ['-I', '-B', '-c', script];
  const request = (task, timeout = 40000) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        alias ? 'ssh' : 'python',
        args,
        { timeout, maxBuffer: 32768, windowsHide: true, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error) {
            // Classify a failing preflight without logging command lines, stderr or stdin.
            const reason =
              /^(?:subprocess\.)?(TimeoutExpired|CalledProcessError|OSError|ImportError|KeyError|ValueError|AssertionError):/m.exec(
                stderr,
              )?.[1];
            return reject(
              new Error(
                `${name}: judge process failed (${error.code ?? error.signal}${reason ? ', ' + reason : ''})`,
              ),
            );
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error(`${name}: invalid judge response`));
          }
        },
      );
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify([host, image, task]));
    });
  // Bounded, sequential JSON lines for fixtures that retain one process between claims.
  function open(t, initial) {
    let child, inputError;
    const exited = new Promise((resolve) => {
      child = execFile(
        alias ? 'ssh' : 'python',
        args,
        { timeout: 120000, maxBuffer: 32768, windowsHide: true },
        (error) => resolve(error ? (error.code ?? error.signal ?? 'failed') : 0),
      );
    });
    child.stdin.on('error', () => {
      inputError = true;
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    async function close() {
      if (!child.stdin.writableEnded) child.stdin.end();
      assert.equal(await exited, 0, `${name}: candidate session failed`);
    }
    t.after(close);
    async function exchange(data) {
      if (inputError || child.stdin.writableEnded) throw new Error(`${name}: candidate input closed`);
      child.stdin.write(JSON.stringify(data) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error(`${name}: candidate exited (${await exited})`);
      try {
        return JSON.parse(line.value);
      } catch {
        throw new Error(`${name}: invalid candidate response`);
      }
    }
    return { exchange, close, ready: exchange([host, image, initial]) };
  }
  return { name, request, open };
}

// Shared only by checked-in fixtures. Never take the command from a flag or task.
export function transports(args, script) {
  const [image, linux, pc, windows, laptop] = args;
  if (
    args.length !== 5 ||
    !/^sha256:[a-f0-9]{64}$/.test(image) ||
    !args.slice(1).every((s) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s))
  )
    throw new Error('Usage: node tests/tri-host.js IMAGE_ID LINUX_SSH LINUX_HOST WINDOWS_SSH WSL_HOST');
  assert.equal(new Set([hostname(), pc, laptop].map((s) => s.toLowerCase())).size, 3);
  return [
    connect(script, 'desktop', hostname(), image),
    connect(script, 'linux', pc, image, linux),
    connect(script, 'wsl', laptop, image, windows, true),
  ];
}

export async function engines(args) {
  const peers = transports(args, peer);
  const probes = await Promise.all(peers.map((p) => p.request(null)));
  const ids = new Set();
  return peers.map(({ name, request }, i) => {
    const [engine, code, result] = probes[i];
    assert.match(engine, /^[a-f0-9]{64}$/);
    assert(!ids.has(engine), 'expected three distinct Docker engines');
    ids.add(engine);
    assert.deepEqual(code, probes[0][1], `${name}: different judge snapshot`);
    assert.equal(result, null);
    return {
      name,
      async judge({ problem, test, source }) {
        const [current, snapshot, report] = await request([problem, test, source]);
        assert.equal(current, engine, `${name}: Docker engine changed`);
        assert.deepEqual(snapshot, code, `${name}: judge snapshot changed`);
        return report;
      },
    };
  });
}
