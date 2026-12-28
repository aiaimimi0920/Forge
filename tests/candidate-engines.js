// Candidate-only, not an installation check. Never replace the installed-snapshot
// gate in tri-host, contest-host or timing-host with these memory-backed peers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { transports } from './tri-engines.js';

// Fixed command, as in tri-engines. Linux loads from an anonymous file descriptor,
// Windows uses the working tree. Verify every module against the frozen archive.
const setup = [
  'import base64,hashlib,io,json,os,socket,subprocess,sys,zipfile',
  'from pathlib import Path',
  'host,image,(archive,task,option)=json.loads(sys.stdin.buffer.readline())',
  'host==socket.gethostname() or sys.exit(70)',
  "native=os.name!='nt'",
  "not native or Path('/var/run/docker.sock').is_socket() or sys.exit(71)",
  'blob=base64.b64decode(archive,validate=True)',
  'files=zipfile.ZipFile(io.BytesIO(blob))',
  "fd=os.memfd_create('forge-pool') if native else None",
  'not native or os.write(fd,blob)==len(blob) or sys.exit(72)',
  "sys.path.insert(0,'/proc/self/fd/'+str(fd) if native else str(Path.cwd()))",
  'from importlib.resources import files as resources',
  "all(resources(pkg).joinpath(name).read_bytes()==files.read(k) for k in files.namelist() for pkg,name in [k.split('/',1)]) or sys.exit(73)",
  'from runner import sandbox',
  'from runner.__main__ import LanSession',
  'from runner.judge import evaluate',
  'from runner.lan import Engine',
  'engine=Engine(image,native=native)',
  'sandbox.docker_command.set(engine.command)',
  'probe=lambda *args:subprocess.run(engine.docker+list(args),env=sandbox.docker_env(),timeout=10,text=True,capture_output=True,check=True).stdout.strip()',
  "probe('image','inspect','--format','{{.Id}}:{{.Os}}',image)==image+':linux' or sys.exit(74)",
  "daemon=probe('info','--format','{{.ID}}') or sys.exit(75)",
  'digest=lambda value:hashlib.sha256(value).hexdigest()',
];

const single = [
  'from runner.lan import pressure_sensor,psi_average,windows_sample',
  "available=lambda:all(psi_average(r,s)!=None for r,s in [('cpu','some'),('io','full'),('memory','full')]) if native else 0<windows_sample()[0]",
  'sensor=pressure_sensor(engine)',
  'initial=sensor()',
  'session=LanSession()',
  // 2: existing nine-second fault; 3/4: identical stalls, current/old exit grace.
  'stall,trace,names=option in (2,3,4),[],[]',
  'sandbox.timings.set(trace if stall else session.startups)',
  "track=lambda argv:(names.append(argv[argv.index('--name')+1]) if argv[1]=='run' else None) or engine.command(argv)",
  'sandbox.docker_command.set(track) if stall else None',
  "option==4 and setattr(sandbox,'STALLED_EXIT_SECONDS',5)",
  'delay=[0,4.1,9,15,15][option]',
  "sandbox.GUEST=(f'import time; time.sleep({delay})\\n' if delay else '')+sandbox.GUEST",
  'report=evaluate(*task,image) if task else None',
  '[session.startups.append(row) for row in trace]',
  'sample=dict(available=available(),reason=initial) if not task else dict(reason=sensor())',
  "not stall or (len(names)==1 and not probe('ps','-q','--filter','name=^/'+names[0]+'$')) or sys.exit(79)",
  'sample.update(trace=trace) if stall else None',
  'print(json.dumps([digest(daemon.encode()),digest(blob),session.startups.header(),report,sample],allow_nan=False))',
];

// Use the real claim-to-result path with synthetic leases. No network API or runner credentials.
const batch = [
  'import time',
  'from runner import judge',
  'from runner.__main__ import work',
  'from tests.startup_profile import run_batch',
  "os.environ['FORGE_DEPENDENCIES']='{}'",
  "option is True and setattr(judge,'CACHE_ENTRIES',1)",
  // Only the cold-start fixture requests daemon events. Timestamp the launch on
  // that host, not at the SSH client; never return names or event attributes.
  "trial=option in ('serial','overlap') and bool(task)",
  "profile=trial or (option=='events' and bool(task))",
  'launches={}',
  "track=lambda argv:(launches.update({argv[argv.index('--name')+1]:time.time_ns()}) if argv[1]=='run' else None) or engine.command(argv)",
  'profile and sandbox.docker_command.set(track)',
  'cache,trace,reports,beats={},[],[],[]',
  'sandbox.timings.set(trace)',
  'sys.stdout=io.StringIO()',
  "call=lambda op,data:rows.pop(0) if op=='claim' else reports.append(data['report']['status']) if op=='result' else beats.append(data['index']) if op=='heartbeat' else sys.exit(77)",
  'rows=list(task or [])',
  'start=time.monotonic()',
  "detail=run_batch(task,work,call,image,cache,probe,option=='overlap') if trial else None",
  "trial or all(work(call,{'standard':image},cache) for _ in task or []) or sys.exit(76)",
  'elapsed=round((time.monotonic()-start)*1000)',
  'report=dict(elapsed=elapsed,trace=trace,status=reports,heartbeats=len(beats)) if task else None',
  'trial and report.update(detail)',
  "filters=['--filter=container='+name for name in launches]",
  "actions=['--filter=event='+event for event in ('create','start','die','destroy')]",
  "events=probe('events','--since=3m','--until='+str(int(time.time())+2),'--filter=type=container',*filters,*actions,'--format','{{.Actor.Attributes.name}} {{.Action}} {{.TimeNano}}') if profile and launches else ''",
  'frames=[line.split() for line in events.splitlines()]',
  'profile and report.update(events=[[(action,round((int(ns)-start_ns)/1000000)) for name,action,ns in frames if name==container] for container,start_ns in launches.items()])',
  "print(json.dumps([digest(daemon.encode()),digest(blob),'',report],allow_nan=False),file=sys.__stdout__)",
];

