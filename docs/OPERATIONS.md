# 运行手册

## 权限与项目

默认私有、无公开注册。管理员可建项目、委派 author、审核发布、建赛、归档、发放和撤销身份。member 和 agent 可参赛，viewer 可读获准内容。项目和发布版本同时公开时，访客才可看相应题面、样例与榜单；不要在公开题面、名称、SDK、依赖或样例中写秘密。公开项目名称会被列出。私有计算由管理员自己登记，未受信任的 runner 不会收到任何提交。

- challenge 默认永久；contest 和 season 要求结束时间。时间是 Unix 毫秒。仅 season 允许 `rounds:2–52`，需提供正数 start 和 end。一次写入连续等长场次，服务端按左闭右开区间自动轮换；冻结只影响当前场次的新提交。前一季任务可继续完成。同系列同版本已结束场次的成功正式提交可以作为后续场次的父版本；跨作者派生要求两场都是 collab，管理员除外。`lineage` 最多返回 100 个可读节点，不可见父边会被过滤。
- private 仅作者和管理员可读源码；open 对项目成员开放正式提交；delayed 到指定时间后开放；collab 额外允许跨参赛者父引用。开发评测不参与开放。终测只向管理员展示详细结果。
- 网页唯一登录入口为 `/auth/login`，直接进入 NAccount。未配置时禁用登录，不提供备用入口。交互会话最长 8 小时。每项目每 subject 至多一条有效映射，普通用户登录选最早的有效授权。通过项目选择器切换时，同源 `POST /auth/switch/<身份UUID>` 更换会话，不延长原到期时间。不按邮箱认领。不要把个人 API Key 放入 Worker、前端或 Runner。
- 在“节点与授权”轮换项目密钥，或用 `rotate {id,rev}` 写到新的私有文件。旧 Bearer 和关联会话失效，尽量在无在途任务时操作。仅管理员可查 `audit {project,before?,limit?}`；按 seq 倒序，next 用作下次 before。仅记录已提交的业务变更（领取和续租除外），不保存请求内容和密钥，不是完整登录审计。按 IP 摘要及分钟窗口对认证、重写入和其余请求基础限流；生产还需入口防护。

### NAccount 接入

正式站已登记并绑定独立应用 **Forge · 算法熔炉**，唯一生产回调为 `https://forge.aiaimimi.com/auth/callback`。同实例升级沿用原绑定，不重复注册，不登记 workers.dev 或预升级地址。NAccount 的管理身份不等于 Forge 管理员。

新站点须单独登记 NAccount 公共客户端（spa），权限为 `openid profile`，授权码模式、PKCE S256、无客户端密钥，唯一回调为完整的 `<FORGE_ORIGIN>/auth/callback`。Forge 固定验证发行方、端点、签名、受众、令牌时效和用户信息主体。登录交易一次性消费，并绑定发起时的浏览器、客户端及回调。NAccount 标记为 `api_key` 的声明只能匹配项目授权，最长到令牌过期或签发后 300 秒，取较早者，不能取得管理员权限。

首装可直接指定 `server.naccountClientId`。若登记时要先有实际域名，可留空，部署后由管理员用 Forge 管理密钥调用 `node tools/forge.js naccount <输入文件>`。文件仅含 `{"clientId":"公共客户端ID","callback":"https://实际站点/auth/callback"}`。先核对登记结果；该接口仅允许已配置 HTTPS 原点上的管理员 Bearer 写入一次，拒绝会话、不同回调、重复绑定、附加字段和覆盖部署值。

**升级到单一登录入口时**，先确认可用的受保护管理凭据、应用及待批准的管理员 `sub`。新版本不再接受旧 Cookie，`/auth/session` 返回 404。更新后按下文从管理端绑定管理员，再重新登录验证。应用绑定、首位登录者或现有项目授权都不会自动获得管理权限。程序 Bearer 只用于 API，不能兑换浏览器会话。

**项目成员**：管理员在“节点与授权 → 授权 NAccount 用户”输入核实过的 `sub` 和项目内显示名称，默认只读，也可选参赛成员或出题者。对应 API 为 `access`，带 `subject` 时不签发密钥。撤权后原项目会话不可用。管理员绑定与项目授权独立，完全撤权时两处都需检查。

