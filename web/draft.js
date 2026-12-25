const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
export async function partition(api, data) {
  if (!Array.isArray(data.problem?.cases) || bytes(data) <= 7500000) return data;
  const { cases, ...definition } = data.problem;
  if ('shards' in definition || cases.length > 256) throw Error('请使用单一数据来源，每版最多 256 个用例');
  const shards = [];
  let chunk = [],
    size = 0;
  const flush = async () => {
    shards.push((await api('shard', { project: data.project, cases: chunk })).id);
    chunk = [];
    size = 0;
  };
  for (const row of cases) {
    const n = bytes(row) + 1;
    if (n > 8200000) throw Error('单用例过大');
    if (chunk.length && size + n > 7500000) await flush();
    chunk.push(row);
    size += n;
  }
  if (chunk.length) await flush();
  return { ...data, problem: { ...definition, shards } };
}