// Fail the real short-lease heartbeat during startup. Only the synthetic claim
// and heartbeat are legal: a result or a second container is a test failure.
const loss = [
  'import time,unittest',
  'from unittest.mock import Mock',
  'from runner import __main__ as main',
  "os.environ['FORGE_DEPENDENCIES']='{}'",
  'trace,names,ops=[],[],[]',
  'sandbox.timings.set(trace)',
  "track=lambda argv:(names.append(argv[argv.index('--name')+1]) if argv[1]=='run' else None) or engine.command(argv)",
  'sandbox.docker_command.set(track)',
  "option=='legacy' and setattr(sandbox,'STALLED_EXIT_SECONDS',5)",
  "sandbox.GUEST='import time; time.sleep(15)\\n'+sandbox.GUEST",
  // A separate early-loss probe puts the heartbeat close to Docker create.
  "main.evaluate=lambda *args:time.sleep(9.75 if option=='early' else 7) or evaluate(*args)",
  "lost=type('Lost',(Exception,),{})",
  'reject=Mock(side_effect=lost)',
  "call=lambda op,data:ops.append(op) or (task if op=='claim' else reject() if op=='heartbeat' else sys.exit(80))",
  "task and unittest.TestCase().assertRaises(lost,main.work,call,{'standard':image},main.WarmCache())",
  "not task or (ops==['claim','heartbeat'] and len(names)==1 and not probe('ps','-aq','--filter','name=^/'+names[0]+'$')) or sys.exit(81)",
  'session=LanSession()',
  '[session.startups.append(row) for row in trace]',
  'print(json.dumps([digest(daemon.encode()),digest(blob),session.startups.header(),trace if task else None],allow_nan=False))',
];

