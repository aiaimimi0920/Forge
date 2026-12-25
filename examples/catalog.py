"""Generate ordinary problem packages. Private seeds are supplied at import time."""

import json
import random
from textwrap import dedent


def py(code):
    return {"language": "python", "files": {"main.py": dedent(code).strip() + "\n"}}


def spec(code, title, kind, statement, generate, baseline, better, checker=None, **options):
    def make(seed):
        cases = []
        for i, tier in enumerate(["sample", "dev", "official", "final", "general"]):
            rng = random.Random(i if i < 2 else seed + i)
            data, answer = generate(rng, i)
            case = dict(tier=tier, input=data, group="stress" if i >= 3 else "normal", weight=i + 1)
            if answer is not None:
                case["expected"] = str(answer)
            cases.append(case)
        p = dict(code=code, title=title, type=kind, statement=statement, cases=cases, **options)
        if kind in ("online", "interactive", "simulation"):
            p["timeMs"] = 20000
        if checker:
            p["checker"] = dedent(checker).strip()
        return p

    return make, py(baseline), py(better), py('print("invalid")')


def graph(r, i):
    n = [3, 1, 15, 24, 72][i]
    edges = [
        (a, b, r.randint(1, 100))
        for a in range(n)
        for b in range(a + 1, n)
        if b == a + 1 or r.random() < 0.15
    ]
    d = [0] + [10**9] * (n - 1)
    for a, b, w in edges:
        d[b] = min(d[b], d[a] + w)
    return f"{n} {len(edges)}\n" + "".join(f"{a} {b} {w}\n" for a, b, w in edges), d[-1]


path = spec(
    "F001",
    "山脊传输",
    "standard",
    "首行 n m，随后 m 行有向边 a b w，0≤a<b<n≤100，正权且保证可达。输出从 0 到 n−1 的最短距离。精确相等得 1 分。",
    graph,
    """
n,m=map(int,input().split()); edges=[list(map(int,input().split())) for _ in range(m)]
d=[0]+[10**9]*(n-1)
for _ in range(n):
    for a,b,w in edges:d[b]=min(d[b],d[a]+w)
print(d[-1])""",
    """
n,m=map(int,input().split()); g=[[] for _ in range(n)]
for _ in range(m):
    a,b,w=map(int,input().split()); g[a].append((b,w))
d=[0]+[10**9]*(n-1)
for a in range(n):
    for b,w in g[a]: d[b]=min(d[b],d[a]+w)
print(d[-1])""",
    languages=["python", "cpp", "rust"],
)


def resources(r, i):
    n = 6 + 8 * i
    data = [(r.randint(2, 20), r.randint(1, 60)) for _ in range(n)]
    return json.dumps([n * 3, data]), None


pack = spec(
    "F002",
    "背包补给",
    "optimization",
    "一行 JSON [容量, [[成本,价值],…]]，输出一行不重复、从零开始的资源编号，以空格分隔。不可超载。得分为 100 × 所选价值 / 最优价值。",
    resources,
    """
import json
c,a=json.loads(input()); print(next(i for i,x in enumerate(a) if x[0]<=c))""",
    """
import json,os
c,a=json.loads(input()); dp=[(0,[]) for _ in range(c+1)]
limit=int(json.loads(os.getenv('FORGE_PARAMS','{}')).get('limit',len(a)))
for i,(w,v) in enumerate(a[:limit]):
    for j in range(c,w-1,-1):
        s,ids=dp[j-w]; dp[j]=max(dp[j],(s+v,ids+[i]))
print(*dp[-1][1])""",
    """
import json
q=json.loads(input()); c,a=json.loads(q['test']['input']); d=[0]*(c+1)
for w,v in a:
    for j in range(c,w-1,-1):d[j]=max(d[j],d[j-w]+v)
try:
    ids=list(map(int,q['output'].split())); assert len(ids)==len(set(ids)) and all(0<=i<len(a) for i in ids)
    assert sum(a[i][0] for i in ids)<=c
    print(json.dumps(dict(valid=True,score=100*sum(a[i][1] for i in ids)/d[-1])))
except (AssertionError,ValueError):print('{"valid":false}')""",
)


