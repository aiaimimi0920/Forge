import { $, api, request, btn, table, esc, opts, fmt, short, bar, empty } from './ui.js';
import { nodeTable } from './fleet.js';
import { verdict } from './report.js';
import { clearBuffers, canRetry } from './solve.js';
const sections = {
  home: '项目概览',
  problems: '题库与版本',
  arena: '竞赛与排名',
  lab: '评测与实验',
  research: '研发任务',
  registry: '算法仓库',
  nodes: '节点与授权',
};
let user,
  admin,
  author,
  participant,
  projects,
  w,
  page = 'home',
  arena = '',
  rank = 'score',
  view = 0,
  loading = 0;
const project = () => $('#project').value,
  by = (rows, id) => rows.find((x) => x.id === id);
const action = (name, text, id) => btn(name, '＋ ' + text, id, 'primary');
const labels = {
  active: '进行中',
  paused: '已暂停',
  official: '正式',
  dev: '开发',
  final: '终测',
};
const state = (k) => '<span class="' + (k === 'done' ? 'good' : '') + '">' + esc(labels[k] || k) + '</span>';
const list = (rows, fn) => rows.map((v) => [v.id, fn(v)]);
function jobs(rows) {
  return table(
    ['提交', '竞赛', '参赛者', '语言', '阶段', '状态', '已处理', '得分', '中位 ms', '操作'],
    rows.map((j) => [
      btn('job', short(j.id), j.id, 'link'),
      esc(by(w.arenas, j.arena)?.title),
      esc(j.name),
      j.language,
      state(j.stage),
      verdict(j),
      '<progress max="' + j.total + '" value="' + j.completed + '"></progress>' + j.completed + '/' + j.total,
      fmt(j.scores?.score),
      fmt(j.scores?.ms),
      btn('source', '源码', j.id) +
        (participant && canRetry(w, j) ? btn('retry', '修改重交', j.id) : '') +
        (['queued', 'running'].includes(j.state) ? btn('cancel', '取消', j.id, 'danger') : '') +
        (admin && j.state === 'done'
          ? j.stage === 'official'
            ? btn('final', '独立终测', j.id)
            : j.stage === 'final'
              ? btn('archive', '归档', j.id)
              : ''
          : ''),
    ]),
    '还没有可见的评测，前往竞赛提交算法。',
  );
}
function versions() {
  return table(
    ['编号', '题目', '题型', '语言', '发布版本', '操作'],
    [...w.versions]
      .reverse()
      .map((v) => [
        esc(v.code),
        btn('problem', v.title, v.id, 'link'),
        v.type,
        v.languages.join(' / '),
        short(v.id),
        btn('problem', participant ? '查看题面与做题' : '查看题面', v.id) +
          (admin ? btn('arena', '创建竞赛', v.id) : ''),
      ]),
    '暂无发布版本',
  );
}
async function render() {
  const ticket = ++view;
  const main = $('main');
  const title = sections[page];
  $('#crumb').textContent = 'Forge   /   ' + (w?.project.name || '未选择项目') + '   /   ' + title;
  $('nav').innerHTML = Object.entries(sections)
    .filter(([k]) => admin || !['research', 'nodes'].includes(k))
    .map(
      ([k, v], i) =>
        '<button data-action="nav" data-id="' +
        k +
        '" class="' +
        (k === page ? 'active' : '') +
        '"><i>0' +
        (i + 1) +
        '</i>' +
        v +
        '</button>',
    )
    .join('');
  let primary = '',
    body = '';
  const heading =
    '<div><div class="kicker">FORGE / ' + page.toUpperCase() + '</div><h1>' + title + '</h1></div>';
  if (!w) {
    if (admin) {
      body = empty('新建项目后即可发布题目、组织竞赛。');
      primary = action('project', '新建项目');
    } else if (user.naccount) {
      body = empty('使用 NAccount 登录后即可查看已获授权的项目。');
      primary = btn('login', '使用 NAccount 登录', '', 'primary');
    } else body = empty('本站尚未配置 NAccount 登录，请联系管理员。');
  } else if (page === 'home') {
    primary = author
      ? action('draft', '新建题目')
      : participant && w.arenas.length
        ? action('submit', '开始做题')
        : '';
    body =
      '<div class="summary">' +
      [
        ['当前空间 · ' + (w.project.public ? '公开' : '私有'), w.project.name],
        ['已发布版本', w.versions.length],
        ['竞赛', w.arenas.length],
        ['评测进行中', w.jobs.filter((j) => ['running', 'queued'].includes(j.state)).length],
      ]
        .map(([k, v]) => '<section><small>' + esc(k) + '</small><b>' + esc(v) + '</b></section>')
        .join('') +
      '</div>' +
      bar('最近评测', btn('nav', '全部实验 →', 'lab')) +
      jobs(w.jobs.slice(-5).reverse()) +
      bar('最新题目', btn('nav', '进入题库 →', 'problems')) +
      versions();
  } else if (page === 'problems') {
    primary = author ? action('draft', '新建题目') : '';
    body =
      (author
        ? bar('工作草稿') +
          table(
            ['题目', '修订', '状态', '操作'],
            w.drafts.map((d) => [
              esc(d.title),
              d.rev,
              d.published ? '有发布记录' : '未发布',
              btn('draft', '编辑', d.id) + (admin ? btn('publish', '审核发布', d.id) : ''),
            ]),
          )
        : '') +
      bar('不可变版本') +
      versions();
  } else if (page === 'arena') {
    if (!by(w.arenas, arena))
      arena = (
        w.arenas.findLast((a) => !a.frozen && a.start <= Date.now() && (!a.end || Date.now() < a.end)) ||
        w.arenas.at(-1)
      )?.id;
    if (!arena) body = empty('请从已发布版本创建竞赛。');
    else {
      const a = by(w.arenas, arena);
      const b = await api('board', { id: arena });
      if (ticket !== view) return;
      if (!Object.hasOwn(b.ranks, rank) && rank !== 'pareto') rank = 'score';
      const ids = rank === 'pareto' ? b.pareto : b.ranks[rank];
      const closed = a.frozen || (a.end && Date.now() >= a.end);
      primary = participant && !closed && a.start <= Date.now() ? action('submit', '开始做题', a.id) : '';
      body =
        bar(
          '竞赛场次',
          '<select aria-label="竞赛" id="arena">' +
            opts(list(w.arenas, (a) => a.title)) +
            '</select>' +
            btn('problem', '查看题面', a.version) +
            (admin && !closed ? btn('freeze', '冻结', a.id, 'danger') : ''),
        ) +
        '<p class="dim">' +
        a.mode +
        '　/　' +
        a.sharing +
        '　/　' +
        (closed ? '已冻结' : a.start > Date.now() ? '未开始' : '开放中') +
        '　/　每人 ' +
        a.limit +
        ' 次</p><br>' +
        bar(
          '排行榜',
          '<select id="rank" aria-label="排行指标">' +
            opts([...Object.keys(b.ranks), ['pareto', 'Pareto 前沿']]) +
            '</select>',
        ) +
        table(
          ['排名', '版本', '参赛者', '语言', '总体得分', '延迟 ms', '内存 KiB', '目标值', '前沿'],
          ids.map((id, i) => {
            const r = by(b.rows, id);
            return [
              i + 1,
              admin ||
              by(w.jobs, id) ||
              (user.project === project() &&
                (['open', 'collab'].includes(a.sharing) ||
                  (a.sharing === 'delayed' && a.end && Date.now() >= a.end)))
                ? btn('source', short(id), id, 'link')
                : short(id),
              esc(r.name),
              r.language,
              fmt(r.scores.score),
              fmt(r.scores.ms),
              fmt(r.scores.memory),
              fmt(r.scores[rank]),
              b.pareto.includes(id) ? '<span class="good">◆ Pareto</span>' : '—',
            ];
          }),
          '暂无通过正式评测的算法',
        );
    }
  } else if (page === 'lab') {
    primary = participant && w.arenas.length ? action('submit', '提交算法') : '';
    body = bar('评测队列', w.jobs.length > 1 ? btn('compare', '版本对比') : '') + jobs([...w.jobs].reverse());
    const points = w.jobs.filter((j) => j.scores && j.stage === 'official');
    const max = Math.max(1, ...points.map((j) => j.scores.score));
    body +=
      bar('正式得分 · 按提交顺序') +
      table(
        ['版本', '得分', '版本说明', '父版本'],
        points.map((j) => [
          short(j.id),
          '<meter min="0" max="' + max + '" value="' + j.scores.score + '"></meter>' + fmt(j.scores.score),
          esc(j.note),
          btn('lineage', j.parents.length ? j.parents.map(short).join(' / ') : '查看谱系', j.id, 'link'),
        ]),
      );
  } else if (page === 'research') {
    primary = action('research', '新建任务');
    body = table(
      ['策略', '任务', '状态', '提交', '已占用 Token', '已占用 µUSD', '操作'],
      w.tasks.map((t) => [
        t.strategy,
        short(t.id),
        t.reason === 'unknown'
          ? '<span role="alert">' + (t.state === 'cancelled' ? '已取消' : '已停止') + ' · 用量待核对</span>'
          : state(t.state),
        t.jobs.length + '/' + t.limit,
        t.spentTokens,
        t.spentMicros,
        btn('task', '分析', t.id) +
          (t.state === 'active'
            ? btn('pause', '暂停', t.id) + (t.strategy !== 'agent' ? btn('tick', '推进', t.id) : '')
            : t.state === 'paused'
              ? btn('resume', '继续', t.id)
              : '') +
          (['active', 'paused'].includes(t.state) ? btn('stop', '取消', t.id, 'danger') : ''),
      ]),
    );
  } else if (page === 'registry')
    body = table(
      ['交付包', '作者', '语言', '终测', '泛化', '操作'],
      w.packages.map((b) => [
        short(b.id),
        esc(b.name),
        b.language,
        fmt(b.validation.final.score),
        fmt(b.validation.general?.score),
        admin || b.owner === user.id ? btn('export', '下载算法包', b.id) : '受限',
      ]),
    );
  else {
    primary =
      '<div class="actions">' +
      btn('audit', '审计记录') +
      btn('access', '签发 API 密钥') +
      action('grant', '授权 NAccount 用户') +
      '</div>';
    body =
      nodeTable(w, projects) +
      bar('项目授权') +
      table(
        ['名称', '角色', '身份 ID', '位置', '最近领取检查', '操作'],
        w.people.map((n) => [
          esc(n.name),
          n.role + (n.revoked ? '' : n.canRotate ? ' · API' : ' · NAccount'),
          esc(n.id),
          n.role === 'runner' ? n.location : '—',
          n.revoked ? '已撤销' : n.seen ? esc(new Date(n.seen).toLocaleString()) : '—',
          (n.calibrations ? btn('calibration', '校准数据', n.id) : '') +
            (n.revoked
              ? n.calibrations
                ? ''
                : '—'
              : (n.canRotate ? btn('rotate', '换钥', n.id) : '') + btn('revoke', '撤销', n.id, 'danger')),
        ]),
      );
    const pool = w.cloud;
    body += bar(
      '云端计算池' + (pool?.paused ? ' · 已暂停' : ''),
      pool
        ? btn('cloudstate', '查看配置') + btn('cloudcontrol', '预算与启停') + btn('cloudbill', '账单核对')
        : action('pool', '登记计算池'),
    );
    if (pool) {
      body +=
        '<p class="dim">已预留 ' +
        fmt(pool.spent) +
        ' / ' +
        fmt(Math.min(pool.creditMicros, pool.budgetMicros)) +
        ' µUSD · 截止 ' +
        esc(new Date(pool.expires).toLocaleString()) +
        '</p>' +
        table(
          [
            '实例',
            '区域',
            '状态',
            '确认启动次数',
            '已停止时段（秒）',
            '单次上限（秒）',
            '单次预留 µUSD',
            '最晚停机',
          ],
          pool.pool.map((vm) => [
            esc(vm.instance),
            esc(vm.zone),
            esc(vm.phase),
            vm.starts || 0,
            fmt((vm.observedMs || 0) / 1000),
            vm.maxSeconds,
            vm.reserveMicros,
            vm.stopAt && vm.phase !== 'stopped' ? esc(new Date(vm.stopAt).toLocaleString()) : '—',
          ]),
        );
    } else body += empty('未登记云节点。登记不会启动实例，云端操作还需单独授权调度器。');
  }
  main.innerHTML = '<div><div class="bar">' + heading + primary + '</div>' + body + '</div>';
  if ($('#arena')) {
    $('#arena').value = arena;
    $('#arena').onchange = (e) => {
      arena = e.target.value;
      safe(render);
    };
  }
  if ($('#rank')) {
    $('#rank').value = rank;
    $('#rank').onchange = (e) => {
      rank = e.target.value;
      safe(render);
    };
  }
}
function clearProjectLink() {
  if (new URLSearchParams(location.hash.slice(1)).has('project'))
    history.replaceState(null, '', location.pathname + location.search);
}
const workspace = (project, isAdmin) =>
  api('workspace', { project, includeRunners: page === 'nodes' && isAdmin });
