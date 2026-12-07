'use strict';
// （状态 / 一句话 / 进度 / 新发现 / 等你拍板，模板见 ~/.agents/templates/进展卡模板.md）。
// 这里只做纯解析和分类，不碰文件系统；读卡、监听、代写在 main/progress-card-service.js。

const STATUSES = ['顺利', '有风险', '卡住', '已完成'];
// 卡在跑、但超过这么久没更新，就算「久未更新」，Hub 开始代写（2026-10-27 原型定稿值）。
const STALE_MS = 40 * 60 * 1000;
const FIELDS = { 这件活: 'task', 状态: 'status', 一句话: 'line', 进度: 'progress', 新发现: 'finding', 等你拍板: 'decide', 白话解读: 'explain' };
// 12-02 统计近两天 102 张卡，只有 21 张五行齐全。常见偏差：「状态（12-02 00:3x）：」带括号、
// 「要你定的事：」换了说法、键名加粗。这些照样认；写法提醒由写卡时的钩子（~/.claude/scripts/card-format-check.py）负责。
const ALIASES = { 要你定的事: '等你拍板', 待你定: '等你拍板', 等你定: '等你拍板', 要你拍板: '等你拍板', 待你拍板: '等你拍板' };
const KEY_RE = new RegExp('^\\s*[-*]?\\s*(?:\\*\\*)?(' + [...Object.keys(FIELDS), ...Object.keys(ALIASES)].join('|')
  + ')(?:\\*\\*)?\\s*(?:[（(][^）)\\n]{0,40}[）)])?\\s*(?:\\*\\*)?\\s*[:：]\\s*(?:\\*\\*)?\\s*(.*)$');