def trace(r, i):
    return json.dumps([r.randrange(3 + i) for _ in range(30 + i * 15)]), None


cache = spec(
    "F003",
    "三格中继",
    "online",
    "按行接收当前页编号。缓存起初为空，容量 3；命中或未满时输出 -1，满且缺页时输出要淘汰的旧页。每次缺页必须插入当前页。读至 EOF。得分为 100 × 命中率，同时最小化淘汰次数。",
    trace,
    """
import sys
s=[]
for x in map(int,sys.stdin):
    print(s.pop(0) if x not in s and len(s)==3 else -1,flush=True)
    if x not in s:s.append(x)""",
    """
import sys
s=[]
for x in map(int,sys.stdin):
    print(s.pop(0) if x not in s and len(s)==3 else -1,flush=True)
    if x in s:s.remove(x)
    s.append(x)""",
    """
import json
seq=json.loads(json.loads(input())['input']);s=set();hits=ev=0
for x in seq:
    print(json.dumps({'send':str(x)}));y=input()
    if x not in s and len(s)==3:
        if y not in map(str,s):break
        s.remove(int(y));ev+=1
    elif y!='-1':break
    hits+=int(x in s);s.add(x)
else:
    print(json.dumps(dict(valid=True,score=100*hits/len(seq),metrics=dict(evictions=ev))));quit()
print(json.dumps(dict(valid=False)))""",
    objectives={"score": "max", "evictions": "min"},
    interface="stateful",
)


def schedule(r, i):
    return json.dumps(
        [
            [r.randint(1, 4), r.randint(5, 20), r.randint(2, 30), r.randrange(-1, j)]
            for j in range(6 + i * 3)
        ]
    ), None


plans = spec(
    "F004",
    "潮窗作业",
    "multi",
    "JSON 列表，每项为 [时长,截止,收益,前置编号]，-1 表示无依赖。输出按执行顺序排列的不重复任务下标，从 0 计。单机从 0 开始，不得超期或缺前置。总分为收益之和，另最小化完工时间。",
    schedule,
    "print(0)",
    """
import json
a=json.loads(input());t=0;s=[]
for i,(w,d,v,p) in enumerate(a):
    if t+w<=d and (p<0 or p in s):s.append(i);t+=w
print(*s)""",
    """
import json
q=json.loads(input());a=json.loads(q['test']['input']);s=set();t=score=0
try:
    for i in map(int,q['output'].split()):
        assert 0<=i<len(a) and i not in s
        w,d,v,p=a[i];t+=w;assert t<=d and (p<0 or p in s)
        s.add(i);score+=v
    print(json.dumps(dict(valid=True,score=score,metrics=dict(finish=t))))
except (ValueError,AssertionError):print(json.dumps(dict(valid=False)))""",
    objectives={"score": "max", "finish": "min"},
)


def queries(r, i):
    a = [r.randrange(10000) for _ in range(200 + i * 1000)]
    q = [r.randrange(len(a)) for _ in range(100 + i * 200)]
    return json.dumps([a, q]), sum(sum(a[:j]) for j in q)


lookup = spec(
    "F005",
    "前缀抽检",
    "benchmark",
    "JSON [数列 A, 下标列表 Q]，输出所有 A[0:j] 之和的总和（j 属于 Q，右端不含）。必须精确正确得 1；比较三次运行的中位耗时和峰值 KiB。",
    queries,
    """
import json
a,q=json.loads(input());print(sum(sum(a[:j]) for j in q))""",
    """
import json,itertools
a,q=json.loads(input());s=list(itertools.accumulate(a,initial=0));print(sum(s[j] for j in q))""",
    repeat=3,
    policy="benchmark",
    objectives={"ms": "min", "memory": "min"},
)