匿名复验：绑定前执行 `node tests/managed-oidc.js <部署SHA> --unbound`，绑定后将 `--unbound` 换成已登记的公开客户端 ID。仅请求正式站，核对部署、登录开关、回调和 PKCE，模拟取消并检查一次性事务；不跟随授权跳转、不携带账户凭据，不能代替真人登录和项目权限验收。

真人复验：从本站发起登录。回调进入 `/auth/failed/access` 时，核对已验证的 NAccount `sub` 和有效授权，不按邮箱认领或重绑客户端。在独立私有空项目临时授予 `viewer`，重新登录后检查项目列表、管理入口和刷新，退出后确认访客态。再登录一次，由管理员撤销测试授权，刷新原标签并再次尝试登录；应恢复访客且新登录无权进入。管理员复核撤权记录，不记录授权码、Cookie 或个人标识。退出只结束 Forge 会话，并通知支持 BroadcastChannel 的同源标签清除内容和项目链接。

保留 Worker 配置的 `fetch_redirect_error` 和 `global_fetch_strictly_public`：前者支持 OIDC 请求拒绝重定向，后者让同 Zone 的身份服务经公网入口解析。`node --test tests/oidc-worker.test.js` 使用本机 workerd 和离线身份端点；Node.js 单独通过不能证明 Worker 的兼容开关正确。

## Runner

执行节点主动轮询，不开放入站服务。默认租约 90 秒，每 25 秒续约。新版 `runner.lan` 在领取请求中发送 `X-Forge-Lease: short`；仅本地类型节点且服务端返回 `leaseSeconds: 45` 时使用 45 秒租约，每 10 秒续约。旧端与云节点保持默认周期。先更新 Worker，按节点逐台停领、等空闲、更新代码快照、重启并恢复领取；仅更新 Worker 不会缩短已有节点的租约。

`runner.lan` 在同一 HTTPS 主机保留一条空闲连接，空闲满 25 秒丢弃。检查点传输时心跳可以另开连接。只在发送前重试建连；一旦请求可能已发送，就不自动重发。通信异常、无效响应或 HTTP 5xx 后的 5 分钟，节点在领取时附带 `X-Forge-Link: recovering`；鉴权失败、租约冲突和限流不触发。管理页的“通信恢复中”是节点上次领取时的自报状态，不代表已经确认某台机器断网。

仅本地短租约节点使用该提示。对时限超过 45 秒的非专属、非基准任务，服务端在本项目最近 20 次评测中查找同一提交者、题目版本、阶段、语言最近完成的一次，优先挑尚未领取、历史耗时不超过 10 秒的用例。任务创建后前 12 秒有可替代的健康空闲节点时，可将长用例留给它。否则不空等，当前节点已在本次评测成功回报过一个用例就按正常顺序领取。历史只改变领取顺序，不修改结果、资源限制、权限和重试规则。

多个节点可领取不同用例，每个身份同时只领一个。领取时若任务版本竞争导致整批写入回滚，服务端最多重新选择三次，不复用旧队列或越过授权版本检查。基础设施失败或租约过期后，若有其他空闲、兼容且符合偏好的节点，原节点在前 12 秒内避让；专属节点或无合适替代时无需等待。每例最多领取三次，已完成的其他用例保持不变。取消令租约立即失效，运行中的容器在续约确认丢失后终止，非实时抢占。到期只代表可以接手，仍需要健康节点轮询和实际执行。

默认 `standard` 镜像解析成本机 Docker 内容 ID。自定义环境在可信机器离线构建并审核，`FORGE_IMAGES` 为 profile 到镜像的 JSON 映射，`FORGE_DEPENDENCIES` 为 profile 到带版本依赖名数组的 JSON 映射。项目授权 profiles、题面 profile 和节点上报清单必须匹配。清单是节点声明，不是对镜像内容的独立证明；不自动安装依赖，不执行参赛者指定的 Dockerfile。任务要求 any、local、cloud、dedicated、preferLocal、preferCloud 或 benchmark；偏好模式先给匹配空闲节点短暂优先权。基准要求绑定校准节点，标记 calibrated 本身不是测量报告。

原生依赖须使用非 standard 的可信预装 profile。`cpp:z@system` 解析为 `-lz`，`rust:name@version` 解析为 `--extern name=/opt/forge/lib/libname.rlib`，不接受自由编译标志。版本名是清单约定，构建者负责核验二进制及工具链兼容性。

