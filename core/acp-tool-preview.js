'use strict';

// Stop traversing when the preview is full. JSON.stringify(...).slice(...) still
// serializes megabytes of hidden tool output on every text update.
function preview(value, limit = 2048) {
  let text = '', truncated = false;
  function append(part) {
    const remaining = limit-text.length;
    if (part.length>remaining) truncated = true;
    text += part.slice(0, Math.max(0,remaining));
  }
  function visit(value, depth = 0) {
    if(text.length>=limit || depth>12){truncated=true;return;}
    if(typeof value==='string'){append(value);return;}
    if(value==null || typeof value!=='object'){append(String(value));return;}
    const array=Array.isArray(value);append(array?'[':'{');
    let first=true;
    for(const key of Object.keys(value)) {
      if(text.length>=limit){truncated=true;break;}
      if(!first)append(', ');first=false;
      if(!array)append(key+': ');
      visit(value[key],depth+1);
    }
    append(array?']':'}');
  }
  visit(value);
  return {text,truncated};
}
// ACP 工具内容里的 {type:'diff', path, oldText, newText}（差距清单 #10）：算成与 Claude 改文件同一形状的
// 有上限行差异（core/claude-edit-diff.js），卡片「改过的文件」标签和审批预览都用它，不再看截断的 JSON。
function acpEditDiff(content) {
  const diffs = (Array.isArray(content) ? content : []).filter(block => block && block.type === 'diff' && typeof block.path === 'string');
  if (!diffs.length) return null;
  const { hunk } = require('./claude-edit-diff');
  // 一次工具调用可能改多个文件：每个文件单独一份差异（files），顶层保留第一个文件与合计，兼容只读顶层的界面。
  const byFile = new Map();
  for (const block of diffs.slice(0, 40)) {
    const entry = byFile.get(block.path) || { file_path: block.path, added: 0, removed: 0, hunks: [], moreHunks: 0 };
    const h = hunk(block.oldText ?? '', block.newText ?? '');
    entry.added += h.added; entry.removed += h.removed;
    if (entry.hunks.length < 20) entry.hunks.push(h); else entry.moreHunks++;
    byFile.set(block.path, entry);
  }
  const files = [...byFile.values()].slice(0, 20);
  return { file_path: files[0].file_path, files,
    added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0),
    hunks: files[0].hunks, moreHunks: files[0].moreHunks };
}
// 标准 ACP 工具结果是内容块数组 [{ type:'content', content:{ type:'text', text } }]（也见裸 { type:'text', text }）。
// 直接序列化会满屏协议壳，还会挡住卡片按行首识别的测试通过数汇总（P1-6）；这里先取出纯文本。
// 只在全是文字块（可夹 diff 块，diff 另算 editDiff）时解包；带图片、终端等其他块的保持原样。
function textBlockOf(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'content' && block.content && block.content.type === 'text' && typeof block.content.text === 'string') return block.content.text;
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  return null;
}
function acpContentText(output) {
  const blocks = Array.isArray(output) ? output : output && typeof output === 'object' && output.type ? [output] : null;
  if (!blocks || !blocks.length) return null;
  const texts = [];
  for (const block of blocks) {
    const text = textBlockOf(block);
    if (text != null) texts.push(text);
    else if (!(block && block.type === 'diff')) return null;
  }
  return texts.length ? texts.join('\n') : null;
}
const cache = new WeakMap();
function toolPreview(tool, {hubSessionId,threadId,turnId}) {
  const item = tool.input;
  let compact=cache.get(item);
  if(!compact) {
    const rawOutput=item.result ?? item.content ?? item.error;
    const unwrapped=acpContentText(rawOutput);
    const output=unwrapped ?? rawOutput;
    // 截图、生图等图片结果：快照只带元数据，base64 不进文字预览（差距清单 #7）。
    const tools=require('./tool-images');
    const images=tools.collectToolImages(output);
    const result=output==null?{text:'',truncated:false}:preview(images.some(image=>image.data)?tools.withoutImageData(output):output);
    // Preserve the normal activity summary and changed-file identity, without
    // putting rawOutput / repeated content copies into renderer snapshots.
    // name：原生工具名（update_steps / invoke_subagent 等），卡片按它识别计划与子 Agent（复审 P1-3）。
    const input={id:item.id,type:item.type,title:item.title,kind:item.kind,locations:item.locations,
      ...(typeof item.name==='string' && item.name ? {name:item.name.slice(0,120)} : {})};
    const raw = (item.rawInput && typeof item.rawInput === 'object' ? item.rawInput : null)
      || (item.args && typeof item.args === 'object' ? item.args : null) || {};
    const fieldAliases = [
      ['file_path', ['file_path']],
      ['path', ['path', 'Path', 'TargetFile', 'AbsolutePath', 'SearchPath']],
      ['command', ['command', 'CommandLine', 'cmd']],
      ['pattern', ['pattern', 'Pattern']],
      ['query', ['query', 'Query']],
      ['url', ['url', 'Url']],
      ['target_path', ['target_path']],
      ['destination', ['destination']],
      ['new_path', ['new_path']],
      ['description', ['description', 'Description', 'toolSummary']],
      // Antigravity invoke_subagent 的入参：任务说明 / 子 Agent 类型 / 角色（复审 P1-3）。
      ['prompt', ['prompt', 'Prompt']],
      ['subagent_type', ['subagent_type', 'TypeName']],
      ['role', ['Role']],
    ];
    for(const [canonical, aliases] of fieldAliases) {
      let value;
      for(const alias of aliases) {
        const candidate = raw[alias] ?? item[alias];
        if(typeof candidate==='string' && candidate.trim()) { value = candidate; break; }
      }
      // 长命令不再截在 512 字（差距清单 #8 同款放宽），其余路径类字段保留原上限。
      if(typeof value==='string')input[canonical]=value.slice(0,canonical==='command'?8192:1024);
    }
    // update_steps 的步骤清单（只留标题与状态、最多 100 步），卡片底栏「计划 N/M」读它（复审 P1-3）。
    if (Array.isArray(raw.steps) && raw.steps.length) {
      input.steps = raw.steps.slice(0, 100).filter(step => step && typeof step === 'object')
        .map(step => ({ title: String(step.title ?? step.content ?? '').slice(0, 500), status: String(step.status || '') }));
    }
    if (!input.path && !input.file_path && Array.isArray(item.locations) && typeof item.locations[0]?.path === 'string') {
      input.path = item.locations[0].path.slice(0, 1024);
    }
    const diffSource = Array.isArray(item.content) && item.content.length ? item.content : item.result;
    const editDiff=acpEditDiff(diffSource);
    compact={input,output:result.text,resultTruncated:output!=null,
      resultPreviewTruncated:result.truncated,...(images.length?{images:tools.toolImageMeta(images)}:{}),
      ...(editDiff?{editDiff}:{})};
    cache.set(item,compact);
  }
  return {...tool,...compact,resultRef:{hubSessionId,threadId,turnId,itemId:item.id}};
}
module.exports = { preview, toolPreview, acpEditDiff, acpContentText };