const NONE = /^(无|没有|暂无|none|n\/a|-|—)?[。.]?$/i;
// 拍板行另外放宽：「无；审查由负责人接续……」「无（等合入后再重启）」也算没有（负责人看板、当前概览原来就这么认，这里统一）。
// 只用在拍板行：其他行「没有 P0 问题，但……」是真内容。分隔符不含空格，「没有 blocker，但是否今晚发版？」仍是问题。
const NO_DECISION = /^(?:无|没有|暂无|none)(?:[；;，,。（(]|$)/i;

function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
function orNull(s) { const v = clean(s); return NONE.test(v) ? null : v; }

// 普通回答里的可选进展块（2026-10-31）：只有 AI 在「白话解读」下面主动写出
// 「进展概述」才进入左侧「进展」页。这里不要求固定的 Markdown 写法，也不把
// 进展概述注入回答卡；原文仍按普通回答自然显示。
function parseProgressOverview(text) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  const white = /(?:^|\r?\n|\\n)\s*(?:#{1,6}\s*)?(?:\*\*)?白话解读\s*[:：]?(?:\*\*)?\s*/m.exec(s);
  if (!white) return null;
  const from = white.index + white[0].length;
  const overview = /(?:^|\r?\n|\\n)\s*(?:#{1,6}\s*)?(?:\*\*)?进展概述\s*[:：]?(?:\*\*)?\s*/m.exec(s.slice(from));
  if (!overview) return null;
  const start = from + overview.index + overview[0].length;
  const lines = s.slice(start).split(/\r?\n|\\n/);
  const out = [];
  for (const line of lines) {
    if (out.length && /^\s*(?:#{1,6}\s+|---+\s*$|(?:\*\*)?(?:检查顺序|下一步|限制|白话解读|进展概述)\s*[:：]?(?:\*\*)?(?:\s|$))/.test(line)) break;
    out.push(line);
  }
  const value = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return value ? value.slice(0, 1600) : null;
}

function assistantTextFromRecord(record) {
  if (!record || typeof record !== 'object') return '';
  if (record.source === 'MODEL' && record.type === 'PLANNER_RESPONSE') {
    return typeof record.content === 'string' ? record.content : '';
  }
  const payload = record.payload || record.message || record;
  const role = payload.role || record.role || (record.type === 'assistant' ? 'assistant' : '')
    || (record.payload && record.payload.type === 'agent_message' ? 'assistant' : '');
  if (role !== 'assistant' && !(record.payload && record.payload.type === 'agent_message')) return '';
  const content = payload.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(x => x && typeof x.text === 'string').map(x => x.text).join('\n');
  if (record.payload && typeof record.payload.message === 'string') return record.payload.message;
  return typeof payload.message === 'string' ? payload.message : '';
}

function normalizeStatus(raw) {
  const s = clean(raw);
  if (STATUSES.includes(s)) return s;
  // 模板里的占位「<顺利 / 有风险 / 卡住 / 已完成>」或写成一句话时，按最严重的关键词认。
  if (/[<＜]/.test(s)) return null;
  if (/卡住|阻塞|失败/.test(s)) return '卡住';
  if (/风险|异常|超时/.test(s)) return '有风险';
  if (/已完成|完成了|全部完成/.test(s)) return '已完成';
  if (/顺利|正常|进行中/.test(s)) return '顺利';
  return null;
}

// 「已完成 3 项，正在做 X，还剩 2 项」→ { done: 3, total: 5 }；只写了一半就只给能确定的。
function parseCounts(text) {
  const s = String(text || '');
  const done = /已完成\s*(\d+)\s*(?:项|个|步|批)?/.exec(s);
  const left = /(?:还剩|剩余|剩下)\s*(\d+)\s*(?:项|个|步|批)?/.exec(s);
  const frac = /(\d+)\s*\/\s*(\d+)/.exec(s);
  if (done && left) return { done: +done[1], total: +done[1] + +left[1] };
  if (frac && +frac[2] > 0) return { done: +frac[1], total: +frac[2] };
  return { done: done ? +done[1] : null, total: null };
}

// 2026-11-25：拍板行可写成「问题｜推荐：…｜不回：…」，「不回」是不回复的后果（当前概览弹窗显示）；旧写法照旧解析。
function splitDecision(text) {
  let v = orNull(text);
  if (!v || NO_DECISION.test(v)) return null;
  let ifNoReply = '';
  const tail = /[｜|，,；;。\s]*不回(?:复)?(?:会怎样|的话|后果)?\s*[:：]\s*(.+)$/.exec(v);
  if (tail && tail.index > 0) { ifNoReply = clean(tail[1]); v = v.slice(0, tail.index); }
  const m = /^(.*?)[｜|，,；;。\s]*推荐[:：]?\s*(.+)$/.exec(v);
  const out = m && clean(m[1]) ? { question: clean(m[1]), recommendation: clean(m[2].replace(/[｜|]\s*$/, '')) } : { question: clean(v.replace(/[｜|]\s*$/, '')), recommendation: '' };
  return ifNoReply ? { ...out, ifNoReply } : out;
}

// 显式写法「等你拍板：要你动手：…」；没写前缀时两条兜底，拿不准一律保持拍板（12-05 教训：漏报比噪声更伤）。
const TODO_PREFIX = /^(?:要你动手|需要你动手|请你动手)\s*[:：]\s*/;
const ACTION_HEAD = /^(?:请你?|麻烦你?|需要你|要你|方便时|方便的时候|有空时?|空了|何时|什么时候|啥时候|今晚|现在)?\s*(?:在[^，,。；;｜|\s]{1,10}?)?\s*(?:亲自|手动)?\s*(?:重启|扫码|登录|登陆|授权|点一下|点个|看一眼|过一眼)(?!页|方式|方案|流程|界面|逻辑|模块|策略)/;
// 选择结构：有这些就是在问方向，保持拍板。
const CHOICE = /还是|或|选|要不要|是否|能否|能不能|可不可以|行不行|哪|怎么|如何|吗|[？?]/;
// 「不回」里出现否定、停摆、维持现状，说明不回和推荐不是一回事。
const NOT_SAME = /不|没|别|无法|只能|等你|保持|维持|继续|留在|停|暂缓|搁置|推迟|放弃|取消|偏/;
const DONE_WORDS = ['定版', '合入', '发版', '上线', '重启'];
const squash = s => String(s || '').replace(/最终版|定稿/g, '定版').replace(/[\s｜|，,。；;、（）()「」"']/g, '');
function commonRun(a, b) {
  let best = 0;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
    let k = 0; while (a[i + k] && a[i + k] === b[j + k]) k++;
    if (k > best) best = k;
  }
  return best;
}
// 时间与数字（R1 收紧）：推荐和不回里出现不同的时间或数字，就是时间取舍，保持拍板。问句里已有的（如「v8」）不算。
const TIME_RE = /\d+(?:[:：.]\d+)?|今晚|今天|今早|明天|明早|明晚|后天|周[一二三四五六日天末]|下周|本周|月底|月初|上午|下午|晚上|凌晨/g;
const timesOf = (s, skip) => new Set((squash(s).match(TIME_RE) || []).filter(t => !skip.includes(t)));
// 收尾动词同词时，去掉动词和语气填充词后剩下的也要相同（或都为空），才算同一结果。
const FILLER = /看完|没意见|就|以|为|按|照|直接|默认|先|再|吧|v\d+/gi;
function sameAsDefault(rec, ifNoReply, question = '') {
  if (!rec || !ifNoReply || NOT_SAME.test(ifNoReply)) return false;
  if (/^(?:就|默认|直接)?(?:按|照)(?:推荐|建议)/.test(ifNoReply)) return true;
  const q = squash(question), ta = timesOf(rec, q), tb = timesOf(ifNoReply, q);
  if (ta.size !== tb.size || [...ta].some(t => !tb.has(t))) return false;
  const a = squash(rec), b = squash(ifNoReply);
  if (commonRun(a, b) >= 4) return true;
  return DONE_WORDS.some(w => {
    if (!a.includes(w) || !b.includes(w)) return false;
    const rest = x => x.split(w).join('').replace(FILLER, '');
    return rest(a) === rest(b);
  });
}
// 动作词规则也看「不回」（R1）：不回给了另一种做法（自己会重启、改用别的）或另一个时间，是方案取舍，保持拍板；
// 只有「改动不生效、一直等着、今晚出不了」这类纯后果才降成要你动手。
const ALT_PLAN = /重启|扫码|登录|登陆|授权|自动|改为|换成|改用|会在|届时/;
function pureConsequence(ifNoReply) {
  if (!ifNoReply) return true;
  if (ALT_PLAN.test(ifNoReply)) return false;
  return !(squash(ifNoReply).match(TIME_RE) || []).length || NOT_SAME.test(ifNoReply);
}
/**
 * 拍板行原文 → { kind, decision, todo, reason }。
 * kind：decide 真拍板 / action 要你动手 / default 推荐和不回一样（负责人按推荐办）/ none 没写或写「无」。
 */
function classifyDecision(text) {
  const raw = orNull(text);
  if (!raw || NO_DECISION.test(raw)) return { kind: 'none', decision: null, todo: null, reason: null };
  const prefix = TODO_PREFIX.exec(raw);
  const d = splitDecision(prefix ? raw.slice(prefix[0].length) : raw);
  if (!d) return { kind: 'none', decision: null, todo: null, reason: null };
  const todo = (kind, reason) => ({ kind, decision: null, reason,
    todo: { kind, reason, text: d.question, ...(d.recommendation ? { recommendation: d.recommendation } : {}), ...(d.ifNoReply ? { ifNoReply: d.ifNoReply } : {}) } });
  if (prefix) return todo('action', 'prefix');
  if (ACTION_HEAD.test(d.question) && !CHOICE.test(d.question) && pureConsequence(d.ifNoReply)) return todo('action', 'action-verb');
  if (sameAsDefault(d.recommendation, d.ifNoReply, d.question)) return todo('default', 'same-as-default');
  return { kind: 'decide', decision: d, todo: null, reason: null };
}

// 取某个二级标题下的正文（到下一个二级标题为止）。
function section(text, heading) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex(l => new RegExp(`^##\\s*${heading}\\s*(?:[（(].*)?$`).test(l.trim()));
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i += 1) out.push(lines[i]);
  return out;
}

function parsePlainBlock(text) {
  const lines = section(text, '给用户看') || section(text, '给用户看');
  if (!lines) return null;
  const block = {};
  for (const raw of lines) {
    const m = KEY_RE.exec(raw);
    if (!m) continue;
    const key = FIELDS[ALIASES[m[1]] || m[1]], value = clean(m[2].replace(/\*\*\s*$/, ''));
    // 换了说法的拍板行（「要你定的事：重启即可体验」）常常只是交代，不是提问：没有问句特征就不当拍板，免得误进「待我决策」。
    if (ALIASES[m[1]] && !/[？?]|是否|要不要|选哪|二选一|还是|推荐/.test(value) && !TODO_PREFIX.test(value)) continue;
    // 同一个键写了两次取第一次（块尾常见的是子项里的重复键）；空值不占位。
    if (!block[key]) block[key] = value;
  }
  if (!Object.keys(block).length) return null;
  const dec = classifyDecision(block.decide);
  return {
    task: orNull(block.task),
    explain: orNull(block.explain),
    status: normalizeStatus(block.status),
    line: orNull(block.line),
    progress: orNull(block.progress),
    finding: orNull(block.finding),
    decision: dec.decision,
    // 降级的「等你拍板」：不进待你定、不亮红、不推手机，当前概览里轻量一行（要你动手 / 负责人按推荐办）。
    todo: dec.todo,
  };
}

function parseGoal(text) {
  const lines = section(text, '目标与完成条件') || section(text, '目标') || [];
  const goal = lines.map(l => /^\s*[-*]\s*目标\s*[:：]\s*(.+)$/.exec(l)).find(Boolean);
  const boxes = lines.filter(l => /^\s*[-*]\s*\[[ xX]\]/.test(l));
  return {
    goal: goal ? clean(goal[1]) : null,
    checks: boxes.length ? { done: boxes.filter(l => /\[[xX]\]/.test(l)).length, total: boxes.length } : null,
  };
}

function parseProgressCard(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const title = (/^#\s+(.+)$/m.exec(s) || [])[1] || '';
  const plain = parsePlainBlock(s);
  const { goal, checks } = parseGoal(s);
  let counts = plain ? parseCounts(plain.progress) : { done: null, total: null };
  if (counts.total == null && checks) counts = checks;
  return { title: clean(title), plain, goal, done: counts.done, total: counts.total };
}

/**
 * 卡片该放进哪一栏：decide 待拍板 / risk 有风险、卡住或久未更新 / ok 顺利 / done 已完成 / unknown 没写白话块。
 * running：会话这一刻是否在跑；不在跑的卡不算久未更新（Agent 停了，自然不会再写）。
 */
function classifyCard({ plain, mtimeMs, running, now = Date.now(), staleMs = STALE_MS } = {}) {
  const stale = Boolean(running && mtimeMs && now - mtimeMs >= staleMs && !(plain && plain.status === '已完成'));
  if (plain && plain.decision) return { group: 'decide', stale };
  if (plain && plain.status === '已完成') return { group: 'done', stale: false };
  if (stale || (plain && (plain.status === '有风险' || plain.status === '卡住'))) return { group: 'risk', stale };
  if (plain && plain.status === '顺利') return { group: 'ok', stale };
  return { group: plain ? 'ok' : 'unknown', stale };
}

module.exports = { STATUSES, STALE_MS, normalizeStatus, parseCounts, splitDecision, classifyDecision, parseProgressCard, parseProgressOverview, assistantTextFromRecord, classifyCard };
