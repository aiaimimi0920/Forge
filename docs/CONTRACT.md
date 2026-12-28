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
- 管理员可用 `timingnodes {id}` 查询当前草稿修订和可用计时节点，`timingdraft {id,rev,node,title,repeat}` 从同一份已通过验题的快照另建私有草稿。两步都检查验题归属、快照及本项目可用的在线可信本地节点（含共享节点），要求支持全部允许语言及运行环境。创建时重新检查修订与节点；`repeat` 为 3–10 的整数。保留题型、分片、计分规则和测试集，只改变标题、可见性和计时设置（`policy:dedicated`、指定节点和重复次数）。不复制验题报告，不触发发布、执行、校准或预热。副本需另行审核、建场、提交，原场次成绩不变。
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

`job {id,poll:true}` 用于报告轮询，省略 `poll` 保留原行为。排队和执行中跳过测试点明细读取，不返回 `details` 和 `next`；任务结束后按原权限返回请求页。只有通过原有访问检查的提交者和管理员能看到 `progress`，开放源码不开放调度状态。该摘要不包含节点标识、租约令牌、用例索引或诊断。

- 顶层 `queueMs` 也只对提交者和管理员的轮询可见。尚在排队时为创建至本次查询的毫秒数；首次派发时随租约写入，后续用例、重试和交接均不重置。已开始但没有记录的旧提交、领取前取消的提交省略该字段；`0` 表示同毫秒领取。
- `retries` 是累计再次领取次数，终态仅保留此计数。活动任务的 `inFlight` 是有效租约数，`retrying` 是其中正在重评的点数；`renewalDue` 表示有租约临近到期。`overdue` 表示超时未回报，`infraPending` 表示环境异常后待重派，均不直接增加已处理数。除 `retries` 和 `inFlight` 外，零值和假值省略。
- 仅在活动任务没有有效租约时查询可调度节点，`waiting` 为 `unavailable`、`mismatch`、`paused`、`offline`、`environment`、`busy` 或 `ready`。这是当前调度范围内的快照，不承诺排队顺序、重试成功或更换物理机器。
- `execution` 仅向提交者和管理员汇总已计入的回报。`nodes` 为不同节点身份数，并非物理机数；`mixedEnvironments` 表示存在多个不同的自报环境。没有回报或无法确认来源时省略。新通过的提交同时在工作区摘要提供这两项；旧记录可在报告轮询时按实际回报计算。普通成员的开发测试明细保留诊断和测量，不含 `runner`、`environment`。
- `dispatch` 仅在管理员轮询有执行记录的评测时返回。`nodes` 按节点列出 `id`、当前可查的 `name`、`completed`、`passed`、`active`、`overdue`、`infraPending`。`handoffs` 按 `from`、`to`、`reason` 合并计数 `count`；`expired` 表示原租约超时，`infra` 表示原节点回报环境故障。只在新租约成功落库时记录，原节点重试时两端相同。无令牌和测试点内容，不受明细分页影响，不根据旧重试次数推测节点。
- `dispatch.nodes[].startupTimeouts` 是该节点在本次提交中已受理的沙箱启动超时次数，零次或无历史记录时省略。仅计 `infra` 且诊断全文为 `sandbox startup deadline exceeded` 的回报，从等待重派到补评完成均保留。租约过期、答案超时和被拒绝的重复回执不计。它是节点上报的故障计数，不是独立硬件诊断；不改变 `infraPending` 或 `handoffs` 的含义，不保存被重试回报的诊断原文。

## 评测约定

