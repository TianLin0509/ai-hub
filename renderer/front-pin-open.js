'use strict';

// 左栏「前台」空行的按需启动：点一下就把前台建好并切进去。
// 1.3.0 复测：主进程的回话常比「会话已建」广播先到，本窗口会话表里还没有它时 selectSession 认不出、直接返回，
//   第一次点只在后台建好前台、得再点一次才进得去。所以等它进会话表（默认最多 10 秒）再切。
// c2 审查补的时序：
//   - 回执 ok:false 带旧编号是「原会话没打开 / 上次结果待核对」，不是启动成功；
//   - 等不到它进表就不硬选、不算已启动；
//   - 点下那一刻就记住导航序号和前台绑定：期间用户切会话、进群聊、回主页，或前台换了班，
//     都以用户后来的操作和新绑定为准——迟到的回执不抢着跳，也不把绑定写回旧编号。
// 返回 { status: 'failed' | 'not-synced' | 'started', sessionId?, navigated?, error? }；invoke 抛错原样抛出。
async function openFrontOnDemand({ invoke, hasSession, navSeq, getBound, setBound, select,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), waitTries = 50, waitMs = 200 }) {
  const navAtClick = navSeq(), bindAtClick = getBound();
  const r = await invoke();
  if (!r?.sessionId || r.ok === false) return { status: 'failed', error: r?.error || r?.message || '没有拿到前台会话' };
  const current = getBound();
  const rebound = current !== bindAtClick && !!current && current !== r.sessionId;
  if (!rebound) setBound(r.sessionId);
  for (let i = 0; i < waitTries && !hasSession(r.sessionId); i++) await sleep(waitMs);
  if (!hasSession(r.sessionId)) return { status: 'not-synced', sessionId: r.sessionId };
  if (rebound || navSeq() !== navAtClick || getBound() !== r.sessionId) return { status: 'started', sessionId: r.sessionId, navigated: false };
  await select(r.sessionId);
  return { status: 'started', sessionId: r.sessionId, navigated: true };
}

module.exports = { openFrontOnDemand };
