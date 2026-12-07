'use strict';

// 会话就被永久叫成「提高最大努力等级设置」，和真正要做的事无关）。
// 控制类 = 斜杠命令、只调设置或打招呼的短句、Hub 注入的系统和组队消息。纯规则，不调模型。

const { isSyntheticUserText } = require('./synthetic-user-filter');

// Hub 自己注入给会话的消息开头（组队、跨会话、续跑、提醒等）。
const HUB_INJECTED_HEADS = ['团队消息', '组队', '来自会话', 'Hub', '跨项目', '资源提醒', '公司回执', '外部常驻', '回到队里', '赛马', '文件交付', '本轮回答', '按顺序', '手机', '账号', '学习卡'];
const HUB_INJECTED_RE = new RegExp('^(?:【(?:' + HUB_INJECTED_HEADS.join('|') + ')|\\[SYSTEM NOTIFICATION|<system-reminder>|<task-notification>)', 'i');

// 只调设置 / 寒暄 / 推进用的核心词（至少出现一个才可能是控制类）。单字动词（调、改、换、切、设、开、关、用）不收：
// 「调试」「设计」「开会」这类真任务会被误删成一个字（审查 12-03）。
const CORE_WORDS = [
  '思考', '推理', '深度思考', '努力程度', '努力等级', '努力', 'effort', '模型', 'model', '快速模式', 'fast',
  'opus', 'sonnet', 'haiku', 'fable', 'thinking', 'reasoning', 'ultrathink', '计划模式', '自动批准',
  '调到', '调成', '调高', '调低', '改成', '改为', '换成', '换到', '切换', '切到', '切成', '设成', '设为', '开启', '打开', '关闭', '关掉',
  '提高', '提升', '降低', '最高', '最大', '最低', '最小', '最强', 'max', 'xhigh',
  '继续', '接着', '接着做', '接着干', '继续做', '继续干', '开始吧', 'go on', 'continue', '下一步',
  '重试', '再试', '再来', 'retry', '好的', 'ok', 'okay', '收到', '嗯', '谢谢', 'thanks',
  '你好', '您好', 'hi', 'hello', 'hey', '在吗', '在不在', '在么', '早上好', '晚上好', 'ping',
];
// 只在核心词旁边出现的修饰与虚词。
const FILLER_WORDS = [
  '等级', '级别', '档位', '档', '模式', '设置', 'high', 'medium', 'low', 'on', 'off', '高', '中', '低',
  '把', '给', '请', '帮我', '麻烦', '一下', '吧', '啊', '呀', '呢', '了', '的', '到', '成', '为', '一点', '再', '都', '就', '先', '我', '好', '可以', '行',
];
const CONTROL_WORDS = [...CORE_WORDS, ...FILLER_WORDS].sort((a, b) => b.length - a.length);

const MAX_CONTROL_CHARS = 24;

function normalize(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// 删掉控制词和标点后，还剩几个「实义」字符。
function residue(text) {
  let s = normalize(text).toLowerCase();
  for (const w of CONTROL_WORDS) s = s.split(w).join(' ');
  return s.replace(/[\s\p{P}\p{S}\d]+/gu, '');
}

function isShortControl(t) {
  const low = t.toLowerCase();
  return [...t].length <= MAX_CONTROL_CHARS && CORE_WORDS.some(w => low.includes(w)) && [...residue(t)].length <= 1;
}

// 返回跳过原因（slash / hub / control），实质内容返回 ''。
function controlPromptReason(text) {
  const t = normalize(text);
  if (!t) return 'empty';
  if (isSyntheticUserText(t) || HUB_INJECTED_RE.test(t)) return 'hub';
  // 斜杠命令：/effort max、/model opus、/compact、/clear……命令本身不是任务。
  // 斜杠命令：只有命令本身或参数也是设置（/effort max、/model opus、/compact）才算控制；
  // 「/review 把登录模块重构成 hooks」这类带任务的照常起名（审查 12-03）。
  const slash = t.match(/^\/[A-Za-z][\w:-]*(?:\s+([\s\S]*))?$/);
  if (slash) {
    const rest = (slash[1] || '').trim();
    if (!rest || /^[\w.:=-]{1,20}$/.test(rest) || isShortControl(rest)) return 'slash';
    return '';
  }
  if (isShortControl(t)) return 'control';
  return '';
}

function isControlPrompt(text) {
  return controlPromptReason(text) !== '';
}

// 已有标题是不是按控制类消息起出来的（如「提高最大努力等级设置」「继续对话」「用户问候打招呼」），用于一次性兜底重起名。
// 必须含强控制标记，避免把「模型配置检查」「上下文压缩」这类真标题当成起歪的（审查 12-03）。
const CONTROL_TITLE_MARK = /问候|打招呼|寒暄|你好|您好|在吗|继续对话|会话继续|努力|思考|effort|快速模式|最高|最大|确认指令|^r$|^\//i;
const CONTROL_TITLE_EXTRA = ['对话', '会话', '问候', '打招呼', '招呼', '寒暄', '请求', '指令', '命令', '操作', '配置', '参数',
  '确认', '询问', '在线', '是否', '提升至', '调至', '至', '用户', '与', '和', '及', '初次', '见面', '回应', '简短', '开场',
  '调整', '切换', '设置', '模型', 'codex', 'claude', 'opus', 'sonnet', 'haiku', 'r'];

function looksLikeControlTitle(title) {
  let s = normalize(title).toLowerCase();
  if (!s || !CONTROL_TITLE_MARK.test(s)) return false;
  for (const w of [...CONTROL_TITLE_EXTRA].sort((a, b) => b.length - a.length)) s = s.split(w).join(' ');
  return [...residue(s)].length <= 1;
}

module.exports = { controlPromptReason, isControlPrompt, looksLikeControlTitle, residue };