管理员批准 `trusted:true,calibrated:true` 后，在节点空闲时执行 `python -B -m runner --calibrate standard`（替换为实际 profile）。同镜像预热一次，再校验七次平方和计算，记录环境指纹、耗时中位数和绝对中位差 MAD。MAD 超过中位数 15% 时命令非零退出，排查负载后重新测量，不手改记录。基准发布固化报告；领取要求同一工作负载与镜像环境、24 小时内校准、相对发布基线偏移不超过 25%。旧版本缺基线时须重新发布。此项只检验稳定性，不认证硬件身份。

编译、运行、裁判分别开无网络容器；只读根文件系统，无宿主目录映射，不向容器传入 Forge 凭据。Docker CLI 只继承系统路径与本机 Docker 配置所需的环境变量；显式 DOCKER_HOST 仅接受本机 Unix 套接字或 Windows 命名管道。请另行审查 Docker 上下文、配置文件和镜像，环境过滤不能代替这些检查。监督器负责降权，参赛程序用 UID/GID 65534。节点操作者能读取源码和用例并影响结果，不能把不信任的机器登记为可信节点。生产使用前需专用隔离宿主、最小权限、镜像与资源核查、监控和应急关停。

### Windows 用户会话内接入局域网节点

`python -B -m runner.lan --check --image sha256:<完整镜像ID>` 先在 Docker Desktop Linux 引擎实跑隔离样例。可信 Linux 主机可追加 `--ssh <已核验别名> --hostname <实际主机名>`，使用该机的镜像 ID、`/usr/bin/docker` 和本地 Unix 套接字。仅在受控私有项目签发独立 runner 授权，按实测语言设置，不自动批准基准校准。

在可信仓库用 `./tools/lan-node.ps1 -Action Install -Name desktop -Image $image -RunnerToken $secureToken` 安装；远端另用不同名称、独立 `SecureString` 和 `-SshAlias <别名> -ExpectedHost <主机名>`。不要在命令行填写明文。安装只创建当前用户的 `%LOCALAPPDATA%\Forge\Nodes\<名称>` 快照和 DPAPI 凭据，不覆盖已有节点。启动用 `./tools/lan-node.ps1 -Name desktop -Action Start`，将 `Start` 换成 `Status` 检查本会话进程，或 `Stop` 停领并等待在途任务结束。离线和撤销须以正式站心跳及授权为准。

`./tools/lan-node.ps1 -Name desktop -Action AutoStart` 登记当前用户登录时启动，不是开机服务。若使用 SSH 桥接，凭据和领取逻辑留在 Windows，Windows 协调机和 SSH 任一不可用时，远端都不能领新任务。引擎或网络临时中断后会重新检查，不重放旧租约或结果。

排查停滞时先看 `runner.lan` 的失败阶段：`engine` 是引擎检查，`sandbox` 是本地执行，`claim`、`heartbeat`、`checkpoint`、`result` 分别表示领取、续约、保存进度和提交结果。日志只记录阶段、HTTP 状态或异常类型、可用的系统错误号和等待时长。暂时性错误从约 1 秒开始退避，上限 25 秒；429 等待 25 秒，401/403 停止。成功处理后空闲轮询从 2 秒逐步回到 9 秒。不要根据单次网络异常手动重发结果。

LAN 节点直连 HTTPS 时，单个地址的连接超时为 3 秒。首次建连失败且耗时不足 8 秒时，最多再建连一次，不重试证书验证或其他 SSL 错误。建连成功后恢复读写超时（续约 12 秒，其余 25 秒）。这些是分阶段超时，不是整个请求的硬截止时间。HTTP 请求发出后不自动重放。

### Linux 独立节点与共享

在可信专机准备本机 Docker 引擎及固定镜像，将 `runner/` 的 Python 源文件作为 root 管理的只读快照放到 `/opt/forge-node/runner/`。在 `/opt/forge-node` 执行 `python3 -B -m runner.lan --native-linux --check --image sha256:<完整镜像ID>`。Docker 组具有主机高权限，不能依赖服务降权隔离不可信操作者。

