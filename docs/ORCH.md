# Forge 使用 Orch 计算单元

## 职责和切换

Forge 只负责出题和发布、验证、提交、实验、评测语义、成绩和榜单。计算单元来自 Orch；在工作区请求 `includeUnits: true` 时返回 `units`。用户可以按策略筛选、指定已授权单元，但不能在 Forge 注册机器、开启云主机、下发命令或覆盖节点授权。`evaluator/` 是题目评测器，不是后台代理，不向 Forge 领取任务。开发者本地自测不会变成线上兜底执行器。

旧 Runner、独立节点池、调度器、云管理、注册凭证、SSH 启动工具和原管理页均不再使用。不做双写、回退、旧库迁移或历史凭证导入。SpringBok 更新仍备份并保留现有存储，不清库；旧机器记录不参与调度。`ACCEPTANCE.md` 中切换前的记录只作历史对照。

## 绑定项目

1. 用 Forge 的正常身份流程建立项目，取得项目 UUID。每个项目单独生成 32 字节随机值，编码为 64 个小写十六进制字符，即 `binding`。仅 Orch 控制器保留此原文。对 **这 64 个字符的 UTF-8 字节** 求 SHA-256，结果编码为小写十六进制，不能先解码为 32 字节再求摘要。
2. 在受信管理进程内以站点 `FORGE_ADMIN_KEY` 作 Bearer，禁用重定向，不带 Origin 或 Cookie，向 `POST /api/orch-binding` 发送 `{"project":"<UUID>"}`，读取 `{project,rev,enabled}`。初始版本为 0，默认禁用。携带同一 `project`、刚读取的 `rev` 和 `sha256` 摘要写入或轮换，`sha256: null` 撤权。冲突时先复查，不能盲重试。轮换与撤权同时使旧目录失效；另在 Hub 核查并取消在途任务。密钥与摘要不进入前端、命令行、日志或版本库。普通用户及旧机器凭证不能调用服务接口。
3. 按相邻 Orchestrator 仓库 `docs/FORGE_COMPUTE.md` 配置可信节点并使用 `Install-Controller.ps1`。在 Orch 设置核对应用项目、节点和并发后单独授权，常驻进程使用 `/auth/application`，不使用一小时 CLI 令牌。节点密钥和 Hub 令牌都不交给 Forge。授权只允许本地评测，不授予云管理权限；默认等待人工审批，只有明确开启专用评测自动审批的环境才可安装无人值守任务。
4. 打开项目检查单元名称、在线状态、语言、镜像配置、内存和标定；提交一个已知答案，再核对每点状态、对应 Hub 任务、最终成绩和榜单。更改运行参数再次提交时，应重新执行，不应复用答案。

## API 与故障处理

服务端 `POST /api/orch` 使用 `Authorization: Bearer <binding>` 和 `X-Orch-Project: <project UUID>`，不接受来自浏览器的节点管理指令。见 `server/orch.js`、`server/units.js`、`server/evaluation.js`。

有领导租约的控制器可在发布目录时携带与项目一致的 `wake`。Forge 在业务写入成功后异步发送空通知，仅可唤醒对应的 Orch 应用控制器；不传源码、成绩、项目绑定或 Hub 令牌。轮换或撤销绑定同时清除通知凭据；通知失败不回滚业务，控制器仍定期续租、核对游标。预览实例不向生产发通知。

| 操作 | 边界 |
|---|---|
| `probe` | 校验绑定，不接管调度权，不发布单元 |
| `sync` | 发布目录并竞争 20 秒控制权；按修订游标跳过未变化的任务。目录约 10 秒刷新，30 秒过期，不推进真实心跳 |
| `begin` | 校验任务及目录版本、空槽和测试点，单个标准作业可同机一次原子领取最多 4 点。基准独占，分段、验证和重试逐点处理 |
| `attach` | 审批前持久化 Hub 任务 ID 和加密传输 ID，接管时按原 ID 续接，不新建执行任务 |
| `renew` / `progress` | 只更新当前有效关联的租期或检查点，不接受过期执行器覆盖新进度 |
| `complete` / `cancel` | 校验关联，记录结果或撤销；评测错误与基础设施故障分开，只有有效结果进入成绩聚合 |

业务记录中的 `leases`、`attempts` 和 `unitId` 用于防止并发重复记分、展示来源和恢复执行，不是一个可供节点直接领取任务的队列。若任务久候，先查绑定、控制器进程、目录新鲜度和审批，再对照 Hub 任务状态及测试点尝试。若分段回执丢失，只从 Forge 已保存的检查点继续；不要人工伪造完成或清理旧账本。云预算和启停只能在 Orch 端排查。

## 可重复的本机验收

