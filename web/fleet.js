import { bar, btn, esc, field, modal, short, table } from './ui.js';

const status = { idle: '空闲', busy: '执行中', offline: '离线', paused: '已暂停', untrusted: '未授信' };

export function nodeTable(w, projects) {
  const nodes = w.runners || [];
  const name = (id) => projects.find((p) => p.id === id)?.name || short(id);
  return (
    bar('算力节点 · ' + nodes.filter((n) => n.status === 'idle').length + ' 空闲') +
    table(
      ['节点', '状态', '可用语言', '内存上限', '共享范围', '调度'],
      nodes.map((n) => {
        const own = n.scope === w.project.id;
        const shares = n.sharedProjects || [];
        return [
          esc(n.name),
          (status[n.status] || '未知') + (n.busy && n.paused ? ' · 停领中' : ''),
          esc(n.languages.join(' / ')),
          esc(n.memoryMB) + ' MB',
          !own
            ? '来自 ' + esc(name(n.scope))
            : shares.length
              ? shares.map((id) => esc(name(id))).join('、')
              : '仅本项目',
          own && n.location === 'local' && n.trusted ? btn('dispatch', '调度设置', n.id) : '—',
        ];
      }),
      '尚无算力节点',
    )
  );
}

export function configureNode(w, projects, id, mutate) {
  const n = w.runners.find((node) => node.id === id);
  const list = w.project.public ? [] : projects.filter((p) => !p.public && p.id !== w.project.id);
  const modes = [
    ['run', '正常领取'],
    ['pause', '暂停新任务'],
  ];
  const shares = n.sharedProjects || [];
  return modal(
    '调度设置 · ' + n.name,
    field('mode', '领取状态', null, n.paused ? modes.reverse() : modes) +
      list
        .map((p) => {
          const options = [
            ['deny', '不共享'],
            ['allow', '允许领取'],
          ];
          return field(
            p.id,
            p.name + ' · ' + short(p.id),
            null,
            shares.includes(p.id) ? options.reverse() : options,
          );
        })
        .join('') +
      '<small>允许后，节点能读取该私有项目分派的源码和隐藏用例。停领不会中断当前任务。</small>',
    (data) =>
      mutate('dispatch', {
        id,
        project: n.scope,
        revision: n.dispatchRev || 0,
        paused: data.mode === 'pause',
        sharedProjects: list.filter((p) => data[p.id] === 'allow').map((p) => p.id),
      }),
    '保存调度',
  );
}
