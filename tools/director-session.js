// A separate heartbeat also covers a long model request. A failed heartbeat
// stops further ticks, not the receipt for a call already sent.
export async function supervise(id, invoke, work, interval = 15000) {
  const run = crypto.randomUUID();
  const send = (action) => invoke('directorsession', { id, run, action });
  await send('start');
  let failure,
    pending,
    timer,
    stopped = false;
  function schedule() {
    timer = setTimeout(() => {
      pending = send('beat')
        .then(() => {
          if (!stopped) schedule();
        })
        .catch((err) => {
          failure = err;
        });
    }, interval);
  }
  schedule();
  const guarded = async (op, data) => {
    if (op !== 'tick') return invoke(op, data);
    if (failure) throw failure;
    return invoke(op, { ...data, run });
  };
  let completed = false;
  try {
    const result = await work(guarded);
    completed = true;
    return result;
  } finally {
    stopped = true;
    clearTimeout(timer);
    await pending;
    try {
      await send(completed ? 'release' : 'failed');
    } catch (err) {
      if (completed) throw err;
      console.error('未确认 director 会话结束，请检查任务运行状态。');
    }
  }
}
