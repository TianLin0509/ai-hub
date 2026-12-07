'use strict';
// 长批次标题是「【团队消息 · N 条 · 原文已存文件】」，正文每行「- 消息编号 · 发送方 · 类型 · N 字」。
const HEADER = /^【团队消息 · \d+ 条(?: · [^】\n]*)?】\s*\n/;
const SENDER = /^- \[([^\]\n]+)\]/gm;
// 2026-11-22 起长编号换成短号：「- #12 m1 前端 · 留言 · 340 字」；旧格式「- msg-xxx · m1 前端 · …」照认。
const FILE_SENDER = /^- (?:msg-[\w-]+ · |#\d+ )([^·\n]+?) · /gm;
const SKILL_NOTE = /^组队 skill 已更新到 v[\d.]+：[^\n]*\n/;
function normalize(text) { return String(text || '').trimStart().replace(SKILL_NOTE, ''); }
const GLASSES = /(?!)/;
const SYSTEM = /^【([^】\n，]+)，不是用户原话】/;
// 摘要跳过写给模型看的固定说明句，只留事情本身。
const SYSTEM_PREAMBLE = /^(以下事项|下面的异常|下面是你负责的|你知道即可|请你|用一两句话|这条消息由本机常驻程序|（原目标会话)/;
// - 续跑提示由 main/soft-compact-controller.js、main/token-plan-fallback-controller.js 发出，整条是「（Hub 提示：…）」，
//   提交编号以 soft-compact- 开头（promptNoticeOfTurn 先按编号认，文本只作兜底，历史记录里没有编号）。
// - 斜杠命令：结构化会话里是 Hub 命令记录（source=hub-command），终端会话的原生记录里是单独一行的「/命令 参数」。
const HUB_HINT = /^（Hub 提示：([\s\S]{0,600})）\s*$/;
const SLASH = /^\/[a-z][a-z0-9:_-]{0,40}(?:[ \t][^\n]{0,300})?$/i;
const COMMAND_LABELS = { '/compact': '压缩上下文', '/clear': '清空对话', '/context': '查看上下文占用', '/status': '查看状态', '/model': '切换模型', '/effort': '切换思考档', '/usage': '查看用量', '/rewind': '回退' };
function hubHintSummary(value) {
  const m = value.match(HUB_HINT);
  if (!m) return null;
  const body = m[1];
  const what = /上下文已自动压缩/.test(body) ? '上下文已自动压缩'
    : /还没到压缩门槛/.test(body) ? '上下文未到压缩门槛，这次没压缩'
    : /额度情况已变化/.test(body) ? '额度情况变化，这次没压缩'
    : body.split(/[。\n]/)[0];
  const resume = /接着做|继续/.test(body) ? ' · Hub 让 AI 接着做' : '';
  return { kind: 'hub-hint', summary: clip('⟳ ' + what + resume) };
}
// 只看文本时收窄（审查 P2：「/etc 里的配置怎么改」是问题）：带参数的只认 Claude 内置命令；不带参数的单独一个「/词」都算。
const BUILTIN_COMMANDS = new Set(['/compact', '/clear', '/context', '/status', '/model', '/effort', '/usage', '/rewind', '/cost', '/config', '/memory',
  '/init', '/help', '/fast', '/plan', '/permissions', '/mcp', '/agents', '/hooks', '/doctor', '/theme', '/export', '/resume', '/login', '/logout']);
function commandSummary(value, { trusted = false } = {}) {
  if (!SLASH.test(value)) return null;
  const name = value.split(/\s/)[0].toLowerCase();
  if (!trusted && /\s/.test(value) && !BUILTIN_COMMANDS.has(name)) return null;
  const label = COMMAND_LABELS[name];
  return { kind: 'command', summary: clip((name === '/compact' ? '⟳ ' : '⌘ ') + (label ? `${label}（${value}）` : value)) };
}
// 按这一轮的来源标记认（优先），认不出再看文本。
function promptNoticeOfTurn(turn) {
  if (!turn || turn.role === 'assistant') return null;
  const text = normalize(turn.assistantContext?.userText ?? turn.text).trim();
  const id = String(turn.clientSubmissionId || '');
  if (/^soft-compact-/.test(id)) return hubHintSummary(text) || { kind: 'hub-hint', summary: clip('⟳ Hub 提示 · ' + text.replace(/^（Hub 提示：/, '')) };
  if (turn.source === 'hub-command') return commandSummary(text, { trusted: true }) || { kind: 'command', summary: clip('⌘ ' + text) };
  return hubHintSummary(text) || commandSummary(text);
}
function systemSummary(value) {
  const m = value.match(SYSTEM);
  if (!m) return null;
  const label = m[1].trim();
  const lines = value.split('\n');
  const head = lines[0].slice(m[0].length).trim();
  const lead = head.match(/^负责人「([^」]+)」/);
  const rest = lines.slice(1).map(l => l.replace(/^[·\-\s]+/, '').trim()).filter(l => l && !/^-{3,}$/.test(l));
  const first = (lead ? rest[0] : [head, ...rest].find(l => l && !SYSTEM_PREAMBLE.test(l))) || '';
  return { kind: 'system', label, summary: clip([label, lead ? '「' + lead[1] + '」' : '', first].filter(Boolean).join(' · ')) };
}

// - 会话互发：core/hub-cli/service.js tagMessage「【来自会话 标题（短编号）】这条消息由另一个 Hub 会话经 hub 命令发来…」
// - 回复提醒（--watch）「【Hub 回复提醒】你关注的会话「标题」（短编号）回复了：」；送达失败与编排派活「【Hub 通知】」
// - 前台派工「【任务 T-…｜来自前台】标题」「【前台相关并行派工】」（core/hub-assistant）
// - 组队里 Hub 单发的「【组队说明 · 来自 Hub】」「【负责人登记 · 来自 Hub】」「【回到队里 · 新任务】」「【赛马结果 · 计划 …】」
// 发送方标记按「紧跟完整说明句」定界：标题里自带的「（v2）」不会截断，首行末尾跨项目唤醒原因里的「（R2）】」也不会被吃进标题。
// 没有说明句的（用户自己打的「【来自会话…】」）按最短匹配兜底。
const PEER_ANCHORED = /^【来自会话 ([^\n]*?)（([0-9a-zA-Z-]{1,12})）】(?=这条消息由另一个 Hub 会话经 hub 命令发来)/;
const PEER_LAZY = /^【来自会话 ([^\n]*?)（([0-9a-zA-Z-]{1,12})）】/;
const matchPeer = value => value.match(PEER_ANCHORED) || value.match(PEER_LAZY);
const PEER_PREAMBLE = /^这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。[^\n]*/;
// 会话标题里可能自带「」（如「修复「复制」按钮」），按最后的「」（短编号）回复了」定界。
const WATCH = /^【Hub 回复提醒】你关注的会话「([^\n]*?)」（([0-9a-zA-Z-]{1,12})）回复了[：:]?/;
const HUB_NOTICE = /^【Hub 通知】/;
// 前台新建任务（core/hub-assistant/dispatch.js leadPrompt）：开头就是任务正文，末尾另起一段追加「【负责人守则】你是这件活的负责人…」。
const LEAD_RULES = /\n【负责人守则】你是这件活的负责人/;
const FRONT = /^【(?:任务 ([^】｜|\n]+)[｜|]来自前台|前台相关并行派工)】/;
const HUB_TEAM = /^【(组队说明 · 来自 Hub|负责人登记 · 来自 Hub|回到队里 · 新任务|赛马结果 · 计划 [^】\n]+)】/;
const CHANNEL = /(?!)/;
// 一句话结论：有「📌」结论行就用它；否则取第一句正文（小标题只在没有正文时兜底）。去掉 📌、加粗、标题与列表符号，跳过分隔线。
function firstLine(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(l => l && !/^[-=]{3,}$/.test(l));
  const pick = lines.find(l => l.includes('📌')) || lines.find(l => !/^#+\s/.test(l)) || lines[0] || '';
  return pick.replace(/^(?:#+\s*|[-·*]\s+|>\s*)/, '').replace(/📌\s*/g, '').replace(/\*\*/g, '').trim();
}
// 返回 { kind, summary, from }，认不出返回 null。from 是发送方短名字，卡片署名和摘要行都用它。
function relaySummary(value) {
  let m;
  if ((m = matchPeer(value))) {
    const title = m[1].trim() || '未命名会话';
    const rest = value.slice(m[0].length).replace(PEER_PREAMBLE, '');
    return { kind: 'peer', from: `「${title}」`, summary: clip(firstLine(rest) || '（空消息）') };
  }
  if ((m = value.match(WATCH))) {
    const who = m[1].trim() ? `「${m[1].trim()}」` : `会话 ${m[2]}`;
    return { kind: 'watch', from: who, summary: clip('回复提醒 · ' + (firstLine(value.slice(m[0].length)) || '有新回复')) };
  }
  if (HUB_NOTICE.test(value)) return { kind: 'hub', from: 'Hub', summary: clip('Hub 通知 · ' + (firstLine(value.replace(HUB_NOTICE, '')) || '通知')) };
  if ((m = value.match(FRONT))) {
    const rest = firstLine(value.slice(m[0].length));
    return { kind: 'front', from: '前台', summary: clip('前台派工 · ' + (m[1] ? m[1].trim() + ' · ' : '') + (rest || '新任务')) };
  }
  if ((m = value.match(LEAD_RULES))) return { kind: 'front', from: '前台', summary: clip('前台派工 · ' + (firstLine(value.slice(0, m.index)) || '新任务')) };
  if ((m = value.match(HUB_TEAM)) || (m = value.match(CHANNEL))) {
    const rest = firstLine(value.slice(m[0].length));
    return { kind: 'hub', from: 'Hub', summary: clip(m[1] + (rest ? ' · ' + rest : '')) };
  }
  return null;
}

function teamNoticeSender(text) {
  const value = normalize(text);
  if (GLASSES.test(value) || SYSTEM.test(value) || HUB_HINT.test(value.trim())) return { label: 'Hub', names: ['Hub'], onlyHub: true };
  const relay = relaySummary(value);
  if (relay) return relay.from === 'Hub' ? { label: 'Hub', names: ['Hub'], onlyHub: true } : { label: relay.from, names: [relay.from], onlyHub: false, relay: true };
  if (!HEADER.test(value)) return null;
  const names = [];
  for (const match of [...value.matchAll(SENDER), ...value.matchAll(FILE_SENDER)]) {
    const name = match[1].replace(/\s*·\s*留言$/, '').trim();
    // 2026-11-22 起同一批里成员标题只写第一次（后面只写 m2）：按编号去重，保留带标题的全名。
    const key = name.split(/\s+/)[0], at = names.findIndex(n => n.split(/\s+/)[0] === key);
    if (!name) continue;
    if (at < 0) names.push(name); else if (name.length > names[at].length) names[at] = name;
  }
  if (!names.length) return null;
  // 一批来自同一人显示全名（如「m1 burst-A-AV机理」）；多人时只列编号，避免名字过长。
  const label = names.length === 1 ? names[0] : names.map(name => name.split(/\s+/)[0]).join('、');
  const onlyHub = names.every(name => name === 'Hub');
  return { label, names, onlyHub };
}

const KICKOFF = /^【组队开工 · 来自负责人】/;
function isTeamMessage(text) {
  const value = normalize(text);
  return HEADER.test(value) || KICKOFF.test(value) || GLASSES.test(value) || SYSTEM.test(value) || !!relaySummary(value)
    || HUB_HINT.test(value.trim());
}
const STAMP = /^- \[[^\]\n]+\]/;

function teamNoticeSummary(text) {
  const value = normalize(text);
  const glasses = value.match(GLASSES);
  if (glasses) {
    const first = (value.split('\n').find(line => /^- /.test(line)) || '').replace(/^- /, '').trim();
    return { kind: 'notice', summary: clip(first || '新进展') };
  }
  const system = systemSummary(value);
  if (system) return system;
  const hint = hubHintSummary(value.trim()) || commandSummary(value.trim());
  if (hint) return hint;
  const relay = relaySummary(value);
  if (relay) return { kind: relay.kind, summary: relay.summary };
  if (KICKOFF.test(value)) return { kind: 'kickoff', summary: clip('组队开工：' + value.split('\n')[0].replace(KICKOFF, '')) };
  const head = value.match(/^【团队消息 · (\d+) 条(?: · [^】\n]*)?】/);
  if (!head) return null;
  const lines = value.split('\n').slice(1);
  const count = Number(head[1]);
  if (/原文已存文件】$/.test(head[0])) {
    const item = (lines.find(line => /^- (?:msg-|#\d|\[)/.test(line)) || '').replace(/^- (?:msg-[\w-]+ · |#\d+ )/, '').trim();
    return { kind: 'notice', summary: clip(`${count} 条 · 原文已存文件` + (item ? ' · ' + item : '')) };
  }
  const at = lines.findIndex(line => STAMP.test(line));
  const first = at < 0 ? '' : (lines.slice(at + 1).find(line => line.trim()) || '').trim();
  return { kind: 'notice', summary: clip((count > 1 ? `${count} 条 · ` : '') + (first || '团队消息')) };
}
function clip(s) { const v = s.replace(/\s+/g, ' ').trim(); return v.length > 160 ? v.slice(0, 160) + '…' : v; }

// 概要只留人话：去掉抄送前缀、原文编号这类内部标记；开头的【标题】改成「标题：正文」。
function readable(line) {
  let s = String(line || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^（抄送汇总）\S+?\s*→\s*\S+?\s+\d+\s*条，最新[：:]\s*/, '')
    .replace(/^（抄送）[^：:\n]{0,60}[：:]\s*/, '')
    .replace(/（原文 [^）]*）$/, '')
    .replace(/📌\s*/g, '').replace(/\*\*/g, '').trim();
  const m = s.match(/^【([^】]{1,40})】\s*(.*)$/);
  if (m) s = m[2] ? `${m[1].trim()}：${m[2]}` : m[1].trim();
  return clip(s);
}
// 发送方行「- [m13 R2-B Anti复审 · 留言] #190 17:17」→ { code:'m13', title:'R2-B Anti复审', name, at:'17:17' }。
function memberName(raw) {
  const name = String(raw || '').replace(/\s*·\s*留言$/, '').trim();
  const [code, ...rest] = name.split(/\s+/);
  return { name, code: /^(m\d+|负责人|Hub)$/.test(code) ? code : '', title: /^(m\d+)$/.test(code) ? rest.join(' ') : (code === '负责人' || code === 'Hub' ? '' : name) };
}
// 发送方行：方括号里至少两个字（排除正文里的「- [ ] 待办」「- [x]」）。
const ITEM_LINE = /^- \[([^\]\n]{2,80})\]\s*(.*)$/;
// 正文里也可能有「- [PR 123](url)」「- [已完成] …」这类列表行：只有发送方是成员编号 / 负责人 / Hub，或后面紧跟消息编号，才算新一条。
function isItemLine(line) {
  const m = String(line || '').match(ITEM_LINE);
  if (!m || !m[1].trim()) return null;
  return /^(?:m\d+|负责人|Hub)(?:\s|$)/.test(m[1].trim()) || /^(?:上?#\d+|msg-[\w-]+)(?:\s|$)/.test(m[2]) ? m : null; // 「上#12」：中层收到的上级队编号（2026-12-07）
}
// 批次末尾写给模型的操作说明（formatBatch / leadFooter），从最后一条正文里剥掉。
const BATCH_FOOTER = /^(?:普通告知无需回执|（规则同前)/;
// 团队消息逐条拆开：[{ from:{code,title,name}, at, summary, text }]。长批次（原文已存文件）每位发送方一条索引。
function teamBatchItems(text) {
  const value = normalize(text);
  const head = value.match(/^【团队消息 · (\d+) 条(?: · [^】\n]*)?】/);
  if (!head) return [];
  const lines = value.split('\n').slice(1);
  const items = [];
  const stored = /原文已存文件】$/.test(head[0]);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (stored && (m = line.match(/^- \[([^\]\n]+)\]\s*(\d+) 条/))) { items.push({ from: memberName(m[1]), at: '', summary: `${m[2]} 条，原文已存文件`, text: line.slice(2) }); continue; }
    if (stored && (m = line.match(/^- (?:msg-[\w-]+ · |上?#\d+ )([^·\n]+?) · /))) { items.push({ from: memberName(m[1]), at: '', summary: '原文已存文件', text: line.slice(2) }); continue; }
    if (!(m = isItemLine(line))) continue;
    const at = (m[2].match(/(?:^|\s)((?:(?!上#)[^\s#]\S*\s)?\d{1,2}:\d{2})\s*$/) || [])[1] || '';
    // 旧格式正文直接跟在发送方后面（「- [m1 甲] 读完了」）。
    const inline = /^(?:上?#\d+|msg-[\w-]+)(?:\s|$)|^\s*$/.test(m[2]) ? '' : m[2];
    // 正文到下一条发送方行或空行后的说明段为止。
    // 最后一条之后是 Hub 写给模型的操作说明（空行隔开），不算正文。
    const body = [];
    let k = i + 1;
    for (; k < lines.length && !isItemLine(lines[k]); k++) body.push(lines[k]);
    let cut = -1;
    if (k >= lines.length) for (let b = body.length - 2; b >= 0; b--) if (!body[b].trim() && BATCH_FOOTER.test(body[b + 1].trim())) { cut = b; break; }
    const own = cut >= 0 ? body.slice(0, cut) : body;
    while (own.length && !own[own.length - 1].trim()) own.pop();
    if (inline) own.unshift(inline);
    const first = own.map(l => l.trim()).find(l => l && !/^（只是最新一条的摘要/.test(l)) || '';
    items.push({ from: memberName(m[1]), at, summary: readable(first) || '（空消息）', text: own.join('\n') });
  }
  // 同一批里成员标题只写第一次：后面的补全标题。
  const titles = new Map(items.filter(x => x.from.code && x.from.title).map(x => [x.from.code, x.from.title]));
  for (const x of items) if (x.from.code && !x.from.title && titles.has(x.from.code)) { x.from.title = titles.get(x.from.code); x.from.name = `${x.from.code} ${x.from.title}`; }
  return items;
}
// 一行要显示的全部内容：{ kind, sender, senderTitle, senderCode, jump:{short?,title?}, count, senders, summary, at, items }。
// sender 是界面上的发件人（会话标题，团队成员带编号）；summary 是一句话概要，不带「N 条 · 」这类计数。认不出返回 null。
function noticeDigest(text) {
  const value = normalize(text);
  const fold = teamNoticeSummary(value);
  if (!fold) return null;
  let m;
  if ((m = matchPeer(value))) {
    const title = m[1].trim() || '未命名会话';
    const rest = value.slice(m[0].length).replace(PEER_PREAMBLE, '');
    return { kind: 'peer', sender: title, senderTitle: title, senderCode: '', jump: { short: m[2], title }, count: 1, senders: 1, summary: readable(firstLine(rest)) || '（空消息）', at: '', items: [] };
  }
  if ((m = value.match(WATCH))) {
    const title = m[1].trim() || `会话 ${m[2]}`;
    return { kind: 'watch', sender: title, senderTitle: title, senderCode: '', jump: { short: m[2], title: m[1].trim() }, count: 1, senders: 1, summary: '回复了：' + (readable(firstLine(value.slice(m[0].length))) || '有新回复'), at: '', items: [] };
  }
  const items = teamBatchItems(value);
  if (items.length) {
    const people = [];
    for (const x of items) if (!people.some(p => p.name.split(/\s+/)[0] === x.from.name.split(/\s+/)[0])) people.push(x.from);
    const first = people.find(p => p.code !== 'Hub') || people[0];
    const last = items[items.length - 1];
    const count = Number((value.match(/^【团队消息 · (\d+) 条/) || [])[1]) || items.length;
    return { kind: 'notice', sender: first.name + (people.length > 1 ? ` 等 ${people.length} 个会话` : ''), senderTitle: first.title || first.name, senderCode: first.code,
      jump: first.title ? { title: first.title } : null, count, senders: people.length, summary: last.summary, at: (items.find(x => x.from.name.split(/\s+/)[0] === first.name.split(/\s+/)[0]) || items[0]).at, items };
  }
  // Hub 通知、前台派工、程序注入等：发件人固定，概要去掉自带的「Hub 通知 · 」类前缀。
  const sender = fold.kind === 'front' ? '前台' : fold.kind === 'kickoff' ? '负责人' : fold.kind === 'command' ? '用户' : 'Hub';
  const summary = readable(fold.summary.replace(/^(?:Hub 通知|前台派工|组队开工)\s*[·：:]\s*/, ''));
  return { kind: fold.kind === 'notice' ? 'glasses' : fold.kind, sender, senderTitle: sender, senderCode: '', jump: null, count: 1, senders: 1, summary, at: '', items: [] };
}
// 发送方已在卡头那一行，正文只留事情本身。原文由卡片放进二级折叠。没有可去掉的说明时返回 null（照原文显示）。
function noticeBody(text) {
  const value = normalize(text);
  const drop = (rest) => rest.replace(/^[^\n]*\n?/, '').replace(/^\s+/, '');
  let m;
  if ((m = matchPeer(value))) {
    // 没有紧跟完整说明句的不是会话互发（可能是用户自己打的「【来自会话…】」）：照原文显示。
    const rest = value.slice(m[0].length);
    return PEER_PREAMBLE.test(rest) ? drop(rest) : null;
  }
  if ((m = value.match(SYSTEM))) {
    const rest = value.slice(m[0].length);
    const head = rest.split('\n')[0].trim();
    // 首行剩下的是写给模型的指令（或负责人交卷的「负责人「X」（会话 …）」抬头，卡头已写）：整行去掉；否则是正文，保留。
    const body = SYSTEM_PREAMBLE.test(head) || /^负责人「[^」]+」/.test(head) || !head ? drop(rest) : rest.replace(/^\s+/, '');
    // 只有一行的提示剥完就空了：保留原文那一行，不显示成「（空消息）」。
    return body || rest.replace(/^\s+/, '') || null;
  }
  return null;
}
// 一句人话描述一条程序消息（「可能没送到」卡片用）：m13（R2-B Anti复审）17:17 发来的 4 条团队消息。
function noticeSentence(text) {
  const d = noticeDigest(text);
  if (!d) return null;
  const who = d.kind === 'notice'
    ? (d.senderCode && d.senderCode !== 'Hub' && d.senderTitle && d.senderTitle !== d.senderCode ? `${d.senderCode}（${d.senderTitle}）` : d.senderCode || d.senderTitle) + (d.senders > 1 ? `等 ${d.senders} 个会话` : '')
    : d.kind === 'peer' || d.kind === 'watch' ? `「${d.senderTitle}」` : d.sender;
  const what = d.kind === 'notice' ? ` ${d.count} 条团队消息` : d.kind === 'watch' ? '回复提醒' : d.kind === 'peer' ? '消息' : '通知';
  const labels = { front: '前台派来的任务', kickoff: '负责人的组队开工消息', 'hub-hint': 'Hub 续跑提示', command: '斜杠命令' };
  const fixed = labels[d.kind];
  const line = ['notice', 'peer', 'watch'].includes(d.kind) ? `${who}${/[）」]$/.test(who) ? '' : ' '}${d.at ? d.at + ' ' : ''}发来的${what}` : fixed || 'Hub 通知';
  return { ...d, who, what, line };
}

module.exports = { noticeBody, promptNoticeOfTurn, teamNoticeSender, isTeamMessage, teamNoticeSummary, noticeDigest, noticeSentence, teamBatchItems, readableSummary: readable };