async function refresh(selected = project()) {
  const current = ++loading;
  ++view;
  let [nextUser, nextProjects] = await Promise.all([api('me'), api('projects')]);
  if (current !== loading) return;
  const next = by(nextProjects, selected)?.id || nextUser.project || nextProjects.at(-1)?.id || '';
  if (nextUser.role === 'guest' || !next) clearProjectLink();
  const grant = by(nextProjects, next)?.switchIdentity;
  if (grant) {
    await request('/auth/switch/' + grant, {});
    [nextUser, nextProjects] = await Promise.all([api('me'), api('projects')]);
    if (nextUser.project !== next) throw Error('身份切换失败，请重新登录');
  }
  const data = next ? await workspace(next, nextUser.role === 'admin') : null;
  if (current !== loading) return;
  if (user && user.id !== nextUser.id) clearBuffers();
  user = nextUser;
  admin = user.role === 'admin';
  if (!admin && (page === 'nodes' || page === 'research')) page = 'home';
  author = admin || (user.project === next && user.role === 'author');
  participant = author || (user.project === next && ['agent', 'member'].includes(user.role));
  $('#user').textContent = user.name || '访客';
  $('#create').hidden = !admin;
  $('#auth').disabled = user.role === 'guest' && !user.naccount;
  $('#auth').textContent =
    user.role !== 'guest' ? '退出' : user.naccount ? 'NAccount 登录' : 'NAccount 未配置';
  projects = nextProjects;
  $('#project').innerHTML = opts(list(projects, (p) => p.name));
  $('#project').value = next;
  if (next && user.role !== 'guest') history.replaceState(null, '', '#project=' + encodeURIComponent(next));
  w = data;
  await render();
}
async function safe(fn) {
  $('#error').hidden = true;
  try {
    await fn();
  } catch (e) {
    $('#error').hidden = false;
    $('#error').textContent = e.message;
  }
}
import { commands } from './forms.js';
function execute(name, id) {
  if (name === 'login') {
    if (user.role === 'guest' && user.naccount) location.assign('/auth/login');
    return;
  }
  if (name === 'nav') {
    page = id;
    if (page === 'nodes' && admin) return refresh();
    return render();
  }
  const origin = project();
  const go = (section, match) => {
    if (document.body.hidden || origin !== project()) return;
    page = section;
    if (match) arena = match;
    $('main').scrollTop = 0;
    return safe(() => refresh());
  };
  return commands(name, id, { w, project: project(), projects, refresh, arena, participant, user, go });
}
$('body').addEventListener('click', (e) => {
  const b = e.target.closest('[data-action]');
  if (b) safe(() => execute(b.dataset.action, b.dataset.id));
});
$('#project').onchange = () => {
  arena = '';
  safe(() => refresh());
};
$('#create').onclick = () => execute('project');
$('#reload').onclick = () => safe(() => refresh());
const sessions = typeof BroadcastChannel === 'function' ? new BroadcastChannel('forge-session') : null;
function leaveWorkspace() {
  clearBuffers();
  ++loading;
  ++view;
  clearProjectLink();
  $('dialog').close();
  $('#fields').replaceChildren();
  document.body.hidden = true;
  location.replace('/');
}
if (sessions)
  sessions.onmessage = ({ data }) => {
    if (data === 'logout') leaveWorkspace();
  };