async function bundle(startup = false) {
  return new Promise((resolve, reject) => {
    execFile(
      'python',
      [
        '-B',
        '-c',
        `from tests.crosshost import bundle; print(bundle(include_lan=True,include_startup=${startup ? 'True' : 'False'}))`,
      ],
      { windowsHide: true, timeout: 10000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
    );
  });
}

export async function candidates(args, { cacheTrial = false, leaseTrial = false } = {}) {
  const peers = transports(args, [...setup, ...(leaseTrial ? loss : cacheTrial ? batch : single)].join(';'));
  const archive = await bundle(cacheTrial);
  const probes = await Promise.all(peers.map((p) => p.request([archive, null, 0])));
  assert.equal(new Set(probes.map(([id]) => id)).size, 3, 'expected independent Docker engines');
  return peers.map(({ name, request }, i) => {
    const [daemon, code, hint, none, sample] = probes[i];
    assert.match(daemon, /^[a-f0-9]{64}$/);
    assert.match(code, /^[a-f0-9]{64}$/);
    assert.deepEqual([code, hint, none], [probes[0][1], '', null]);
    async function run(task, option) {
      // The batch runs four consecutive claims, not one. Keep the same per-claim outer budget.
      const [current, snapshot, startup, report, reading] = await request(
        [archive, task, option],
        cacheTrial ? 160000 : 40000,
      );
      assert.equal(current, daemon, `${name}: engine changed`);
      assert.equal(snapshot, code, `${name}: candidate changed`);
      return { startup, report, pressure: reading?.reason, trace: reading?.trace };
    }
    if (leaseTrial) return { name, loseLease: run };
    if (cacheTrial) return { name, batch: run };
    return {
      name,
      sample,
      judge: ({ problem, test, source }, delay = 0) => run([problem, test, source], delay),
    };
  });
}

// One process per engine for both waves. Forward only the synthetic case and
// status receipt, not even the isolated worker's real lease token or credentials.
const hello = [
  'from runner.__main__ import work',
  'from runner.calibration import inventory',
  "os.environ['FORGE_DEPENDENCIES']='{}'",
  'session,trace=LanSession(),[]',
  'sandbox.timings.set(trace)',
  'sys.stdout=io.StringIO()',
  'emit=lambda x:print(json.dumps(x,allow_nan=False),file=sys.__stdout__,flush=True)',
  "emit([digest(daemon.encode()),digest(blob),inventory({'standard':image})])",
  "beat=lambda:emit('heartbeat') or json.loads(sys.stdin.buffer.readline())",
];

// Run the real service loop, including image checks and interruptible waits.
// Only the transport is bridged to workerd; no credentials cross the pipe.
const polling = [
  'import threading',
  'from runner import lan',
  'read=lambda:json.loads(sys.stdin.buffer.readline() or sys.exit(0))',
  "read() and setattr(lan,'idle_delays',lambda:iter((2,4,8)))",
  'stopped,pauses=threading.Event(),[]',
  'delay=stopped.wait',
  'stopped.wait=lambda seconds:pauses.append(seconds) or delay(seconds)',
  "claim=lambda data:trace.clear() or emit(['claim',data,pauses]) or read()",
  "reply=lambda data:emit([data['report'],trace]) or read()",
  "call=lambda op,data:claim(data) if op=='claim' else reply(data) if op=='result' else beat() if op=='heartbeat' else sys.exit(77)",
  'sys.exit(lan._serve(engine,stopped,call,session.builds))',
];

// Optional passive probe in the same long-lived process as work(). Exercise
// the Runner's header builder, but replace HTTPS before the first request.
const nativeClaims = [
  'from runner.lan import invoke,pressure_sensor,psi_average',
  "os.environ.update(FORGE_KEY='fixture',FORGE_URL='https://example.invalid')",
  'sensor=session.pressure=pressure_sensor(engine)',
  "session.send=lambda req,timeout:req.headers.get('X-forge-pressure')",
  "valid=lambda:all(psi_average(r,s)!=None for r,s in [('cpu','some'),('io','full'),('memory','full')]) if native else sensor.previous is not None",
  'baseline=lambda:None if native else sensor.previous',
  'usage=lambda a,b:100*(1-(b[1]-a[1])/(b[2]-a[2])) if a and b and b[2]>a[2] else None',
  'measure=lambda a,reason,b:emit(dict(reason=reason,valid=valid(),busy=usage(a,b),windowMs=round(1000*(b[0]-a[0])) if a and b else None))',
  "sample=lambda:measure(baseline(),invoke('claim',inventory({'standard':image}),session=session),baseline())",
];

const live = [
  'from runner import __main__ as runner_main',
  // 1: full snapshot; 2: the previous parameter cache split at empty defaults.
  'identity=runner_main.build_identity',
  "option and setattr(runner_main,'build_identity',lambda row,image:identity(row,image) if option==2 and row['source'].get('params') else row['sourceHash'])",
  // These fixtures have one immutable profile/SDK/limit per source. Return only
  // whether this source is in the local cache, never any cache keys or files.
  'resident=lambda row:any(key[2]==runner_main.build_identity(row,image) for key in session.builds)',
  // EOF before the receipt ends this process without acknowledging the result.
  "reply=lambda row,data:emit([data['report'],trace,resident(row)]) or json.loads(sys.stdin.buffer.readline() or sys.exit(0))",
  "call=lambda row:lambda op,data:row if op=='claim' else reply(row,data) if op=='result' else beat() if op=='heartbeat' else sys.exit(77)",
  "step=lambda row:work(call(row),{'standard':image},session.builds) or sys.exit(78)",
  'finish=lambda row:(step(row),emit(session.builds.header()),trace.clear())',
];

export async function warmPeers(
  t,
  args,
  { poll = false, legacyParams = false, splitDefaults = false, nativePressure = false } = {},
) {
  const archive = await bundle();
  const steps = nativePressure
    ? [...nativeClaims, 'process=lambda row:sample() if row is None else finish(row)']
    : ['process=finish'];
  const loop = [...live, ...steps, '[process(row) for row in map(json.loads,sys.stdin.buffer)]'];
  const endpoints = transports(args, [...setup, ...hello, ...(poll ? polling : loop)].join(';'));
  const initial = [archive, null, splitDefaults ? 2 : Number(legacyParams)];
  const peers = endpoints.map(({ open }) => open(t, initial));
  const probes = await Promise.all(peers.map((p) => p.ready));
  assert.equal(new Set(probes.map(([id]) => id)).size, 3);
  for (const [daemon, code, hello] of probes) {
    assert.match(daemon, /^[a-f0-9]{64}$/);
    assert.match(code, /^[a-f0-9]{64}$/);
    assert.equal(code, probes[0][1]);
    assert.match(hello.environment, /^[a-f0-9]{64}$/);
    assert.deepEqual(hello, probes[0][2]);
  }
  return endpoints.map(({ name, open }, i) => ({
    name,
    hello: probes[i][2],
    exchange: (data) => peers[i].exchange(data),
    close: () => peers[i].close(),
    async restart() {
      await peers[i].close();
      const fresh = open(t, initial);
      assert.deepEqual(await fresh.ready, probes[i], `${name}: engine or candidate changed`);
      peers[i] = fresh;
    },
    async run(task, renew) {
      const { exchange } = peers[i];
      const { token, ...data } = task;
      let reply = await exchange({ ...data, token: 'fixture' });
      while (reply === 'heartbeat') {
        await renew();
        reply = await exchange({});
      }
      return reply;
    },
  }));
}