将 `tools/forge-node.service` 安装到 `/etc/systemd/system/`，在仅 root 可写的 `/etc/forge-node/image.env` 写入 `FORGE_IMAGE=sha256:<完整镜像ID>`。通过私有标准输入把独立 runner 凭据（64 位十六进制加换行）交给 `systemd-creds encrypt --with-key=host --name=runner - /etc/forge-node/runner.cred`，文件仅 root 可读；主机密钥不能替代磁盘加密。不要传输管理员密钥或复用桥接凭据。执行 `systemctl daemon-reload`、`systemctl enable --now forge-node`，检查 `systemctl status forge-node` 和站点心跳。停用用 `systemctl stop forge-node`，永久退役还需禁用服务和撤销节点授权。

节点默认只服务所属项目。管理员在“节点与授权”查看在线、忙碌和暂停状态，通过“调度设置”明确勾选可共享的私有项目。共享会允许这台机器处理目标项目的源码和用例，不授予项目成员权限。每台节点跨项目同时只领一个分片；撤回时先暂停、等待在途任务结束，再移除共享。状态来自有效租约和最近 30 秒的心跳，不代表主机 CPU 利用率。

“当前租约 / 上次轮询”展示本项目的评测短编号、用例序号（从 1 开始）、剩余秒数，空闲时显示最近一次记录的轮询时间（服务端会合并空轮询）。短租约剩余不超过 20 秒、普通租约不超过 35 秒提示“待续约”，不代表已经失效。共享节点在其他项目忙碌时不展示该任务详情。统计只取本项目最近创建的 20 次评测；用时从最后一次发放租约到服务端收到结果，不等于程序 CPU 用时；重派按最终回报的用例统计，不能据此认定该节点是故障源。旧记录没有计时与重派数据时显示 `—`。

### 跨机接管验收

跨机模式只使用 SSH 标准输入输出，不转发开发端口。远端通过 Linux memfd 在内存中载入 Runner；本机只转发指定合成题所需的源码、用例、检查点和非凭据标记，不发送管理密钥、节点密钥或真实租约令牌。两端必须使用不同的 Docker 引擎；远端要求本机 Unix 套接字，双方均使用无额外依赖的 standard 配置。

专用开发库启动后执行 `python -B -m tests.crosshost --help`。在已核验 SSH 主机密钥的可信 Linux 节点和本机各准备含 Python 的 Docker 镜像，不自动拉取。指定 `--ssh`、`--expect-hostname` 和 `--remote-image sha256:<镜像ID>`，本机可加 `--local-image`。首节点保存分段检查点后停止，第二节点等待实际租约到期并续算；脚本检查旧租约写入拒绝、累计计量、排名、审计及两把临时授权的撤销。测试保留合成项目与记录。`--local-rehearsal` 不算跨机证据。

### 三机草稿验题、接管与重交

在 Windows 仓库根目录执行 `node tests/tri-host.js <sha256:完整镜像ID> <Linux的SSH别名> <Linux主机名> <Windows的SSH别名> <ForgeNode内的主机名>`。仅用于已获授权、核验过 SSH 主机密钥的可信节点。三端须预装同一 Linux 镜像；本机使用 Docker Desktop Linux，远端分别使用原生 Linux 和 Windows 的 `ForgeNode` WSL 发行版。两端都要有 `/opt/forge-node/runner` 受信任快照、Python 3 及本机 Docker 套接字访问权限。预检要求三个主机名和三个 Docker 引擎各不相同，`judge.py`、`guest.py`、`sandbox.py` 与本机逐字节相同。若镜像或代码不匹配，先核实环境，不自动安装或更新节点。

本机内存 SQLite、对象存储替身与真实调度器协作，独立进程只接收固定测试配置和单个合成用例、题面及源码，不转发端口、身份凭据或租约令牌。脚本先并行实评，最后一个参考点特意暂扣 WSL 回执，等实际 45 秒租约到期后交给 Linux，检查迟报拒绝、错误解判错、审核发布、成员错答与重交排名。不修改服务、时钟、线上项目或授权；不覆盖线上自动轮询、网络中断或 NAccount 登录。单次引擎调用含 SSH 限时 40 秒，不自动重放。

## 研发任务

`research` 需要管理员，输入包括场次 arena、strategy、limit、minutes。参数搜索另需成功的正式提交 base。例：

