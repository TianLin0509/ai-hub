'use strict';
// ACP form elicitation uses the restricted MCP primitive schema. Reject
// unsupported forms rather than silently dropping a requested field.
function validateValue(value, schema, name) {
  if (!schema || typeof schema !== 'object') throw new Error('无效的提问字段：' + name);
  if (schema.oneOf) {
    if (!schema.oneOf.some(s => Object.hasOwn(s, 'const') && s.const === value)) throw new Error('请选择有效答案：' + name);
    return;
  }
  if (schema.anyOf) {
    if (schema.anyOf.every(s => s && Object.hasOwn(s, 'const'))) {
      if (!schema.anyOf.some(s => s.const === value)) throw new Error('请选择有效答案：' + name);
      return;
    }
    for (const branch of schema.anyOf) {
      if (branch?.type === 'null') { if (value === null) return; continue; }
      try { validateValue(value, branch, name); return; } catch {}
    }
    throw new Error('请选择有效答案：' + name);
  }
  if (schema.enum) {
    if (!schema.enum.includes(value)) throw new Error('请选择有效答案：' + name);
    return;
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') throw new Error('请填写文字：' + name);
      if (schema.minLength != null && value.length < schema.minLength) throw new Error('答案过短：' + name);
      if (schema.maxLength != null && value.length > schema.maxLength) throw new Error('答案过长：' + name);
      break;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) throw new Error('请填写有效数字：' + name);
      if (schema.minimum != null && value < schema.minimum || schema.maximum != null && value > schema.maximum) throw new Error('数字超出范围：' + name);
      break;
    case 'boolean': if (typeof value !== 'boolean') throw new Error('请填写是或否：' + name); break;
    case 'array':
      if (!Array.isArray(value)) throw new Error('请填写多选答案：' + name);
      if (schema.minItems != null && value.length < schema.minItems || schema.maxItems != null && value.length > schema.maxItems) throw new Error('选项数量不符：' + name);
      if (schema.uniqueItems && new Set(value).size !== value.length) throw new Error('答案不能重复：' + name);
      value.forEach(v => validateValue(v, schema.items, name)); break;
    default: throw new Error('未支持的提问类型：' + schema.type);
  }
}
function validateElicitation(result, schema) {
  if (!['accept','decline','cancel'].includes(result?.action)) throw new Error('提问响应无效');
  if (result.action !== 'accept') return { action: result.action };
  if (schema?.type !== 'object') throw new Error('未支持的提问表单');
  const content = result.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('提问回答无效');
  for (const name of schema.required || []) if (!Object.hasOwn(content,name)) throw new Error('请回答：' + name);
  for (const [name,value] of Object.entries(content)) {
    if (!Object.hasOwn(schema.properties || {},name)) throw new Error('未知提问字段：' + name);
    validateValue(value,schema.properties[name],name);
  }
  return { action:'accept', content };
}
// 模型向用户提问（千问 _meta.qwenQuestions、ask_question 工具、kind=ask、带 questions 负载）：
// 全自动档也必须交给用户回答，不能按「允许」静默放行（P0-7）。
function isQuestionRequest(params) {
  const tool = params?.toolCall || {};
  const meta = tool._meta || {};
  // 只认工具名 / 元数据 / kind / questions 负载；标题是给人看的描述（命令、文件名里可能恰好带 ask_question），不参与判断。
  const name = String(tool.name || tool.toolName || meta.toolName || '').toLowerCase();
  return !!(meta.qwenQuestions || meta.questions || tool.kind === 'ask' || /(^|[^a-z])ask[ _]?(user[ _]?)?question/.test(name)
    || Array.isArray(tool.rawInput?.questions) || Array.isArray(params?.questions));
}
module.exports = { validateElicitation, isQuestionRequest };
