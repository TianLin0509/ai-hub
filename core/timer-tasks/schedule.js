'use strict';
// 定时任务的时间规则（2026-12-02）：一律按北京时间算，和电脑系统时区无关（见 core/hub-assistant/rotation.js 的同类说明）。
// 规则种类：daily 每天 / weekdays 工作日 / weekly 每周几 / interval 时段内每隔 N 分钟 / once 一次性。
const BJ = 8 * 3600000, DAY = 86400000, MIN = 60000;
const KINDS = ['daily', 'weekdays', 'weekly', 'interval', 'once'];
const WEEK = ['一', '二', '三', '四', '五', '六', '日'];

const pad = n => String(n).padStart(2, '0');
const parseHm = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); if (!m) return null; const h = +m[1], mi = +m[2]; return h < 24 && mi < 60 ? h * 60 + mi : null; };
const hm = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
// 北京时间的「日序号」与当天 0 点（UTC 毫秒）。
const bjDay = t => Math.floor((t + BJ) / DAY);
const dayStart = d => d * DAY - BJ;
// 周一=1 … 周日=7（1970-01-01 是周四）。
const weekdayOf = d => ((d + 3) % 7) + 1;
const dateOf = d => new Date(dayStart(d) + BJ).toISOString().slice(0, 10);

function normalizeSchedule(raw = {}) {
  const kind = KINDS.includes(raw.kind) ? raw.kind : null;
  if (!kind) throw Error('请选择时间规则：每天 / 工作日 / 每周 / 间隔 / 一次');
  const out = { kind };
  if (kind === 'interval') {
    const every = Math.round(Number(raw.everyMin));
    if (!(every >= 5 && every <= 24 * 60)) throw Error('间隔要在 5 分钟到 24 小时之间');
    const from = parseHm(raw.from || '00:00'), to = parseHm(raw.to || '23:59');
    if (from == null || to == null || to < from) throw Error('时段写法应为 09:00–21:00，且结束不早于开始');
    Object.assign(out, { everyMin: every, from: hm(from), to: hm(to) });
    const days = [...new Set((Array.isArray(raw.days) && raw.days.length ? raw.days : [1, 2, 3, 4, 5, 6, 7]).map(Number))].filter(d => d >= 1 && d <= 7).sort();
    if (!days.length) throw Error('至少选一天');
    out.days = days;
    return out;
  }
  const times = [...new Set((Array.isArray(raw.times) ? raw.times : [raw.time]).map(parseHm).filter(v => v != null))].sort((a, b) => a - b);
  if (!times.length) throw Error('请填时间，例如 08:30');
  if (times.length > 24) throw Error('一天最多 24 个时间点');
  out.times = times.map(hm);
  if (kind === 'weekly') {
    const days = [...new Set((raw.days || []).map(Number))].filter(d => d >= 1 && d <= 7).sort();
    if (!days.length) throw Error('每周规则至少选一天');
    out.days = days;
  }
  if (kind === 'once') {
    const date = String(raw.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z')) || new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) throw Error('一次性任务请填有效日期，例如 2026-12-03');
    out.date = raw.date;
  }
  return out;
}

function dayAllowed(s, d) {
  const w = weekdayOf(d);
  if (s.kind === 'weekdays') return w <= 5;
  if (s.kind === 'weekly' || s.kind === 'interval') return (s.days || []).includes(w);
  if (s.kind === 'once') return dateOf(d) === s.date;
  return true;
}
// 某一天（北京日序号）内的全部触发时刻（UTC 毫秒，升序）。
function slotsOfDay(s, d) {
  if (!dayAllowed(s, d)) return [];
  const base = dayStart(d);
  if (s.kind === 'interval') {
    const out = [], from = parseHm(s.from), to = parseHm(s.to);
    for (let m = from; m <= to; m += s.everyMin) out.push(base + m * MIN);
    return out;
  }
  return s.times.map(t => base + parseHm(t) * MIN);
}
// 严格晚于 after 的下一个触发时刻；没有了（一次性已过）返回 null。最多往后看 8 天。
function nextAt(s, after) {
  if (s.kind === 'once') { const d = bjDay(Date.parse(s.date + 'T00:00:00+08:00')); for (const t of slotsOfDay(s, d)) if (t > after) return t; return null; }
  const d0 = bjDay(after);
  for (let d = d0; d <= d0 + 8; d++) for (const t of slotsOfDay(s, d)) if (t > after) return t;
  return null;
}
// 一段时间内的触发次数（今天还要跑几次之类）。
function countBetween(s, from, to) {
  let n = 0;
  for (let d = bjDay(from); d <= bjDay(to); d++) for (const t of slotsOfDay(s, d)) if (t > from && t <= to) n++;
  return n;
}
// 给人看的规则：「工作日 08:30」「每周一、三 09:00」「工作日 09:00–21:00 每 2 小时」。
function describe(s) {
  const daysText = days => days.length === 7 ? '每天' : days.join(',') === '1,2,3,4,5' ? '工作日' : days.join(',') === '6,7' ? '周末' : '每周' + days.map(d => WEEK[d - 1]).join('、');
  if (s.kind === 'interval') {
    const every = s.everyMin % 60 === 0 ? `${s.everyMin / 60} 小时` : `${s.everyMin} 分钟`;
    const span = s.from === '00:00' && s.to === '23:59' ? '' : ` ${s.from}–${s.to}`;
    return `${daysText(s.days)}${span} 每 ${every}`;
  }
  const times = s.times.join('、');
  if (s.kind === 'daily') return `每天 ${times}`;
  if (s.kind === 'weekdays') return `工作日 ${times}`;
  if (s.kind === 'weekly') return `${daysText(s.days)} ${times}`;
  return `${s.date.slice(5)} ${times}（一次）`;
}
// 「今天 08:30」「明天 09:00」「周五 18:00」「12-09 08:30」。
function whenText(t, now = Date.now()) {
  if (!t) return '—';
  const d = bjDay(t), n = bjDay(now), clock = new Date(t + BJ).toISOString().slice(11, 16);
  if (d === n) return `今天 ${clock}`;
  if (d === n + 1) return `明天 ${clock}`;
  if (d === n - 1) return `昨天 ${clock}`;
  if (d > n && d - n < 7) return `周${WEEK[weekdayOf(d) - 1]} ${clock}`;
  return `${dateOf(d).slice(5)} ${clock}`;
}

module.exports = { BJ, DAY, KINDS, normalizeSchedule, slotsOfDay, nextAt, countBetween, describe, whenText, bjDay, dayStart, weekdayOf, dateOf, parseHm };