```json
{
  "arena":"替换为场次 UUID", "base":"替换为起点 UUID",
  "strategy":"bayes", "space":{"limit":[2,6,10,18,24]},
  "seeds":[0,1], "limit":10, "minutes":60, "patience":4,
  "weights":{"score":0.99,"ms":0.01}
}
```

参数按 `grid`、`random`、`ablation`、`evolution` 或 `bayes` 选择。离散空间最多 2048 组，最多 300 次提交。种子写入参数，算法需主动使用；每组按种子取均值，全部成功才进入 Pareto 集。weights 使用原始单位、正权重和不大于 1，方向来自题目；不传时使用 objective，默认 score。失败组使用惩罚值。返回分析包含最佳组、灵敏度、相对前组退化标志、停滞组数与前沿。停止时取消当前未完成的子评测，暂停只阻止新轮次，时限继续计时。

由受信任 director 在独立进程中执行 `node tools/director.js <任务UUID>`，每五秒推进一次。非 agent 任务不需要模型密钥。agent 任务的 agents 是 `{id,model,strategy}` 数组，id 必须是同项目有效的 agent 身份；另设 tokens、micros、callTokens、callMicros，按轮分配身份并预留预算。提案可包含多个可派生父版本。director 可看到本次授权的题面、开发输入、候选源码和评测摘要，必须把它视为高权限服务。

`agent` 可不指定 base，此时必须指定题目支持的 `language`。选择不同的项目 agent 身份，设置 `independentRounds:1` 可先让每个身份各自试一次，再按竞赛共享策略开放参考解。独立轮仅向提案服务提供该身份可用的自身解；此开关不改变场次源码可见性，要完全隔离请用 private 场次。每次最多给三个参考版本及本身份最近五次反馈；仅允许引用本次许可中标记可派生的父版本。跨身份融合需 collab。未开赛不发生成许可，身份配额用尽即停止。预算、进度及最近许可由服务端维护，进程退出后可用原任务 ID 继续。

**失败后修正（可选）**：在“研发任务 → 新建任务”选择 `agent` 并开启“失败源码反馈”，或通过 API 设置 `repairFailures:true`。默认关闭，只提供成功版本的源码。开启后，如果本任务中该身份上一次提交因 `wrong`、`compile`、`runtime`、`timeout`、`memory` 或 `output` 失败，则给它保留一个参考位，另两个仍按目标值选择成功版本。失败项含 `id`、`source`、`failure`、`forkable`，没有 `scores`。不会转发其他身份的失败源码、正式用例、原始诊断、取消或基础设施失败的源码。此限制针对研发提示词，不改变竞赛本身的读取权限。

提案服务修正该版本时应在 `parents` 带上其 ID；“分析”按实际父引用标出“修正 #轮次”，并展示每轮结果、得分和停止原因。未引用不推断修正关系。修正仍占正常轮次、提交配额与预算，不会额外重试。尚无成功组时 `analysis.best` 为 `null`，失败照常计入停滞判断，不能送终测。

**只有明确批准数据范围、模型、时长和费用后才能启用外部研发。**

- 分开注入 `FORGE_KEY`、`FORGE_RESEARCH_KEY`；设置 `FORGE_ALLOW_RESEARCH=yes` 和 `FORGE_RESEARCH_URL`。默认服务需实现 `POST /v1/research`，接收本轮题目与预算，返回 files、note、parents、tokens、micros。密钥和 Forge 票据不作为提示词转发。服务必须独立执行授权和限额。
- 可选 `FORGE_PROVIDER=responses`。`FORGE_RATES` 按模型名提供 input、output 两个整数上界，单位微美元/百万 token。先读目标模型目录、核对模型与费率、预估输入，再设输出上限。model 为 auto 时采用客户端固定优先序。服务需支持模型目录、输入计量及非流式 JSON 输出。未接入提供商账单，费率及计量必须另核实。
- 生成许可最多十分钟，且不晚于任务截止或场次结束。仍有未确认许可时，超期或场次冻结后再次推进会以 `unknown` 停止；手动停止保留取消状态和 `unknown` 原因。此时显示“用量待核对”，预扣不退；先核对提供商请求记录、账单及 Forge 已保存的提案，不能重放生成请求。暂停或取消不会追回已发出的请求。没有自动启动外部任务 CLI 的权限。

## Google Cloud

