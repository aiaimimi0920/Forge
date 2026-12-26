# 题目工程、评测与编程接口

## 两种题目来源

可以直接使用 UTF-8 单文件 JSON，也可以把题面、SDK、测试集、裁判和参赛代码拆开。参照 `examples/project`。`forge.problem.json` 的 `assets` 明确列出 `statement`、`cases`、可选 `checker` 和各语言的 `sdk` 文件名；SDK 相对于 `sdk/<language>/`，`solution.json` 的 `sources` 相对于 `src/`。打包只读清单，不扫描相邻文件、不执行生成器。示范工程的所有用例是公开夹具，正式私有数据应另行生成并留在私有目录。

```powershell
node tools/forge.js pack examples/project private/problem.json
node tools/forge.js solution examples/project private/solution.json
python -B -m runner.local private/problem.json private/solution.json
```

先创建 `private` 目录，且输出路径必须尚不存在。示例 `solution.json` 的 arena 是占位 UUID，提交前替换成真实场次 ID。使用 CLI 的 `draft` 时把打好的题目放入 `{"project":"项目UUID","problem":{...}}`；Web 导入直接使用内层题目。写草稿时省略语言会采用项目默认语言；演示生成器除 F001 外应导入 Python 项目。

### 发布前验题

出题人在可信且已准备好评测镜像的本机运行，选一种输入方式即可：

```powershell
node tools/forge.js verify examples/project
node tools/forge.js verify private/problem.json private/solution.json
node tools/forge.js verify private/F002/problem.json private/F002/improved.json private/F002/wrong.json
```

- 工程目录同时读取 `forge.problem.json` 和 `solution.json`；JSON 模式接收未分片题包、参考解及可选错误解。解法格式同提交，`arena` 可省略。省略题包 `languages` 时用参考解语言，发布前请核对项目默认语言。入口、允许语言及 SDK 路径冲突检查与正式提交共用。
- 仅支持允许本地执行且未指定节点的 `standard` 环境非基准题，`repeat=steps=1`，每点时限最多 30 秒。验题会检查并固定本机 Docker 连接，分别在沙箱构建两份解法，不请求 Forge API，不自动拉镜像。请勿把含正式、终测或泛化数据的文件交给参赛者。
- 必须具备样例、开发、正式、终测和泛化五类用例。参考解按题包顺序执行，首个失败报告原序号、测试集和状态，不回显源码、输入、输出或裁判诊断。通过表示判题器接受且评分指标完整，不证明最优性。提供错误解时，按正式集内顺序检查，必须出现 `wrong`；全通过、编译错误、运行异常、超时或基础设施异常都算验题失败。失败退出码为 1。未提供错误解时不验证区分度。

**网页草稿验题**使用相同的题型、时限、五类测试集和判错规则，支持分片草稿。与离线命令的区别：

- 从“题库与版本 → 工作草稿”发起。仅管理员和同项目的草稿作者可操作；作者验题只能使用本人上传的分片。可直接输入单文件源码，或用完整解法 JSON 指定多文件、SDK 入口或参数。两份解法共用一次请求的 8 MiB 上限。
- Forge 将解法保存为私有快照，只向项目授权的受信任本地节点逐点派发，可能在不同机器上运行。不调度云节点、不触发云扩容、不占用比赛提交次数、不上榜。没有匹配节点时可取消；关闭页面不会取消任务。取消使租约失效，不保证已启动的容器立即停下。
- 参考解每轮最多 3 个有效租约，同一节点一次只领一个点。首个名额按队列顺序，其余名额让位于可领取的比赛任务。收到失败回执后，不再派发该点之后的用例，撤销后续租约；等更早的点完成或重试后，按题包顺序报告首个失败点。通过数统计已收到的成功结果，不表示连续通过的前缀。全部通过才计算正式集加权得分，再按顺序串行验证错误解。
- 查询中的 `inFlight` 是当前有效租约数，`retries` 是实际重派次数，`checkingPrefix` 表示已发现失败、还在核对更早的点。没有有效租约时，查询接口按当前阶段的语言和节点最近上报情况提示 `waiting`（未接入、能力不符、暂停、离线、环境不符、忙碌或等待领取），不返回节点标识。`durationMs` 为已计入结果的各点运行时间之和，不是墙钟耗时。
- 运行时，短租约剩余不超过 20 秒、普通租约不超过 35 秒时，`renewalSeconds` 提示待续约点中最短的剩余秒数，正常续约后可消失。`overdue` 只统计租约已经到期、尚未处理的迟报点，不含节点主动报告的基础设施错误。二者没有对应点时省略，不代表程序超时或验题失败。重派后旧心跳和旧结果均无效。
- 标准题表单支持从参考解失败报告定位到原题包对应行，重新读取草稿并核对验题 ID 后才跳转。高级 JSON、分片题和错误解不提供表单定位；报告本身不携带测试数据。
- 发起时校验并递增草稿修订号。一次只允许一轮验题，运行期间不能修改或发布。重新保存草稿后旧报告失效，重新验题时需再次提供解法。报告仅展示进度、参考解正式集加权得分、累计运行时间及判定等摘要，不返回源码、输入输出或节点诊断。
- 管理员审核时可查看本轮结果，分片题在最后一片汇总。未验题时仅提示测试集覆盖情况。验题失败或取消不会禁止管理员手动发布；验题不能替代人工审核或独立终测。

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

