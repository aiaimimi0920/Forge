import { $, api, modal, field, show, esc, short, download, diff, json } from './ui.js';
import { partition } from './draft.js';
import { configureNode } from './fleet.js';
const sample = {
  code: 'SUM',
  title: '合并计数',
  type: 'standard',
  statement: '读入两个整数，输出它们的和。',
  timeMs: 3000,
  memoryMB: 256,
  cases: [
    { tier: 'sample', input: '2 3', expected: '5' },
    { tier: 'dev', input: '0 3', expected: '3' },
    { tier: 'official', input: '7 9', expected: '16' },
    { tier: 'final', input: '-3 7', expected: '4' },
    { tier: 'general', input: '0 0', expected: '0' },
  ],
};
const picker = (key, label, items) => field(key, label, null, items);
export async function commands(name, id, { w, project, projects, refresh, arena }) {
  const mutate = async (op, data) => {
    const r = await api(op, data);
    await refresh(op === 'project' ? r.id : project);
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
  if (name === 'draft') {
    const d = id ? await api('edit', { id }) : null;
    form(
      d ? '编辑工作草稿' : '新建题目',
      '<label>从本地导入题目包<input type="file" accept=".json" id="file"></label>' +
        field('content', '题目定义 · JSON（含私有数据）', d?.problem || sample, 'json'),
      async (v) =>
        mutate(
          name,
          await partition(api, { project, id: d?.id, rev: d?.rev, problem: JSON.parse(v.content) }),
        ),
      '保存草稿',
    );
    $('#file').onchange = async (e) => {
      if (e.target.files[0]) $('textarea').value = await e.target.files[0].text();
    };
    return;
  }
  if (name === 'publish') {
    const d = await api('edit', { id });
    if (d.problem.shards) {
      const read = async (i) => {
        const ref = d.problem.shards[i],
          last = i === d.problem.shards.length - 1;
        const block = await api('readshard', { id: ref });
        return form(
          '审核分片 ' + (i + 1) + ' / ' + d.problem.shards.length,
          '<pre>' + esc(json(d.problem)) + '</pre><pre>' + esc(json(block.cases)) + '</pre>',
          last ? () => mutate(name, { id, rev: d.rev }) : () => read(i + 1),
          last ? '确认发布' : '下一片',
        );
      };
      return read(0);
    }
    return form(
      '审核并冻结版本',
      '<pre>' + esc(json(d.problem)) + '</pre>',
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
  if (name === 'submit') {
    const a =
      w.arenas.find((a) => a.id === (id || arena)) ||
      w.arenas.findLast((a) => !a.frozen && a.start <= Date.now() && (!a.end || Date.now() < a.end)) ||
      w.arenas.at(-1);
    const language = w.versions.find((v) => v.id === a.version).languages[0];
    const filename = { python: 'main.py', cpp: 'main.cpp', rust: 'main.rs' }[language];
    return form(
      '提交算法',
      picker(
        'arena',
        '竞赛',
        [a, ...w.arenas.filter((row) => row !== a)].map((row) => [row.id, row.title]),
      ) +
        picker('stage', '评测阶段', [
          ['official', '正式评测'],
          ['dev', '开发评测'],
        ]) +
        field(
          'source',
          '多文件源码包 · JSON',
          { language, files: { [filename]: '' }, params: {}, parents: [], note: '' },
          'json',
        ),
      (d) => mutate(name, { ...JSON.parse(d.source), arena: d.arena, stage: d.stage }),
      '提交评测',
    );
  }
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
    return form(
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
        '<small>多目标可添加 weights，如 {"score":0.99,"ms":0.01}。多 Agent 任务另需 agents、tokens、micros、callTokens、callMicros。independentRounds 指定每个身份先独立探索的轮数。外部研发服务独立授权。</small>',
      (d) => {
        const [id, language] = d.base.split(':');
        if (language && d.strategy !== 'agent') throw Error('从题面开始请选择 agent 策略');
        return mutate(name, {
          ...JSON.parse(d.config),
          base: language ? undefined : id,
          language,
          arena: language ? id : jobs.find((j) => j.id === id).arena,
          strategy: d.strategy,
        });
      },
      '创建任务',
    );
  }
  if (name === 'task') {
    const { ticket, ...t } = w.tasks.find((t) => t.id === id);
    return show('实验历史与敏感性', t);
  }
  if (name === 'compare') {
    const rows = w.jobs.map((j) => [j.id, short(j.id) + ' / ' + j.name]);
    return form(
      '版本对比',
      picker('a', '基准', rows) + picker('b', '候选', [...rows].reverse()),
      async (d) => {
        const [a, b] = await Promise.all([d.a, d.b].map((id) => api('source', { id })));
        const scores = [d.a, d.b].map((id) => w.jobs.find((j) => j.id === id).scores);
        show('源码与指标差异', json(scores) + '\n' + diff(json(a), json(b)));
      },
      '比较',
    );
  }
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
  if (['problem', 'source', 'job'].includes(name)) {
    const read = async (offset = 0) => {
      const r = await api(name, name === 'source' ? { id } : { id, offset });
      const text =
        name === 'problem'
          ? r.title + '\n\n' + r.statement + '\n\n' + json({ ...r, statement: undefined })
          : json(r);
      return modal(
        { problem: '题面与开发集', source: '算法源码', job: '评测报告' }[name],
        '<pre>' + esc(text) + '</pre>',
        r.next != null ? () => read(r.next) : undefined,
        '下一页',
      );
    };
    return read();
  }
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
