from .catalog import cache, lookup, pack, path, plans, spec

special = spec(
    "F006",
    "双仓分配",
    "special",
    "读入正整数 n≥2，输出两个和为 n 的正整数。任一合法分配得 1 分。",
    lambda r, i: (str(r.randint(2, 1000)), None),
    "n=int(input());print(1,n-1)",
    "n=int(input());print(n//2,n-n//2)",
    """
import json
q=json.loads(input())
try:
    a,b=map(int,q['output'].split());valid=a>0 and b>0 and a+b==int(q['test']['input'])
except ValueError:valid=False
print(json.dumps({'valid':valid}))""",
)
interactive = spec(
    "F007",
    "校准刻度",
    "interactive",
    "收到 start 后逐行猜 1 至 100 的整数。回复 low 表示猜小，high 表示猜大，猜中即 EOF。最多 100 次，得分 101−猜测次数。",
    lambda r, i: (str(r.randint(1, 100)), None),
    """
import sys
for n,_ in enumerate(sys.stdin,1):print(n,flush=True)""",
    """
import sys
l=1;h=100
for x in sys.stdin:
    if x.strip()=='low':l=m+1
    if x.strip()=='high':h=m-1
    m=(l+h)//2;print(m,flush=True)""",
    """
import json
n=int(json.loads(input())['input']);msg='start'
for i in range(100):
    print(json.dumps({'send':msg}));s=input()
    if not s.isascii() or not s.isdigit() or len(s)>3 or not 1<=int(s)<=100:break
    if int(s)==n:print(json.dumps(dict(valid=True,score=100-i)));quit()
    msg='low' if int(s)<n else 'high'
print(json.dumps(dict(valid=False)))""",
    interface="interactive",
)
simulation = spec(
    "F008",
    "轨道控制",
    "simulation",
    "十个时刻逐行给出当前位置与目标位置，输出 -1、0 或 1 更新位置。每步得 10−更新后距离，负分按零计。总分为十步之和。",
    lambda r, i: (str(r.randint(3, 9)), None),
    """
import sys
for line in sys.stdin: print(0,flush=True)""",
    """
import sys
for line in sys.stdin:
    x,t=map(int,line.split());print((x<t)-(x>t),flush=True)""",
    """
import json
t=int(json.loads(input())['input']);x=score=0
for _ in range(10):
    print(json.dumps({'send':f'{x} {t}'}));v=input()
    if v not in ('-1','0','1'):break
    x+=int(v);score+=max(0,10-abs(t-x))
else:print(json.dumps(dict(valid=True,score=score)));quit()
print(json.dumps(dict(valid=False)))""",
    interface="stateful",
)
CATALOG = [path, pack, cache, plans, lookup, special, interactive, simulation]