管理员可在“节点与授权”登记预先核准、已停止的 GCE 实例。绑定数字实例 ID、项目、区域、名称、`forge-runner` 标签和每轮上限；只使用已有实例，不创建云资源。每项目一个池。`creditMicros` 是经核对的累计可用赠金额度，`budgetMicros` 是授权累计上限，`reserveMicros` 是单次保守上界，单位微美元；expires 是最晚允许时间。不是实时余额或真实账单。启动前预留全部单次额度，不自动退回。

云池初始暂停。先在所有实例已核实停机时，通过“账单核对”或 `cloudbill {project,rev,asOf,validUntil,billedMicros,balanceMicros,receipt}` 登记本池累计支出和剩余赠金，receipt 为凭证的 64 位小写 SHA-256，不上传原始账单。asOf 在过去 24 小时内且不早于最近停机，validUntil 最多延后 24 小时。首次启用和未决操作人工核实后都需新凭证，再用 cloudcontrol 解除暂停。没有有效对账、累计费用超过预留或余额不足时不启动。人工输入不是供应商自动账单，不包含其他服务可能产生的费用。

只有另行授权后，才可向专用进程提供最小权限的 `GOOGLE_ACCESS_TOKEN`，将 `FORGE_ALLOW_CLOUD` 设为项目 UUID，运行 `node tools/cloud.js <项目UUID>`。必须预先配置 STOP 自动停止与受限 maxRunDuration。调度器每 30 秒检查队列、在线本机、节点能力、剩余额度与空闲时长。暂停会阻止启动并请求停机，调度器离线时须从云端独立核查，不能把页面状态当停机证明。

不明结果会阻止继续启动。管理员先停调度进程、暂停池，按操作 ID、标签、数字实例 ID 和供应商操作记录确认终态，再以 `cloudreconcile` 提交 project、rev、operation、instanceId 和核实过的 outcome（running 或 stopped）；pending 至少等待 15 分钟，不能仅凭超时推断未执行。核对后仍处于暂停，重新授权前须核实实际开销。原预算预留不撤销。observedMs 只计算有启停确认对的墙钟区间。

## SpringBok

`.sba/manifest.json` v3 与 `.sba/deployment.json` v2 描述单账号 Worker、D1、R2 和可选 NAccount Client ID。适配器部署版本与产品发布版本独立。发布前复核目标、私有桶和旧版本；首装拒绝已有 Worker、业务表或非空桶。禁止 Wrangler 自动创建资源。SpringBok 注入独立的 32–256 位可见 ASCII 管理密钥，建议使用 32 字节安全随机数的十六进制编码。不将管理凭据、私有题目、开发密钥或数据库打入应用包。更新适配器备份 D1 到指定私有 R2 并读回校验，再执行迁移、发布、绑定、健康及记录修订检查。备份可能含敏感数据，须限制访问、配置保留策略并做恢复演练。数据库备份不包含 R2 源码和题包，须另行保护对象存储。

适配器 0.0.13 增加可选 `server.customOrigin`。保留原 `server.url` 供账号归属核对与未选域名的实例使用。生产迁移用 SpringBok 同实例 `domainMigration: true`，只选择已登记 Zone 下的 `forge` 子域，新增目标必须为 `https://forge.aiaimimi.com`，不替换 Worker、凭据或存储。拒绝覆盖 DNS、其他服务和已有客户端配置。先绑定并探测旧版 HTTPS，再发布新版本、禁用 workers.dev 和预览别名。若绑定后校验失败，核对原任务、域名和版本，不自动重试或删除。隔离预升级不继承生产域名。

升级时须暂停业务写入。适配器拒绝复用已有的 `.forge/` 目录，禁用 Wrangler 磁盘日志，上传前重新核对桶的私有状态，并在退出备份步骤时清理执行器上的 SQL 文件。更新前后比对最多 10,000 条业务记录的 ID、类型、项目、创建时间、修订号及已发布版本、分片与任务的主要对象引用；不读取所有对象，不等于全量内容校验。异常或回执不明时先核对原任务和实例头，不重提部署。