- 数据契约见 `server/schema.js`；请求最大 8 MiB、题目至多 256 个用例、每份源码 1–100 个文件。用例包含 `tier`、`input`、可选 `expected`、`group` 和正权重 `weight`。单次执行上限 1 小时、32–4096 MiB；编译使用单独限额。题目和源码以内容摘要保存，编辑草稿不会修改已发布版本。
- 默认入口为 `main.py`、`main.rs` 或 `main.cpp`。Python 可导入同目录模块；Rust 由 rustc 编译入口；C++20 编译全部 .cpp。函数、库或有状态接口由题目 SDK 提供入口和适配，不允许覆盖适配器。参数以 `FORGE_PARAMS` JSON 传入，不注入平台凭据。不是任意构建脚本或联网包管理器。
- 标准题按空白分词，逐词严格比较。有裁判时在另一个容器运行 Python。普通裁判读一行 JSON `{"test":用例,"output":选手输出}`，只输出一个 JSON 对象，如 `{"valid":true,"score":80,"metrics":{"cost":5}}`。不合法返回 `{"valid":false}`。自定义目标必须提供有限数值，建议先跑样例和反例。
- 交互、在线和模拟题裁判先读一行用例 JSON，再逐轮发 `{"send":"本轮可见的一行"}`，每轮从选手读一行，最终发判决。选手使用行协议并及时刷新，仅接收裁判明确发送的内容。基准题固定节点、先预热，再测至少三次；运行时间包含进程启动，不能当函数级微基准。
- 样例对能看题面者可见，开发集仅对项目成员可见。开发评测含样例和开发集；正式评测仅用 official，按 total 或 group 返回受限反馈。final 和 general 在独立任务中分别计算，只有管理员查看完整泛化结果。公开榜不包含未完成、失败、开发评测或终测。
- 单例取重复测量中位耗时、峰值内存、平均得分和 CPU；跨例按权重平均，内存取最大。p95、p99 是各例分位数的加权平均，不是总体分位数。Pareto 使用题目声明的 min/max 方向，保留并列点。
- 工作台和历史报告使用当前可见的提交摘要，按提交人、场次、题目版本、语言和阶段分别比较。仅纳入更早提交且在本次提交时已完成的通过记录；不比较独立终测。各指标分别取优，优先采用题目指定方向，未指定时得分取最大、耗时/CPU/内存取最小。这是展示逻辑，不改变排行榜或评测判定。
- 趋势按提交时间升序显示最近 9 次符合条件的记录和本次，历史最佳仍从全部符合条件的记录中选取。载入历史最佳走原有源码读取与草稿确认流程，不创建提交。
- 手动对比仅可选择工作区可见的两个不同提交，源码分别鉴权。仅同场次、题目版本、语言、阶段的两次开发或正式通过记录显示指标差值（候选减基准）。逐文件对齐行，去除相同首尾后若对齐表超过 100 万格，改为展示整个变更区间并提示；每页最多 60 行，行号分别对应原文件。
- 固定节点复测仅限管理员。`experiments {base,candidate}` 返回可选本地节点、总执行次数及该有序组合最近 5 份记录；`startexperiment {base,candidate,node}` 重新检查两个不同的同项目、同场次、同版本、同语言正式通过提交和节点能力。仅允许本地可执行、无 checker、单段的 `standard` 题，最多 32 个正式点，`timeMs <= 30000`。每个节点（含跨项目共享）和每个有序组合同时最多一个活动复测；启动与身份修订检查、排他准入、审计原子提交。`experiment {id}` 查进度或结果，`cancelexperiment {id}` 作废活动租约。接口不返回源码、测试点、环境标识、诊断或令牌。
- 独立 `experiment` 记录使用原始源码和题目快照，锁定启动时的节点及上报环境，保留题目硬性限制，恢复中的链路不领复测。沿用单槽租约及最多三次尝试，逐次让位于普通任务和验题。每轮按正式点顺序运行，每点两份答案各测一次（仅在复测任务覆盖 `repeat=1`），四轮依次 AB、BA、AB、BA。非满分或执行失败不生成结论。只保留成功测量的耗时和峰值内存，不创建提交、不占比赛额度、不修改榜单或自动触发终测、归档。
- 每轮按原测试点权重平均耗时，四轮取中位值和范围，内存取各自全程峰值。降幅为 `100 × (1 − 候选中位值 / 基准中位值)`，计时无效时为 `null`。只有源码文件或参数不同、无重试、每次耗时均为正、候选四轮均胜且最慢一轮仍快于基准最快一轮、降幅至少 5% 才提示提速；峰值内存不增加并且题目同时包含终测和泛化集才建议独立终测。这是筛选规则，不是统计显著性证明或独占算力保证。
- `timing {base,candidate}` 只允许管理员或两份提交共同的所有者在上述可比范围内查询。根据实际计入的回报区分同节点且上报环境一致、不同节点、同节点环境变化、混合执行或证据不足。节点指 Runner 身份，上报环境并非硬件证明；分段重试不认定为同机。只返回分类、固定节点与预热标记、配置次数及两边的汇总抖动，不返回节点或环境标识、逐点结果。抖动是各点重复耗时总体标准差的加权平均，不是整份提交的标准差或置信区间。单次运行或缺失有效测量时返回 `null`。该接口不改分数、榜单或配额。
- 开发测试的普通判题按 Python `str.split()` 语义定位首个差异，实际输出最多保留 2,000 个 Unicode 码点。预览可能截断时，不把末尾未显示的内容判成缺项。单页资源提示只比较该页通过点，失败回执的零占位值不作实测数据展示。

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