两个仓库须同级，预先安装依赖、Node.js ≥22.19、Python 3.12、Docker Linux 容器并备好 `rust:1.98.0-bookworm`。先按 Orchestrator 手册构建调试版 `orch-daemon` 和 `orch-node`。下面的命令在 Forge 根目录运行，临时目录设在本机可丢弃空间。

```powershell
npm test
python -B -m unittest discover -s tests
python -B -m tests.isolation
npm run e2e
$env:E2E_UNITS='2'; $env:E2E_EXTRA='1'
node tests/orch-e2e.js
$env:E2E_EXTRA=$env:E2E_UNITS=$null
$env:E2E_POINTS='100'; $env:E2E_SLOTS='2'; node tests/orch-e2e.js
$env:E2E_POINTS=$env:E2E_SLOTS=$null
$env:E2E_UNITS='2'; $env:E2E_RESTART='1'; $env:E2E_DISCONNECT='1'; $env:E2E_WARMUP='1'
node tests/orch-e2e.js
$env:E2E_UNITS=$env:E2E_RESTART=$env:E2E_DISCONNECT=$env:E2E_WARMUP=$null
```

`tests/orch-e2e.js` 运行真正的 Forge Worker 处理函数（本机 SQLite 模拟 D1、内存对象存储）、原生 Hub/节点和真实 Docker。两次提交各 2 个点，从出题到榜单；`tests/orch-extra.js` 另验指定节点的 C++ 大输入分块、二进制复用、交互题、检查点保存后丢失回执由另一节点从第 2 段续算，以及撤销待审批任务。业务单测中 `tests/orch-fixture.js` 使用合成目录，不能代替原生联调。通过 Loom 派发至 Otter 的额外命令和任务 ID 见 Orchestrator 的 `docs/FORGE_COMPUTE.md`。

仅为复现历史对照，可将历史提交的指定文件导出到新的临时目录；它们不是生产依赖，不启动旧常驻服务。示例使用 PowerShell：

```powershell
$base = Join-Path $env:TEMP ('forge-baseline-' + [guid]::NewGuid())
git archive --format=zip --output="$base.zip" 5b93a8dda946dd1d75e8640f56703730ca65218d server runner migrations package.json web tests/database.js
Expand-Archive -LiteralPath "$base.zip" -DestinationPath $base
node tests/historical-baseline.mjs $base
node tests/orch-e2e.js
```

## 2026-12-30 联合验收记录

本机同一镜像 `sha256:a3535ab419a167bf1c5acc0ea5d536c358152a9fb8dd8504068ef24bb0f4a1f1`，Python 提交仅改变 `seed`。每行两次提交，共 4 点；耗时为提交到完成，排队为首次取得测试点之前，不含后续 Hub、审批、传输和容器启动。旧版按实际跳过构建的次数统计，新版按命中记录统计，均非答案复用。

| 链路 | 两次耗时 ms | 两次排队 ms | 免重复构建 | 总耗时 ms | 点/秒 |
|---|---:|---:|---:|---:|---:|
| 对照 1：旧单机 | 1588 / 1049 | 252 / 55 | 3/4 | 2637 | 1.52 |
| 对照 1：Orch 单机 | 2590 / 1905 | 13 / 6 | 3/4 | 4495 | 0.89 |
| 对照 2：旧单机 | 4979 / 1879 | 418 / 103 | 3/4 | 6858 | 0.58 |
| 对照 2：Orch 单机 | 3925 / 2930 | 32 / 11 | 3/4 | 6855 | 0.58 |
| Orch 双进程节点 | 2294 / 1343 | 12 / 12 | 2/4 | 3637 | 1.10 |
| Orch → Loom → Otter | 5839 / 4164 | 39 / 20 | 3/4 | 10003 | 0.40 |

两组对照中首次排队缩短，但一组总耗时增加约 70%，另一组接近持平。样本少，不能据此宣称吞吐提升；双节点各自冷启动一次。后续复测应分看 `submitMs`、`eventMs`、`blocks`、`samples` 与端到端耗时。标定工具在本机得到 `sum_squares_v2` 中位数 1067.29 ms，MAD 86.43 ms，不能作为其他机器的标定值。

上表仅是早期同机对照。后续 0.0.25 候选版另验：原生 Hub 单机双槽 100 点，实测 Hub 并发 2，分批领取、逐页回读、独立任务 ID 和榜单均通过；强停控制器后复用原任务，强停节点后存活节点补齐测试点。PC1 与 PC2 通过真实 Loom LAN / Otter 隔离身份完成 16 点，含三语言预检及 C++ 跨机缓存测试。上述均不接触线上成绩。面板的单点预估以本项目近期整机耗时均值乘以管理员配置的每小时微单位费率，不代表账单；未设定费率或没有样本不估价。
