import { api, modal, field, show, esc, short, download, json } from './ui.js';
import { openComparison } from './compare.js';
import { authorProblem, review } from './author.js';
import { coverageReview } from './coverage.js';
import { openVerification, verificationInfo } from './verification.js';
import { openWorkbench, openReport, openSource } from './solve.js';
import { configureNode } from './fleet.js';
import { agentReport, bindRetest, screenReport, retestDetail } from './research.js';
import { openRelay, relayReport } from './relay.js';
import { openPreflight } from './preflight.js';
import { openResearchStatus } from './research-status.js';
const picker = (key, label, items) => field(key, label, null, items);
export async function commands(name, id, context) {
  const { w, project, projects, refresh, go } = context;
  const mutate = async (op, data) => {
    const r = await api(op, data);
    if (op === 'arena') await go('arena', r.id);
    else if (['draft', 'publish', 'timingdraft'].includes(op)) await go('problems');
    else await refresh(op === 'project' ? r.id : project);
    return r;
  };
  const form = (title, html, fn, submit) => modal(title, html, fn, submit);
  if (name === 'dispatch') return configureNode(w, projects, id, mutate);
  if (name === 'project')
    return form(
      '新建项目',
      field('name', '项目名称') +
        picker('language', '默认语言', ['python', 'rust', 'cpp']) +
        picker('visibility', '可见性', [
          ['private', '私有'],
          ['public', '公开已授权的题面和榜单'],
        ]),
      (d) => mutate(name, { name: d.name, language: d.language, public: d.visibility === 'public' }),
      '创建项目',
    );
  if (name === 'draft') return authorProblem(id, w.project, mutate);
  if (name === 'timingdraft') {
    const { title, rev, nodes, points } = await api('timingnodes', { id });
    if (!nodes.length)
      return show(
        '暂无可用计时节点',
        '请检查本地节点是否在线、受信任、未暂停，并支持题目全部语言、环境和内存要求。',
      );
    return form(
      '另建计时副本',
      `<p>来源：${esc(title)} · 修订 ${rev} · ${points} 个测试点</p>` +
        field('title', '副本名称', `计时 · ${Array.from(title).slice(0, 55).join('')}`) +
        picker(
          'node',
          '固定本地节点',
          nodes.map((n) => [n.id, `${n.name} · ${short(n.id)} · ${n.busy ? '执行中' : '空闲'}`]),
        ) +
        '<label>每点计时次数（3–10）<input type="number" name="repeat" min="3" max="10" required value="3"></label>' +
        '<p class="dim">只创建私有草稿，不继承验题报告，不自动发布或执行。审核发布并另开场次后，所有提交仅在所选节点运行；节点离线会等待。重复运行增加评测时间，不含校准和预热。</p>',
      ({ title, node, repeat }) => mutate(name, { id, rev, title, node, repeat: Number(repeat) }),
      '创建私有草稿',
    );
  }
  if (name === 'fixcase') {
    const [draft, run] = id.split(':');
    return authorProblem(draft, w.project, mutate, run);
  }
  if (name === 'verifydraft') return openVerification(id, refresh);
  if (name === 'publish') {
    const d = await api('edit', { id });
    if (d.report && ['running', 'queued'].includes(d.report.state)) return openVerification(id, refresh);
    const report = verificationInfo(d.report);
    if (d.problem.shards) {
      const reviewed = [];
      const read = async (i) => {
        const ref = d.problem.shards[i],
          last = i === d.problem.shards.length - 1;
        const block = await api('readshard', { id: ref });
        reviewed[i] = block.cases.map(({ tier }) => ({ tier }));
        return form(
          '审核分片 ' + (i + 1) + ' / ' + d.problem.shards.length,
          (last ? report + coverageReview(reviewed.flat(), !!report, d.problem) : '') +
            '<pre>' +
            esc(json(d.problem)) +
            '</pre><pre>' +
            esc(json(block.cases)) +
            '</pre>',
          last ? () => mutate(name, { id, rev: d.rev }) : () => read(i + 1),
          last ? '确认发布' : '下一片',
        );
      };
      return read(0);
    }
    return form(
      '审核并冻结版本',
      review(d.problem, report),
      () => mutate(name, { id, rev: d.rev }),
      '确认发布',
    );
  }
  if (name === 'arena')
    return form(
      '创建竞赛',
      field('title', '竞赛名称') +
        picker('mode', '周期', [
          ['challenge', '永久挑战'],
          ['contest', '限时竞赛'],
          ['season', '研发赛季'],
        ]) +
        picker('sharing', '源码共享', [
          ['private', '独立'],
          ['open', '公开给成员'],
          ['delayed', '结束后公开'],
          ['collab', '协作研发'],
        ]) +
        '<label>开始时间<input type="datetime-local" name="start"></label><label>结束时间（非永久挑战必填）<input type="datetime-local" name="end"></label>' +
        field('rounds', '连续赛季数（1–52，按首季起止时间等长轮换）', 1, 'number') +
        field('limit', '每人每场提交上限', 1000, 'number'),
      (d) =>
        mutate(name, {
          version: id,
          ...d,
          start: d.start ? Date.parse(d.start) : 0,
          end: d.end ? Date.parse(d.end) : undefined,
          limit: Number(d.limit),
          rounds: Number(d.rounds),
        }),
      '创建竞赛',
    );
  if (['submit', 'problem', 'retry'].includes(name)) return openWorkbench(context, name, id);
  if (name === 'job') return openReport(context, id);
  if (name === 'cloudstate') return show('云端计算池 · 预留并非账单', await api('cloudstate', { project }));
  if (name === 'calibration') return show('节点校准记录', w.people.find((n) => n.id === id).calibrations);
  if (name === 'rotate') {
    const person = w.people.find((n) => n.id === id);
    return form(
      '轮换项目密钥',
      '<p>' + esc(person.name) + ' 的旧密钥将立即失效。请同步更新调用方。</p>',
      async () => {
        const result = await api(name, { id, rev: person.rev });
        show('新密钥 · 仅显示一次', result);
        await refresh(project);
      },
      '确认换钥',
    );
  }
  if (name === 'audit') {
    const read = async (before) => {
      const r = await api(name, { project, before });
      return modal(
        '项目审计记录',
        '<pre>' +
          esc(
            r.events
              .map(
                (e) =>
                  new Date(e.at).toLocaleString() + ' · ' + e.operation + ' · ' + e.actor + ' → ' + e.target,
              )
              .join('\n') || '暂无记录',
          ) +
          '</pre>',
        r.next ? () => read(r.next) : undefined,
        '更早记录',
      );
    };
    return read();
  }
  if (name === 'cloudbill') {
    return form(
      '核对云费用与赠金',
      field(
        'config',
        '核对后的账单 · JSON',
        {
          asOf: Date.now(),
          validUntil: Date.now() + 3600000,
          billedMicros: 0,
          balanceMicros: 0,
          receipt: '',
        },
        'json',
      ) +
        '<small>需暂停并确认全部停机。填写累计费用、剩余赠金（微美元）、账单 SHA-256 和有效期（不超过 24 小时）。对账不退还预留。</small>',
      (d) => mutate(name, { ...JSON.parse(d.config), project, rev: w.cloud.rev }),
      '记录对账',
    );
  }
  if (name === 'cloudcontrol') {
    const { rev, paused = false, creditMicros, budgetMicros, expires } = w.cloud;
    return form(
      '云端预算与启停',
      field('config', '授权设置 · JSON', { paused, creditMicros, budgetMicros, expires }, 'json') +
        '<small>paused 为 true 时停止新启动，已运行实例由在线调度器请求停机。实际停机以云端回执为准。额度为累计上限，修改不会重置预留。</small>',
      (d) => mutate(name, { ...JSON.parse(d.config), rev, project }),
      '应用配置',
    );
  }
  if (name === 'pool') {
    const nodes = w.people.filter(
      (n) => n.role === 'runner' && n.location === 'cloud' && n.trusted && !n.revoked,
    );
    if (!nodes.length)
      return show('请先登记云节点', '先签发 location 为 cloud 的可信 Runner，再录入预配置的已停止实例。');
    return form(
      '登记云端计算池',
      field(
        'config',
        '实例、预算与有效期 · JSON',
        {
          expires: Date.now() + 86400000,
          creditMicros: 0,
          budgetMicros: 0,
          idleSeconds: 120,
          pool: [
            {
              node: nodes[0].id,
              projectId: '',
              zone: '',
              instance: '',
              instanceId: '',
              maxSeconds: 1800,
              reserveMicros: 0,
            },
          ],
        },
        'json',
      ) +
        '<small>单位为微美元，时间为毫秒时间戳。每个项目只能登记一个池。初始暂停，须先核对账单和赠金，再单独启用。</small>',
      (d) => mutate('pool', { ...JSON.parse(d.config), project }),
      '登记计算池',
    );
  }
  if (name === 'grant')
    return form(
      '授权 NAccount 用户',
      field('name', '项目内显示名称') +
        field('subject', '已核实的 NAccount sub') +
        picker('role', '项目角色', [
          ['viewer', '只读'],
          ['member', '参赛成员'],
          ['author', '出题者'],
        ]) +
        '<small>仅授权当前项目。请核对账号的唯一标识，不要使用邮箱或昵称。</small>',
      (data) => mutate('access', { ...data, project }),
      '确认授权',
    );
  if (name === 'access')
    return form(
      '签发项目 API 密钥',
      field(
        'config',
        '身份与能力 · JSON',
        {
          name: 'Runner 01',
          role: 'runner',
          location: 'local',
          trusted: false,
          calibrated: false,
          languages: ['python', 'cpp', 'rust'],
          profiles: ['standard'],
          memoryMB: 512,
        },
        'json',
      ) +
        '<small>仅供程序调用，不能登录网页。只有 trusted 为 true 的节点才能领取任务，并将接触源码和隐藏测试。</small>',
      async (d) => {
        const config = JSON.parse(d.config);
        if (config?.subject !== undefined) throw Error('请改用“授权 NAccount 用户”');
        const r = await mutate(name, { ...config, project });
        show('已签发 · 密钥仅显示一次', { id: r.id, token: r.token });
      },
      '确认签发',
    );
  if (name === 'relay') return openRelay(w, mutate);
  if (name === 'research') {
    const jobs = w.jobs.filter((j) => j.stage === 'official' && j.state === 'done');
    const starts = w.arenas
      .filter((a) => !a.frozen && (!a.end || a.end > Date.now()))
      .flatMap((a) =>
        w.versions
          .find((v) => v.id === a.version)
          .languages.map((language) => [a.id + ':' + language, '从题面开始 · ' + a.title + ' / ' + language]),
      );
    if (!jobs.length && !starts.length) return show('暂无起点', '请先创建竞赛。');
    form(
      '新建研发任务',
      picker('base', '起点 · 从题面开始仅适用于 agent', [
        ...jobs.map((j) => [j.id, short(j.id) + ' / ' + j.name]),
        ...starts,
      ]) +
        picker(
          'strategy',
          '策略',
          jobs.length ? ['grid', 'random', 'bayes', 'ablation', 'evolution', 'agent'] : ['agent'],
        ) +
        field(
          'config',
          '参数、种子与预算',
          {
            space: { limit: [2, 6, 10] },
            seeds: [0, 1],
            limit: 6,
            minutes: 60,
            patience: 3,
            objective: 'score',
          },
          'json',
        ) +
        '<small>多目标可添加 weights，如 {"score":0.99,"ms":0.01}。多 Agent 任务另需 agents、tokens、micros、callTokens、callMicros。independentRounds 指定每个身份先独立探索的轮数。外部研发服务独立授权。</small>' +
        picker('repairFailures', '失败源码反馈（仅 agent）', [
          ['off', '关闭 · 只反馈失败类型'],
          ['on', '允许研发服务读取该身份上次失败的源码以便修正'],
        ]) +
        picker('autoRetest', '固定节点自动复测', [
          ['off', '关闭'],
          ['on', '开启 · 按耗时筛选候选'],
        ]) +
        '<div id="retest-options"></div>',
      (d) => {
        const [id, language] = d.base.split(':');
        if (language && d.strategy !== 'agent') throw Error('从题面开始请选择 agent 策略');
        const config = JSON.parse(d.config);
        if (Object.hasOwn(config, 'retest')) throw Error('请在下方设置自动复测，不要在参数中重复设置');
        if (d.autoRetest === 'on') {
          if (!d.retestNode) throw Error('请先选择可用的复测节点');
          config.retest = { node: d.retestNode, limit: Number(d.retestLimit) };
        }
        if (Object.hasOwn(config, 'repairFailures'))
          throw Error('请在下方选择失败源码反馈，不要在参数中重复设置');
        if (d.repairFailures === 'on' && d.strategy !== 'agent')
          throw Error('失败源码反馈仅适用于 agent 策略');
        return mutate(name, {
          ...config,
          repairFailures: d.repairFailures === 'on',
          base: language ? undefined : id,
          language,
          arena: language ? id : jobs.find((j) => j.id === id).arena,
          strategy: d.strategy,
        });
      },
      '创建任务',
    );
    return bindRetest(jobs, project);
  }
  if (name === 'retestDetail') return retestDetail(id);
  if (name === 'researchcheck') return openPreflight(id, w);
  if (name === 'researchstatus') return openResearchStatus(id);
  if (name === 'task') {
    const { ticket, ...t } = w.tasks.find((t) => t.id === id);
    if (t.strategy === 'agent')
      return modal(
        '研发轮次与修正记录',
        (t.relay ? relayReport(t, w.jobs) : '') + agentReport(t, w.jobs, w.people),
      );
    if (t.screen) return modal('研发轮次与复测记录', screenReport(t));
    return show('实验历史与敏感性', t);
  }
  if (name === 'compare') return openComparison(context);
  if (name === 'export') return download('forge-' + id + '.json', await api(name, { id }));
  if (name === 'lineage') {
    const { nodes, truncated } = await api(name, { id });
    return show(
      '版本谱系',
      nodes
        .map(
          (n) =>
            (n.round ? 'S' + n.round + ' · ' : '') +
            short(n.id) +
            '　' +
            n.language +
            '　' +
            n.state +
            '　得分 ' +
            (n.scores?.score ?? '—') +
            (n.parents.length ? ' ← ' + n.parents.map(short).join(' / ') : ''),
        )
        .join('\n') + (truncated ? '\n仅展示前 100 个可访问节点。' : ''),
    );
  }
  if (name === 'source') return openSource(context, id);
  const labels = {
    cancel: '取消评测',
    freeze: '冻结竞赛',
    final: '启动独立终测',
    archive: '归档候选算法',
    revoke: '撤销授权',
    stop: '取消研发任务',
    pause: '暂停研发任务',
    resume: '继续研发任务',
    tick: '推进一次搜索',
  };
  if (labels[name])
    return form(labels[name], '<p>目标：' + esc(id) + '</p>', () => mutate(name, { id }), labels[name]);
}