window.addEventListener('pageshow', (event) => {
  if (event.persisted) leaveWorkspace();
});
$('#auth').onclick = () =>
  safe(async () => {
    if (user.role === 'guest') return execute('login');
    await request('/auth/logout', {});
    sessions?.postMessage('logout');
    leaveWorkspace();
  });
const theme = (light) => {
  document.documentElement.classList.toggle('light', light);
  $('#theme').textContent = light ? '深色' : '浅色';
};
theme(localStorage.theme === 'light');
$('#theme').onclick = () => {
  const light = localStorage.theme !== 'light';
  localStorage.theme = light ? 'light' : 'dark';
  theme(light);
};
safe(() => refresh(new URLSearchParams(location.hash.slice(1)).get('project')));
let polling = false,
  lastCheck = Date.now();
setInterval(async () => {
  const blocked = () => document.hidden || $('dialog').open || $('main select:focus') || !$('#error').hidden;
  if (polling || blocked() || !w || project() !== w.project.id) return;
  const now = Date.now(),
    selected = by(w.arenas, arena),
    previous = lastCheck;
  lastCheck = now;
  if (selected && [selected.start, selected.end].some((t) => t > previous && t <= now)) {
    if (selected.series)
      arena =
        w.arenas.find((a) => a.series === selected.series && a.start <= now && a.end > now)?.id || arena;
    await safe(render);
  }
  if (
    !w.jobs.some((j) => ['queued', 'running'].includes(j.state)) &&
    !w.tasks.some((t) => t.state === 'active') &&
    !(page === 'nodes' && admin)
  )
    return;
  polling = true;
  const before = view,
    current = w;
  try {
    await safe(async () => {
      const data = await workspace(current.project.id, admin);
      if (before !== view || current !== w || blocked() || project() !== data.project.id) return;
      if (JSON.stringify(data) === JSON.stringify(current)) return;
      const scroll = [...document.querySelectorAll('.board')].map((b) => b.scrollLeft);
      w = data;
      await render();
      document.querySelectorAll('.board').forEach((b, i) => (b.scrollLeft = scroll[i] || 0));
    });
  } finally {
    polling = false;
  }
}, 5000);