`preview` 仅支持 `test-<12位小写十六进制>` 隔离环境。用项目、版本、竞赛的脱敏目录投影在独立 D1 重建旧结构并迁移，在独立 R2 留校验副本。没有生产密钥、源码、用例、身份和业务任务，不启用定时写入，仅开放健康检查。`destroy-preview` 只清理已核对批准清单、资源绑定、任务标记及摘要的副本；异常停止人工核对。它是结构兼容性检查，不是生产克隆或灾备。不要以 dry-run 作为上线依据。

### Windows 登录与管理员配置

在可信仓库用 PowerShell 7.4+ 和 Node.js 运行 `pwsh -NoProfile -File ./tools/open-managed.ps1`：匿名核对站点、客户端、回调、PKCE、NAccount 授权页应用名、取消及重复回调，再用系统浏览器打开正式站登录。加 `-Check` 仅执行匿名检查，加 `-Revision <完整提交SHA>` 限定版本。这两个登录模式不读取管理凭据，不能证明真人授权。使用后主动退出 Forge。

以下操作仅限获批的部署管理员。先安全配置 `%LOCALAPPDATA%\Forge\production-admin.dpapi`（当前用户用 `ConvertFrom-SecureString` 生成的 DPAPI 密文，UTF-8 无 BOM，不带换行）。不要把管理密钥放在命令行、仓库或环境变量中。

首次配置或正式域名迁移后，对照 SpringBok 回执独立核准专用实例地址，再在仓库根目录执行 `pwsh -NoProfile -File ./tools/open-managed.ps1 -PinOrigin https://forge.aiaimimi.com`。这一步不联网，不覆盖已有绑定；`production-domain.dpapi` 绑定当前用户、原点和密钥密文。旧的 `production-site.dpapi` 不再读取，也不自动回退。更换站点或密钥时需要管理员重新核实并安全更新本机配置。

- `pwsh -NoProfile -File ./tools/open-managed.ps1 -Revision <完整提交SHA> -AdminConfig <本机私有JSON文件>` 调用 `naccountadmin`。先传 `{}` 查询 `rev`、`bound`、`active`；未绑定时传 `{"rev":0,"subject":"已核实的精确sub"}`，用实际返回的修订号替换示例值。只保存管理员主体摘要，绑定当前客户端。网页会话不能调用此接口。
- 传 `{"rev":1,"subject":null}` 撤销（同样替换为当前修订号），旧管理员会话随即失效。换人先撤销，再用新修订号绑定。遇到冲突或结果不明先查状态，不盲目重试。管理员须重新走 NAccount 交互登录，不提升已有会话。
- 更新前可用 `-Baseline -Project <原ID> -Revision <旧SHA>` 只读生成既有 F002 项目的基线，保存输出中的 `proof`。更新后用 `-Project <原ID> -Proof <原摘要> -Revision <新SHA>` 核对业务内容。仅将管理凭据经私有标准输入传入 Python `tests.managed`，不启动浏览器，不创建项目、评测或重试提交。不得用升级后生成的摘要替代升级前的基线。

### 同实例升级验收

仅对已批准的独立站点运行 `python -B -m tests.managed`。每步显式传 `--origin https://forge.aiaimimi.com --sha <当前部署的完整提交SHA>`，管理密钥由安全启动器通过私有标准输入传入一行，不可作为参数、环境变量或日志。先用 SpringBok 核实来源、实例、资源与域名，禁用代理和重定向不代表目标可信。proof 含原点，切域时应在切换前读取原实例，以已批准的新原点计算预期摘要；不能在切换后用新数据反推基线。

1. `--action preflight --image sha256:<本机镜像ID>`：只读核实版本、身份、本机 Docker 和已有合成项目数。
2. `--action seed --image sha256:<本机镜像ID>`：只建一次私有 F002 项目，使用真实接口发布、评测、终测、归档并撤权。保存返回的项目 ID 和 proof。失败应先查原项目的作业、撤权和审计，禁止盲目重建。仅在先前正式任务全部已取消、零结果、节点已撤权且历史完整时，方可用 `--action retry --project <原ID> --image sha256:<本机镜像ID>` 在同一场次新提交。
3. 在同实例执行更新，核对部署及独立验收回执。改用新 SHA，运行 `--action verify --project <原ID> --proof <原摘要>`。仅重新读取原项目的公开与隐藏分片、源码、成绩、榜单、归档、撤销记录和审计，并检查访客拒绝；不运行 Docker，不创建或修改业务数据。
