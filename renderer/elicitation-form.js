'use strict';
// MCP 填表（elicitation）的表单：ACP（Antigravity 等）与结构化 Claude 共用同一份。
// 按 MCP 受限字段表逐项生成输入框，提交前用 core/acp-elicitation 校验，结果交给 reply({action, content})。
// 字段顺序按 order（Claude 随请求给的 property_order）排，没给就按字段表顺序。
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
    if (spec.type === 'boolean') content[name] = !!input.checked;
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

module.exports = { buildElicitationFields, readElicitationAnswer };