### Python 语法检查复用

本地短租约的 `claim` 响应可带 `pythonChecked: {job, sourceHash, environment}`。仅限 `dev` 或 `official` 的 Python 普通提交，题型和配置均为 `standard`、单段、非基准策略。该点须首次领取，且控制面已收到同一提交至少一个 `ok` 用例，记录的环境摘要与领取方一致。并行领取时如果尚未收到成功回报，不等待其他节点。验题、终测、复测、重试均不发此提示。

Runner 核对 45 秒租约、任务、源码摘要和本地镜像与依赖配置摘要，要求执行镜像固定为 `sha256:` ID。提示缺失、格式异常或不匹配时沿用原构建和缓存流程。提示只在本地缓存未命中时省去 `main.py` 语法检查，按本次源码、SDK 和参数重建执行请求，不写入本机缓存、不新增 `X-Forge-Warm` 标签。每个用例仍需新沙箱执行并独立判分。环境摘要不是硬件证明或授权依据。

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
| directorsession | 管理员或同项目 director，`{id,run,action}`。`run` 是每次启动生成的独立 UUID；`action` 为 `start`、`beat`、`release` 或 `failed`。成功返回 `{ok:true}`，占用或过期冲突为 `409`。 |
| researchstatus | 仅管理员，`{id}` → `{id,strategy,state,phase,alerts,idleSeconds?,director?,deadline,reason?,submitted,settled,reservedUntil?,pinned?,latest?,pair?}`。最近提交 `latest` 和待结算复测 `pair` 有进度，`latest.dispatch` 仅汇总执行节点和接管，不返回许可、环境、题面或源码。 |
| researchnodes | 仅管理员，`{arena,language}` → `{nodes:[{id,name,busy}],total}`。`total` 是每组复测执行次数，不含重试。 |
| researchcheck | 管理员或同项目 director，`{id}` → `{strategy,state}`；Agent 任务另含 `issues`、`deadline`、`node`（none/idle/busy/unavailable）、按配置顺序的 `slots:[{model,active,remaining}]`、可确定时的 `next`（从 0 开始）、剩余 `tokens/micros/submissions` 与单轮 `callTokens/callMicros`。只读，不返回许可、题面、源码、身份标识或节点环境。 |

**运行提醒**：管理员 `workspace.tasks[]` 和 `researchstatus` 共用 `alerts` 字符串数组，空数组表示未触发提醒。`stale/failed` 指 director，`queue/quiet` 指当前正式评测或自动复测，`closing` 指等候收尾，`unconfirmed` 指生成用量待核对。缺关联场次或提交、历史数组的残缺记录在列表中标记 `incomplete`，不提供操作。`idleSeconds` 仅在详情中返回，指排队时间或首次领取、最近有效进展以来的秒数，优先使用当前复测；未记录进展时间的旧执行不推断。内部 `watch` 不进入提交视图。提醒不续约、不结算、不改变提交时限。

**会话与接续**：管理员工作区任务和运行详情中的 `director` 仅含 `{status,seen}`，状态为 `online/stale/stopped/failed`，`seen` 为服务端毫秒时间戳。未上报时省略。会话绑定任务、操作者和 `run`，60 秒超时。在线期间所有 `tick` 必须带匹配的 `run`；过期会话不能续约或推进。心跳不改任务修订号。暂停与取消原子终止会话；`proposal` 仍按原签发者、许可、期限和预算校验，不依赖新会话。`--check` 不创建或续约会话。

