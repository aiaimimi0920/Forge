# 题目工程、评测与编程接口

## 两种题目来源

可以直接使用 UTF-8 单文件 JSON，也可以把题面、SDK、测试集、裁判和参赛代码拆开。参照 `examples/project`。`forge.problem.json` 的 `assets` 明确列出 `statement`、`cases`、可选 `checker` 和各语言的 `sdk` 文件名；SDK 相对于 `sdk/<language>/`，`solution.json` 的 `sources` 相对于 `src/`。打包只读清单，不扫描相邻文件、不执行生成器。示范工程的所有用例是公开夹具，正式私有数据应另行生成并留在私有目录。

```powershell
node tools/forge.js pack examples/project private/problem.json
node tools/forge.js solution examples/project private/solution.json
python -B -m runner.local private/problem.json private/solution.json
```

先创建 `private` 目录，且输出路径必须尚不存在。示例 `solution.json` 的 arena 是占位 UUID，提交前替换成真实场次 ID。使用 CLI 的 `draft` 时把打好的题目放入 `{"project":"项目UUID","problem":{...}}`；Web 导入直接使用内层题目。写草稿时省略语言会采用项目默认语言；演示生成器除 F001 外应导入 Python 项目。

### 分片与分页

本地 `pack` 题目工程读取上限 128 MiB，`solution` 仍为 8 MiB。CLI 和 Web 在草稿负载超过 7,500,000 字节时自动按用例拆分，单次请求上限不变，单个用例不可拆分。API 也可逐片 `shard {project,cases}`，再用有序的 `shards:[id,...]` 代替题目中的 `cases`。每版合计最多 256 例；只允许同项目、本人上传的分片（管理员可审核同项目其他作者的分片）。`readshard {id}` 仅供上传作者或管理员查看。版本固化用例索引和内容摘要。

`problem`、`job` 接受 `offset`（从 0 起）和 `limit`（1–50）。有下一页时将返回的 `next` 作为新偏移，不要用页大小推断。题面可见用例每页最多读取一个分片，约 4 MB 后提前分页，首个大用例仍可单独返回。director 的自动提案上下文只带首页可见用例。

## 评测约定

- 数据契约见 `server/schema.js`；请求最大 8 MiB、题目至多 256 个用例、每份源码 1–100 个文件。用例包含 `tier`、`input`、可选 `expected`、`group` 和正权重 `weight`。单次执行上限 1 小时、32–4096 MiB；编译使用单独限额。题目和源码以内容摘要保存，编辑草稿不会修改已发布版本。
- 默认入口为 `main.py`、`main.rs` 或 `main.cpp`。Python 可导入同目录模块；Rust 由 rustc 编译入口；C++20 编译全部 .cpp。函数、库或有状态接口由题目 SDK 提供入口和适配，不允许覆盖适配器。参数以 `FORGE_PARAMS` JSON 传入，不注入平台凭据。不是任意构建脚本或联网包管理器。
- 标准题按空白分词，逐词严格比较。有裁判时在另一个容器运行 Python。普通裁判读一行 JSON `{"test":用例,"output":选手输出}`，只输出一个 JSON 对象，如 `{"valid":true,"score":80,"metrics":{"cost":5}}`。不合法返回 `{"valid":false}`。自定义目标必须提供有限数值，建议先跑样例和反例。
- 交互、在线和模拟题裁判先读一行用例 JSON，再逐轮发 `{"send":"本轮可见的一行"}`，每轮从选手读一行，最终发判决。选手使用行协议并及时刷新，仅接收裁判明确发送的内容。基准题固定节点、先预热，再测至少三次；运行时间包含进程启动，不能当函数级微基准。
- 样例对能看题面者可见，开发集仅对项目成员可见。开发评测含样例和开发集；正式评测仅用 official，按 total 或 group 返回受限反馈。final 和 general 在独立任务中分别计算，只有管理员查看完整泛化结果。公开榜不包含未完成、失败、开发评测或终测。
- 单例取重复测量中位耗时、峰值内存、平均得分和 CPU；跨例按权重平均，内存取最大。p95、p99 是各例分位数的加权平均，不是总体分位数。Pareto 使用题目声明的 min/max 方向，保留并列点。