`node tools/forge.js <操作> [输入.json 或 -] [输出路径]`。本地 pack、solution、validate、verify 不需要鉴权。其他操作与 `POST /api/<操作>` 同名，JSON 请求体；客户端从环境读 `FORGE_URL` 和 `FORGE_KEY`。参数用文件或标准输入传递。对外只配置所需项目角色。`access`、`rotate`、`tick` 和 `export` 必须指定新的私有输出路径；前三者预占文件，若请求失败保留空文件，核实后台状态再处理，不盲重放。

| 操作 | 输入要点 |
|---|---|
| me / projects / workspace | 前两者空对象；me 的 naccount 表示当前站点可发起登录；工作区用 project，仅管理员显式传 `includeRunners: true` 时返回含共享节点的 runners |
| dispatch | 管理员从节点所属项目提交 project、节点 id、revision（初值 0，后取 dispatchRev）、paused 和完整 sharedProjects（至多 8 个其他私有项目 ID）。只适用于有效的可信本地节点；暂停不打断现有租约，忙时不可撤回共享。过期版本返回 409 |
| naccount | 管理员 Bearer 一次性绑定公共客户端：clientId、callback，见运行手册 |
| naccountadmin | 仅限本站 HTTPS 管理员 Bearer。`{}` 查询 rev、bound、active；提交 rev 和精确 subject 绑定唯一站点管理员，subject 为 null 撤销。浏览器会话不可调用 |
| project / access / revoke | name、language、public；project、name、role 和能力；撤销用 id |
| draft / edit / publish | project、problem；编辑读取用 id；保存已有草稿带 id 和 rev；审核用 id 和 rev |
| verifydraft | 草稿 id、rev、reference 和可选 wrong（解法对象）；返回验题报告，id 为本轮验题 ID |
| verification / cancelverify | 验题 id；查询或取消当前草稿关联的验题，返回报告摘要；也可通过 edit 的 report 找回 |
| arena / freeze / board | version、title、mode、sharing、start、end、limit、rounds；冻结和排名用场次 id |
| lineage / rotate / audit | 提交 id；身份 id 和 rev；project、可选 before 和 limit |
| shard / readshard | project 和 cases；分片 id |
| submit | arena、language、files、params、parents、note、stage |
| problem / job / source / cancel | 各自版本或提交 id |
| final / archive / export | 分别用正式提交 id、终测 id、归档 id |
| research / tick / proposal / pause / resume / stop | 见运行手册；查询详情用 workspace |

`node tools/mcp.js` 使用 stdio，提供项目与工作区查询、题面、草稿、提交、评测报告、源码、取消、榜单和导出工具。使用专用 member、author 或 agent 凭据，不向 Agent 暴露管理员密钥。MCP 不提供签发、发布或云写操作。

CLI 导出核验源码摘要，生成 `src/` 和含参数、SDK、依赖、接口、验证记录的 `forge.json`。这是源码交付而非可信签名；运行前审核。独立消费例见 `examples/supply_consumer/plan.py`，仅针对已审核的 F002 Python 解，不要用它在宿主机执行任意参赛代码。
