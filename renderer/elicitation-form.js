'use strict';
// MCP 填表（elicitation）的表单：ACP（Antigravity 等）与结构化 Claude 共用同一份。
// 按 MCP 受限字段表逐项生成输入框，提交前用 core/acp-elicitation 校验，结果交给 reply({action, content})。
// 字段顺序按 order（Claude 随请求给的 property_order）排，没给就按字段表顺序。
// 字段表里每一项都能画成输入框或下拉框时才用逐项表单；嵌套对象、没有选项的多选等认不了的，交给调用方退回 JSON 文本框。
const SIMPLE_TYPES = ['string', 'number', 'integer', 'boolean'];
// 选项列表非空、每项都带 const，下拉框才交得出能过校验的答案。
const constChoices = list => Array.isArray(list) && list.length > 0 && list.every(s => s && Object.hasOwn(s, 'const'));
const nonEmpty = list => Array.isArray(list) && list.length > 0;
// 只放行表单画得出、交上去校验得过的字段；其余（选项没有 const、可空数字、选项与自由文字混合、自由多值列表、嵌套对象）退回 JSON 文本框。
function fieldIsSimple(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.oneOf) return constChoices(spec.oneOf);
  if (spec.anyOf) {
    if (!Array.isArray(spec.anyOf)) return false;
    if (spec.anyOf.some(s => s && Object.hasOwn(s, 'const'))) return constChoices(spec.anyOf);
    // 可空文字（anyOf:[{type:'string'},{type:'null'}]）画成普通输入框；可空数字的输入框交上去是字符串，校验不过；
    // 分支自带候选（enum / oneOf）的画成文本框会没有候选提示，也退回 JSON。
    return spec.anyOf.some(s => s?.type === 'string')
      && spec.anyOf.every(s => s && ['string', 'null'].includes(s.type) && !s.enum && !s.oneOf);
  }
  if (spec.enum) return nonEmpty(spec.enum);
  if (SIMPLE_TYPES.includes(spec.type)) return true;
  if (spec.type !== 'array' || !spec.items) return false;
  return constChoices(spec.items.oneOf) || constChoices(spec.items.anyOf) || nonEmpty(spec.items.enum);
}
function canBuildElicitationForm(schema) {
  const props = schema && schema.type === 'object' && schema.properties;
  return !!props && typeof props === 'object' && Object.keys(props).length > 0 && Object.values(props).every(fieldIsSimple);
}

function buildElicitationFields({ form, node, schema = {}, order = null, disabled = false }) {
  const props = schema.properties || {};
  const names = Array.isArray(order) && order.length
    ? [...order.filter(name => Object.hasOwn(props, name)), ...Object.keys(props).filter(name => !order.includes(name))]
    : Object.keys(props);
  const fields = [];
  for (const name of names) {
    const spec = props[name] || {};
    const label = node('label', spec.title || name);
    if (spec.description) label.append(node('p', spec.description));
    // 顶层 anyOf 只取带 const 的项：可空联合（anyOf:[{type:'string'},{type:'null'}]）仍是普通输入框。
    const anyOfChoices = Array.isArray(spec.anyOf) && spec.anyOf.some(s => s && Object.hasOwn(s, 'const'))
      ? spec.anyOf.filter(s => s && Object.hasOwn(s, 'const')) : null;
    const choices = spec.oneOf || anyOfChoices || spec.enum?.map((v, i) => ({ const: v, title: spec.enumNames?.[i] || String(v) }))
      || spec.items?.oneOf || spec.items?.anyOf || spec.items?.enum?.map(v => ({ const: v, title: String(v) }));
    let input;
    if (choices) {
      input = node('select'); input.multiple = spec.type === 'array';
      if (!input.multiple) { const blank = node('option', '请选择'); blank.value = ''; input.append(blank); }
      for (const choice of choices) { const option = node('option', choice.title || String(choice.const)); option.value = JSON.stringify(choice.const); input.append(option); }
    } else {
      input = node(spec.type === 'string' ? 'textarea' : 'input');
      if (spec.type === 'boolean') input.type = 'checkbox';
      if (['number', 'integer'].includes(spec.type)) { input.type = 'number'; input.step = spec.type === 'integer' ? '1' : 'any'; }
      if (spec.type === 'string' && spec.default != null) input.value = String(spec.default);
    }
    input.name = name; input.setAttribute('aria-label', spec.title || name);
    input.required = (schema.required || []).includes(name) && spec.type !== 'boolean';
    input.disabled = !!disabled;
    label.append(input); form.append(label); fields.push({ name, spec, input, choices });
  }
  return fields;
}

// 读表单当前值并按字段表校验；不合格抛出带字段名的中文错误。
function readElicitationAnswer(fields, schema) {
  const content = {};
  for (const { name, spec, input, choices } of fields) {
    if (spec.type === 'boolean' && !choices) content[name] = !!input.checked;
    else if (choices && spec.type === 'array') {
      const picked = [...(input.selectedOptions || [])].map(o => JSON.parse(o.value));
      // 非必填多选一个没勾：不写字段，免得空数组撞 minItems 被拒收。
      if (picked.length || (schema.required || []).includes(name)) content[name] = picked;
    }
    else if (input.value !== '' && input.value != null) content[name] = choices ? JSON.parse(input.value)
      : ['integer', 'number'].includes(spec.type) ? Number(input.value) : input.value;
  }
  return require('../core/acp-elicitation').validateElicitation({ action: 'accept', content }, schema);
}

module.exports = { buildElicitationFields, readElicitationAnswer, canBuildElicitationForm };
