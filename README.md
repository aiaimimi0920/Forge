# Forge · 算法熔炉

面向工程问题的竞赛、评测和算法研发工作台。当前是 **0.1.0-dev.1 开发版**，不是 V0.1.0 正式发布。仓库仅包含平台源码、文档、合成测试和原创示范题，私有题库与运行数据独立存放。

[题目与接口](docs/CONTRACT.md) · [研发与部署](docs/OPERATIONS.md) · [NAccount 接入](docs/OPERATIONS.md#naccount-接入) · [验收记录与缺口](docs/ACCEPTANCE.md)

正式站点：[forge.aiaimimi.com](https://forge.aiaimimi.com)。Runner、CLI 和 MCP 显式设置 `FORGE_URL=production` 时使用此 HTTPS 原点，未设置仍指向本机，避免误将测试数据发往生产。平台仍为开发版。

## 本机试用

在仓库根目录执行。准备 Node.js ≥22.19、Python 3.12 和能运行 Linux 容器的 Docker。控制面不要求 Docker；只有本地评测和对应测试需要它。开发库和对象存储都在本机 `.wrangler/`。

```powershell
npm ci
node tools/init.js
npm run db
npm run dev
```

**网页只支持 [NAccount 登录](https://forge.aiaimimi.com/auth/login)**。管理员和项目成员使用同一入口，账号还需获得 Forge 授权。不要向网页、聊天或日志提供任何密钥。

`tools/init.js` 仅首次运行，不覆盖已有 `.dev.vars`。升级前先备份，运行 `npm run db` 应用待处理迁移，不重建数据库。默认 [本机工作台](http://127.0.0.1:8791) 仅提供访客页面与本地 API；未配置 NAccount 时登录禁用。真人开发联调需单独登记 HTTPS 站点和客户端，不复用生产回调，不对局域网开放 Wrangler 端口。

### 直接体验八题

先确认已在本机准备可信镜像 `rust:1.98.0-bookworm`，包含 `python3`、`g++`、`rustc`；Runner 使用 `--pull=never`。另开本机终端，运行：

```powershell
docker image inspect rust:1.98.0-bookworm --format '{{.Id}}'
npm run e2e
```

测试通过正常接口建私有项目，生成八份题目、审核发布、开赛、提交改进解、隔离实评、核对榜单，并对 F002 另做终测、泛化、归档和导出。测试不向生产写入，也不会常驻 Runner；结束时撤销本次测试授权，保留项目和成绩。每次运行都会建新项目。随后可运行 `node tests/browser.js`，用本机 Chrome、离线签名身份和演示项目的内存副本检查七个工作区。

### 自己开一场比赛

以下网页操作需要已绑定管理员的 HTTPS 站点。先用 NAccount 登录；节点和程序使用独立的项目 API 密钥。

1. 新建私有项目。在“节点与授权”签发 `runner`。仅对自己控制且能接触私有源码和隐藏测试的主机设置 `trusted: true`。将只显示一次的节点密钥通过私有环境变量 `FORGE_KEY` 传给独立进程，**不要用管理员密钥运行节点**。本机默认地址即可，远程需指定 HTTPS origin `FORGE_URL`。F005 还需管理员批准 `calibrated: true`，在空闲节点上运行 `python -B -m runner --calibrate standard` 并确认结果稳定。
2. 在节点执行 `python -B -m runner`，按 Ctrl+C 停止；`--once` 最多领取一个用例。没有合适节点时保持排队。测试生成的 F005 已固定到原测试节点；若要重跑需以新校准节点 ID 重新发布并创建竞赛。
3. 在项目根运行下列命令。生成器写入忽略目录，不覆盖旧数据。F005 还要在编号后传节点 UUID。

```powershell
python -B -m examples F002
node tools/forge.js validate private/F002/problem.json
node tools/forge.js verify private/F002/problem.json private/F002/improved.json private/F002/wrong.json
python -B -m runner.local private/F002/problem.json private/F002/improved.json
```

   `validate` 只查结构。出题人可在可信本机用 `verify` 跑五类测试，并确认正式集能判错指定错误解；不上传题包、不发布。只想试用可直接运行 `node tools/forge.js verify examples/project`。参赛者的 `runner.local` 仍只跑样例和开发集。详见[验题范围](docs/CONTRACT.md#发布前验题)。

4. “题库与版本 → 新建题目”可直接填写标准题，或导入 `problem.json`。题面支持标题、粗体、行内代码和代码块；HTML 只作为文字展示。分片、判题器和其他题型保留高级 JSON。出题者保存草稿后，由管理员审核发布，再基于发布版本创建竞赛。
   - 发布前，草稿作者或管理员可在“工作草稿 → 参考解验题”粘贴参考解和可选的已知错误解。与离线 `verify` 不同，网页会将解法保存到私有存储，由项目授权的受信任本地节点评测，不使用云端算力。关闭窗口后可从“验题报告”查看进度、取消或重验。管理员审核时也能看到结果；重新保存草稿后需重新验题。
   - 参考解最多同时使用 3 个节点。报告显示执行中的节点数、重试次数和等待原因。表单标准题的参考解未通过时，点“定位失败用例”可跳转到对应测试点，核对输入、预期输出和参考解后再重验。
   - 从题面或“竞赛与排名 → 开始做题”进入工作台。选择语言后直接写代码；多文件、参数、版本说明或父版本用“多文件 JSON”，例如粘贴 `improved.json` 的内容。
   - “运行测试”评测样例和开发集，“正式提交”运行隐藏正式集。两者都计入提交次数，只有通过的正式提交参与排名。已处理数包含失败点，不等于通过数。
   - 代码按身份、项目、场次和语言暂存在当前页面内存，刷新、退出后清除。已提交源码可通过“载入上次提交”或评测记录的“修改重交”恢复。报告读取失败时可重读结果，不会自动重新提交。
5. 在“评测与实验”查看进度、分数、源码差异和父版本。管理员可以选择已完成的正式提交执行“独立终测”。终测和泛化均成功后，点击终测行的“归档”，再到“算法仓库”下载。
6. 在“研发任务”选择正式成绩作为起点，或用 `agent` 从指定场次的题面开始。非模型任务可手动推进，或让 `node tools/director.js <任务UUID>` 持续推进。自动调用模型与云操作都需要额外授权，参阅运行手册。只验证流程可用 `python -B -m tests.evolution`，它使用固定提案，不访问模型。

## 目录

| 位置 | 职责 |
|---|---|
| `server/`、`migrations/` | Worker API、项目权限、D1 状态与并发控制、R2 快照、评分、调度、搜索 |
| `web/` | 七个工作区、暗色与浅色主题、移动宽度布局 |
| `runner/` | 领取租约、心跳、Docker 编译与执行、独立裁判、开发集本地运行 |
| `tools/` | 题目工程打包、CLI、MCP stdio、研发与云调度客户端 |
| `examples/` | 原创生成器、参考解、错误解、函数型工程、独立导出消费示例 |
| `.sba/` | SpringBok 声明与部署适配器，非上线凭据 |

**安全边界**：只适合受控的内部环境试用。管理员、Runner 和有权代表参赛身份发起研发的 director 均须可信。未完成针对恶意参赛者的生产安全审查。不要提交 `private/`、`.dev.vars`、私有数据、算法包或备份；公开题面、样例与 SDK 中不应包含秘密。