**两阶段推进**：`tick {id,run,prepare:true}` 不是只读检查。它正常推进参数搜索、结算上一轮、安排复测或结束任务；需要生成时仅返回 `{state:'prepare',rev,model,maxTokens,maxMicros,deadline}`，不签发许可。director 完成本机核对后调用 `tick {id,run,ready:{rev,model}}`，任务修订或当轮请求模型不符返回 `409`。两阶段均核对固定复测环境，不可用时返回 `{state:'waiting',reason:'nodeUnavailable'}`。无在线会话时可省略 `run`，旧调用方仍可使用单阶段 `tick {id}`，它不包含本机接入检查。`prepare` 和 `ready` 互斥；本机检查不是服务端对供应商的认证。

**Agent 生成计量**：`tick` 的 `generate` 响应携带 `meterVersion:1`，director 移除此标记和许可后再调用模型。仅当版本为 1 时，`proposal` 可在原有 `tokens`、`micros` 之外附带 `meter:{model,reportedModel?,inputTokens,outputTokens,rate:{input,output}}`。`model` 是选定的请求模型，不能是 `auto`；显式指定时须等于本轮配置。`reportedModel` 仅记录返回名。输入用量、输入费率为非负安全整数，输出用量、输出费率为正安全整数。服务端校验 `tokens = inputTokens + outputTokens`、`micros = ceil((inputTokens × rate.input + outputTokens × rate.output) / 1000000)` 及单次上限。仅回报总数仍受原预算约束。

管理员 `workspace.tasks[]` 的 `usage[]` 按成功入队的提案记录 `{round,agent,tokens,micros,meter?}`，`round` 从 1 起，对应 `jobs[round-1]`，不能用明细数组下标关联旧任务。入队、轮次、计量与提交配额在同一事务中保存。存在待回执或用量不明的许可时，另有 `reservation:{agent?,tokens,micros,until?}`，不返回许可密钥。`spentTokens` / `spentMicros` 为已占用总额，**包含**此预留。`reason:unknown` 不等于已确认扣费。升级前的轮次可能只有累计数，没有分项。

`research` 可选 `retest:{node,limit}`，默认关闭。开启后在单种子耗时最小化任务中，以 `screen.leader` 为基准、`screen.used` 计已准入组数、`screen.stale` 计连续未改善轮数。自动复测与任务修订、计数和节点准入原子提交，最多 10 组。等待原环境时 `screen.waitingNode` 为真，已入队未结算时 `screen.pending` 指向复测记录。`tick` 等待时只返回 `{state:'waiting'}`。`history[].review` 记录每轮判定；结束原因新增 `retestLimit` 和 `retestStopped`。复测不触发 `final` 或 `archive`。

`research` 指定 `relay:true` 才启用接力。要求 `strategy:'agent'`、`sharing:'collab'` 的场次、指定 `language`、无 `base`、至少两个不同身份、`independentRounds ≥ 1` 和自动复测。独立阶段 `tick` 的生成许可没有 `relay` 字段；接力阶段附带 `relay:{parent,outcome}`，`outcome` 为 `baseline` 或 `faster`，后者另含 `wins` 和百分数 `reduction`。`references[0].id` 为 `parent`，不能由原作者接手。`proposal.parents` 漏掉指定父版本或包含未经许可的版本均返回 `403`，不消费许可、不重新预扣预算。独立阶段身份被撤销、没有满分基准或没有合格接手者可分别以 `identityRevoked`、`noBaseline`、`noChallenger` 结束。已发出且用量不明的许可仍按 `unknown` 处理。

同场次的开发测试和正式提交共用个人额度。提交在源码快照写完后按任务创建时间核对赛期，在同一数据库事务中检查冻结、扣减名额、创建任务并记录审计；研发提交同时检查研发任务版本。超额返回 `429`，赛期不符、冻结或版本冲突返回 `409`。响应丢失时先核对工作区，不自动重发。榜单仅包含成功的正式提交；同分时按创建时间升序，同一毫秒按提交 ID 升序。

`node tools/mcp.js` 使用 stdio，提供项目与工作区查询、题面、草稿、提交、评测报告、源码、取消、榜单和导出工具。使用专用 member、author 或 agent 凭据，不向 Agent 暴露管理员密钥。MCP 不提供签发、发布或云写操作。

CLI 导出核验源码摘要，生成 `src/` 和含参数、SDK、依赖、接口、验证记录的 `forge.json`。这是源码交付而非可信签名；运行前审核。独立消费例见 `examples/supply_consumer/plan.py`，仅针对已审核的 F002 Python 解，不要用它在宿主机执行任意参赛代码。