| 编号 | 题目 | 类型 | 验证目标 |
|---|---|---|---|
| F001 | 山脊传输 | standard | 有向图最短路 |
| F002 | 背包补给 | optimization | 合法装载和相对最优值 |
| F003 | 三格中继 | online | 流式缓存命中与淘汰 |
| F004 | 潮窗作业 | multi | 前置约束、收益、完工时间 |
| F005 | 前缀抽检 | benchmark | 正确性、重复延迟和内存 |
| F006 | 双仓分配 | special | 多个合法拆分 |
| F007 | 校准刻度 | interactive | 自适应询问 |
| F008 | 轨道控制 | simulation | 环境状态与动作回馈 |

### 用例内恢复

`steps` 默认为 1，沿用普通协议。2–128 仅限 `standard/special/optimization/multi`、`stdio` 且 `repeat:1`。每段用新容器，读一行 `{"input":"原输入","state":null,"step":0}`；只输出单个 JSON：`{"checkpoint":"下一段状态"}` 或 `{"output":"最终答案"}`。状态按 UTF-8 最多 65,536 字节。最后一段必须给答案，仍由原判题器验证。后续段 step 加一，state 为上次保存的字符串。不能依赖本地文件跨段保留。

Runner 需在 claim 声明 `segmented:true`。`checkpoint` 以租约、步骤和累计用量校验，内容存 R2，D1 比较修订号再写入索引。恢复从最后确认的边界继续，未确认段可能重算；累计耗时和 CPU，内存取峰值。检查点不是公开反馈。

## CLI、API 与 MCP

`node tools/forge.js <操作> [输入.json 或 -] [输出路径]`。本地 pack、solution、validate 不需要鉴权。其他操作与 `POST /api/<操作>` 同名，JSON 请求体；客户端从环境读 `FORGE_URL` 和 `FORGE_KEY`。参数用文件或标准输入传递。对外只配置所需项目角色。`access`、`rotate`、`tick` 和 `export` 必须指定新的私有输出路径；前三者预占文件，若请求失败保留空文件，核实后台状态再处理，不盲重放。

| 操作 | 输入要点 |
|---|---|
| me / projects / workspace | 前两者空对象；me 的 naccount 表示当前站点可发起登录；工作区用 project，仅管理员显式传 `includeRunners: true` 时返回含共享节点的 runners |
| dispatch | 管理员从节点所属项目提交 project、节点 id、revision（初值 0，后取 dispatchRev）、paused 和完整 sharedProjects（至多 8 个其他私有项目 ID）。只适用于有效的可信本地节点；暂停不打断现有租约，忙时不可撤回共享。过期版本返回 409 |
| naccount | 管理员 Bearer 一次性绑定公共客户端：clientId、callback，见运行手册 |
| naccountadmin | 仅限本站 HTTPS 管理员 Bearer。`{}` 查询 rev、bound、active；提交 rev 和精确 subject 绑定唯一站点管理员，subject 为 null 撤销。浏览器会话不可调用 |
| project / access / revoke | name、language、public；project、name、role 和能力；撤销用 id |
| draft / edit / publish | project、problem；编辑读取用 id；保存已有草稿带 id 和 rev；审核用 id 和 rev |
| arena / freeze / board | version、title、mode、sharing、start、end、limit、rounds；冻结和排名用场次 id |
| lineage / rotate / audit | 提交 id；身份 id 和 rev；project、可选 before 和 limit |
| shard / readshard | project 和 cases；分片 id |
| submit | arena、language、files、params、parents、note、stage |
| problem / job / source / cancel | 各自版本或提交 id |
| final / archive / export | 分别用正式提交 id、终测 id、归档 id |
| research / tick / proposal / pause / resume / stop | 见运行手册；查询详情用 workspace |

`node tools/mcp.js` 使用 stdio，提供项目与工作区查询、题面、草稿、提交、评测报告、源码、取消、榜单和导出工具。使用专用 member、author 或 agent 凭据，不向 Agent 暴露管理员密钥。MCP 不提供签发、发布或云写操作。

CLI 导出核验源码摘要，生成 `src/` 和含参数、SDK、依赖、接口、验证记录的 `forge.json`。这是源码交付而非可信签名；运行前审核。独立消费例见 `examples/supply_consumer/plan.py`，仅针对已审核的 F002 Python 解，不要用它在宿主机执行任意参赛代码。
