'use strict';

const { BACKEND } = require('../core/codex-native-runtime.js');
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');
const { queuedPromptSummary, splitPeerMessage } = require('./queued-prompt-summary');
const { createNativeStrip, toggleClass, bindEscapeClose, createFoldButton, createFoldedStrip } = require('./native-strip');

// Each form is bound to one server request and transport epoch. A state repaint
// never replaces typed answers, and a second click cannot reply twice.

// restoreDraft（可选）：把撤回的待发送消息放回输入框（renderer.js mountFloatingInput 传入）；不传时 × 只移除。
function createCodexNativeControls({ sessionId, invoke, document: doc = document, openExternal, takeover = null, restoreDraft = null }) {
  const element = doc.createElement('section');
  element.className = 'codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '原生会话操作');
  bindEscapeClose(element);
  let signature = '';
  const forms = new Map();
  const queueForms = new Map();
  // 用户收起的决策卡（ESC 或「收起」）：按请求记，卡片节点仍留在 forms 里，展开后原样回来。
  const folded = new Set();
  const foldedStrips = new Map();
  const node = (tag, text, className) => {
    const el = doc.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  // × 只在本窗口内隐藏这一次（key 含 epoch 等，状态一变会重新出现）；「不再提示」写 localStorage，按 key 永久记住。
  // 只隐藏提示，不改运行状态、不重发、不替用户作答。
  const NEVER_KEY = 'hub-native-notice-never';
  const closedKeys = new Set();
  const readNever = () => { try { return new Set(JSON.parse(globalThis.localStorage?.getItem(NEVER_KEY) || '[]')); } catch { return new Set(); } };
  const isClosed = key => closedKeys.has(key) || readNever().has(key);
  let lastSession = null, lastMcpNames = '[]';
  const repaint = () => { signature = ''; if (lastSession) update(lastSession); };
  // 决策卡右上角的 ×（一行细条自带 ×，见 native-strip.js）。
  const closeControls = key => {
    const row = node('span', null, 'native-notice-close');
    const x = node('button', '×', 'native-notice-x'); x.type = 'button'; x.title = '关闭'; x.setAttribute('aria-label', '关闭');
    x.addEventListener('click', () => { closedKeys.add(key); repaint(); });
    row.append(x);
    return row;
  };
  // 2026-11-20：授权请求先说人话（命令、文件、权限），原始数据折叠备查。
  const humanRows = (value, skip = []) => require('../core/human-readable').humanFields(value, { max: 6 }).filter(([label]) => !skip.includes(label)).map(([label, text]) => {
    const line = node('p'); line.append(node('span', label + '：', 'codex-native-field'), node('b', text)); return line;
  });
  const rawFold = (title, value) => { const fold = node('details', null, 'native-raw'); fold.append(node('summary', title), node('pre', JSON.stringify(value, null, 2))); return fold; };
  const action = async (payload, form, error) => {
    // 「收起」只是看的动作：提交中、等确认时也能收起。
    const buttons = [...form.querySelectorAll('button,select')].filter(b => !/\bnative-card-fold\b/.test(String(b.className || '')));
    buttons.forEach(b => { b.disabled = true; });
    error.textContent = '';
    try {
      const result = await invoke('codex:native-action', { sessionId, ...payload });
      if (!result || !result.ok || result.result?.ok === false) throw new Error(result?.result?.message || result?.message || '原生会话未确认操作');
      if (payload.action === 'reply') error.textContent = '回答已送达，等待原生会话确认';
      else buttons.forEach(b => { b.disabled = false; });
    } catch (err) {
      error.textContent = err.message;
      buttons.forEach(b => { b.disabled = false; });
    }
  };
  function renderRequest(request, epoch, session) {
    const form = node('form', null, 'codex-native-request');
    form.dataset.requestId = String(request.id);
    form.dataset.epoch = String(epoch);
    const p = request.params || {};
    const error = node('div', '', 'codex-native-error');
    error.setAttribute('role', 'status');
    const controls = node('div', null, 'codex-native-actions');
    const reply = result => action({ action:'reply', requestId:request.id, epoch, result }, form, error);
    // 决策卡按钮分三档：主按钮（允许、提交）醒目，其余普通，取消 / 跳过只是一行字。
    const button = (label, run, tone = '') => {
      const b = node('button', label, tone ? 'is-' + tone : null);
      b.type = 'button';
      b.addEventListener('click', run);
      controls.append(b);
    };
    if (request.method === 'session/request_permission' && p.toolCall?._meta?.qwenInteractionKind==='user_question') {
      form.append(node('strong','千问需要你的回答'));
      const fields=[];
      for(const [index,q] of (p.toolCall._meta.qwenQuestions || []).entries()) {
        const label=node('label',q.question || q.header);const input=node('textarea');
        input.required=true;input.setAttribute('aria-label',q.question || q.header);label.append(input);form.append(label);
        for(const option of q.options || []) {const choose=node('button',option.label,'native-choice');choose.type='button';choose.title=option.description || '';
          choose.addEventListener('click',()=>{input.value=q.multiSelect && input.value ? input.value+', '+option.label:option.label;input.focus();});form.append(choose);}
        fields.push([String(index),input]);
      }
      form.addEventListener('submit',event=>{event.preventDefault();if(!form.reportValidity())return;
        const option=p.options.find(o=>o.kind==='allow_once');if(!option){error.textContent='原生提问缺少提交选项';return;}
        reply({outcome:{outcome:'selected',optionId:option.optionId},answers:Object.fromEntries(fields.map(([key,input])=>[key,input.value]))});
      });
      const submit=node('button','提交回答','is-primary');submit.type='submit';controls.append(submit);button('取消',()=>reply({outcome:{outcome:'cancelled'}}),'quiet');
    } else if (request.method === 'session/request_permission') {
      const isAgy = session?.runtimeBackend === 'agy-acp';
      const who = isAgy ? 'Antigravity' : require('../core/ai-kinds').KIND_LABELS?.[String(session?.kind || '').replace(/-resume$/, '')] || 'AI';
      form.append(node('strong', who + ' 请求授权'), node('p', p.toolCall?.title || p.reason || ''));
      const rawInput = (p.toolCall?.rawInput && typeof p.toolCall.rawInput === 'object' ? p.toolCall.rawInput : null)
        || (p.toolCall?.args && typeof p.toolCall.args === 'object' ? p.toolCall.args : null);
      const cmd = rawInput && (rawInput.command || rawInput.CommandLine || rawInput.cmd);
      if (typeof cmd === 'string' && cmd.trim()) {
        const lines = cmd.split('\n').length;
        if (lines > 1 || cmd.length > 120) {
          const fold = node('details', null, 'turn-perm-full');
          if (lines <= 12) fold.open = true;
          fold.append(node('summary', `完整命令${lines > 1 ? `（${lines} 行）` : ''}`), node('pre', cmd, 'turn-perm-pre'));
          form.append(fold);
        } else {
          form.append(node('pre', cmd, 'turn-perm-pre'));
        }
      }
      const diff = require('../core/acp-tool-preview').acpEditDiff(p.toolCall?.content);
      if (diff && Array.isArray(diff.files) && diff.files.length) {
        for (const file of diff.files) {
          const shown = (file.hunks || []).reduce((n, h) => n + (h.lines?.length || 0), 0);
          const fold = node('details', null, 'turn-perm-full turn-perm-diff');
          if (shown <= 40) fold.open = true;
          const summary = node('summary');
          summary.append(node('span', '改动预览 '), node('i', '+' + file.added), node('span', ' '), node('u', '−' + file.removed), node('span', ' · ' + file.file_path));
          fold.append(summary);
          for (const h of file.hunks || []) {
            const pre = node('pre', null, 'turn-diff');
            for (const [idx, [sign, text]] of (h.lines || []).entries()) {
              if (idx > 0) pre.append(doc.createTextNode('\n'));
              pre.append(node('span', sign + ' ' + text, 'd' + (sign === '+' ? 'a' : sign === '-' ? 'r' : 'c')));
            }
            if (h.clipped) { pre.append(doc.createTextNode('\n')); pre.append(node('span', '… 只显示前 200 行', 'dc')); }
            fold.append(pre);
          }
          form.append(fold);
        }
      }
      // 命令已经在上面的代码框里，人话字段不再重复一遍。
      if (rawInput) form.append(...humanRows(rawInput, typeof cmd === 'string' && cmd.trim() ? ['命令'] : []), rawFold('查看原始请求', rawInput));
      const primaryId = ((p.options || []).find(o => /^allow/.test(String(o.kind || ''))) || (p.options || [])[0])?.optionId;
      for (const option of p.options || []) button(option.name || option.optionId,
        () => reply({outcome:{outcome:'selected',optionId:option.optionId}}), option.optionId === primaryId ? 'primary' : '');
      button('取消', () => reply({outcome:{outcome:'cancelled'}}), 'quiet');
    } else if (request.method === 'elicitation/create') {
      form.append(node('strong','需要你的回答'),node('p',p.message || ''));
      const schema = p.requestedSchema || {};
      const shared = require('./elicitation-form');
      const fields = shared.buildElicitationFields({ form, node, schema });
      form.addEventListener('submit',event=>{
        event.preventDefault(); if(!form.reportValidity())return;
        try { reply(shared.readElicitationAnswer(fields, schema)); }
        catch(err){error.textContent=err.message;}
      });
      const submit=node('button','提交回答','is-primary'); submit.type='submit';controls.append(submit);
      button('跳过',()=>reply({action:'decline'}),'quiet');button('取消',()=>reply({action:'cancel'}),'quiet');
    } else if (request.method === 'item/tool/requestUserInput') {
      form.append(node('strong', p.isBlocking === false ? 'Codex 有一个问题，可在执行期间回答' : 'Codex 需要你的回答'));
      const fields = [];
      for (const q of p.questions || []) {
        const label = node('label', q.question || q.header || q.id);
        const input = node(q.isSecret ? 'input' : 'textarea');
        if (q.isSecret) input.type = 'password';
        input.name = q.id;
        input.setAttribute('aria-label', q.question || q.id);
        input.required = true;
        input.rows = 2;
        label.append(input);
        form.append(label);
        for (const option of q.options || []) {
          const choose = node('button', option.label, 'native-choice');
          choose.type = 'button';
          choose.title = option.description || '';
          choose.addEventListener('click', () => { input.value = option.label; input.focus(); });
          form.append(choose);
        }
        fields.push([q.id,input]);
      }
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (!form.reportValidity()) return;
        reply({ answers:Object.fromEntries(fields.map(([id,input])=>[id,{answers:[input.value]}])) });
      });
      const send = node('button','提交回答','is-primary');
      send.type = 'submit';
      controls.append(send);
    } else if (request.method === 'mcpServer/elicitation/request') {
      form.append(node('strong', (p.serverName ? '「' + p.serverName + '」' : 'MCP 服务') + '需要你确认'), node('p', p.message || ''));
      if (p.url && /^https?:\/\//i.test(p.url)) {
        button('打开验证页面', () => openExternal && openExternal(p.url));
      }
      const schema = p.requestedSchema;
      let read = () => null;
      const shared = require('./elicitation-form');
      if (shared.canBuildElicitationForm(schema)) {
        // 2026-12-07：和其他提问同一套表单（renderer/elicitation-form.js），逐项填写，不再要人手写 JSON；
        // 有表单认不了的字段（嵌套对象、没有选项的多选）才退回下面的 JSON 文本框。
        const fields = shared.buildElicitationFields({ form, node, schema });
        read = () => shared.readElicitationAnswer(fields, schema).content;
      } else if (schema) {
        const details = node('details', null, 'native-raw');
        details.append(node('summary','查看所需字段'),node('pre',JSON.stringify(schema,null,2)));
        const input = node('textarea');
        input.setAttribute('aria-label','MCP 回答 JSON');
        input.placeholder = '按所需字段填写 JSON 对象';
        input.rows = 4;
        form.append(details,input);
        read = () => {
          const content = JSON.parse(input.value);
          if (!content || Array.isArray(content) || typeof content !== 'object') throw new Error('请填写 JSON 对象');
          return content;
        };
      }
      // 「确认」是提交按钮：先查必填项；回车提交也走这里，绝不让浏览器默认提交把整页刷掉。
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;
        try { reply({action:'accept',content:read()}); }
        catch(err) { error.textContent = err.message; }
      });
      const confirm = node('button','确认','is-primary'); confirm.type = 'submit'; controls.append(confirm);
      button('拒绝', () => reply({action:'decline',content:null}));
      button('取消', () => reply({action:'cancel',content:null}), 'quiet');
    } else {
      form.append(node('strong', 'Codex 请求授权'));
      form.append(node('p', p.reason || '请查看具体操作后决定'));
      const operation = p.operation || {};
      const command = p.command || operation.command;
      if (command) form.append(node('pre', Array.isArray(command) ? command.join(' ') : command));
      if (p.cwd || operation.cwd) form.append(node('p', '工作目录：' + (p.cwd || operation.cwd)));
      for (const change of operation.changes || []) {
        form.append(node('strong', change.path), node('pre', change.diff || '文件内容未随请求提供'));
      }
      if (request.method === 'item/permissions/requestApproval') {
        form.append(...humanRows(p.permissions || {}));
        form.append(node('p', '授权仅用于当前轮次。'));
      }
      const details = node('details', null, 'native-raw');
      details.append(node('summary','查看完整请求'),node('pre',JSON.stringify(p,null,2)));
      form.append(details);
      button('允许本次', () => reply({decision:'accept'}), 'primary');
      button('拒绝', () => reply({decision:'decline'}));
    }
    form.append(controls,error);
    const formKey = JSON.stringify([epoch,request.id]);
    form.append(createFoldButton(doc, () => { folded.add(formKey); repaint(); }));
    return form;
  }
  // 每条一行贴在输入框上沿：状态 + 谁发的 + 第一句话；点这一行看全文；× 撤回（自己打的话回到输入框）或移除；
  // 只有「已暂停」（重启恢复、上一条出错）才出现「确认发送」。写给 AI 的会话互发说明不显示。
  function renderQueued(entry, runtime) {
    const held=entry.status==='held';
    const info=queuedPromptSummary(entry.preview || '');
    const withdraw=info.kind==='own' && typeof restoreDraft==='function';
    const row=node('div',null,'acp-queued-prompt'+(held?' is-held':''));
    row.dataset.submissionId=entry.id;row.dataset.kind=info.kind;
    const stateText=held?'已暂停':'待发送';
    const tag=node('span',null,'acp-queued-tag'),tagText=node('span',stateText);tag.append(tagText);
    tag.title=held?'已暂停：'+(entry.reason || '等你确认后发送'):'AI 正在回答上一条，这一轮结束后自动发出';
    const main=node('button',null,'acp-queued-main');main.type='button';main.title='点开看全文';main.setAttribute('aria-expanded','false');
    const from=info.from || (info.kind==='peer' ? '未命名会话' : '');
    if(from)main.append(node('span',from,'acp-queued-from'));
    main.append(node('span',info.summary || '（空消息）','acp-queued-preview'),node('span',null,'acp-queued-chevron'));
    const actions=node('span',null,'acp-queued-actions');
    // P2-2：挂起原因单独一段，不盖住用户原话。
    if(held && entry.reason && entry.reason!==entry.preview)actions.append(node('span','原因：'+entry.reason,'acp-queued-reason'));
    const full=node('div',null,'acp-queued-full');full.hidden=true;
    const error=node('div','','codex-native-error acp-queued-error');
    let loaded=false;
    main.addEventListener('click',async()=>{
      const open=full.hidden;
      full.hidden=!open;toggleClass(row,'is-open',open);main.setAttribute('aria-expanded',String(open));
      error.textContent='';
      if(!open || loaded)return;
      loaded=true;full.textContent='正在读取全文…';
      try{
        const text=String((await invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action:'read'}))?.text ?? '');
        const peer=splitPeerMessage(text);
        full.textContent='';
        if(peer)full.append(node('p','已省略开头写给 AI 的回复说明','acp-queued-note'));
        full.append(node('pre',peer?peer.body:text));
      }catch(err){loaded=false;full.textContent='';full.hidden=true;toggleClass(row,'is-open',false);main.setAttribute('aria-expanded','false');error.textContent='读取全文失败：'+err.message;}
    });
    // 绝不「没有响应」：点下去这一行立刻写明在做什么，失败恢复原样并给出原因。
    // 记住每个按钮原来的可用状态：失败时原样还原，断线期间本来禁用的「确认发送」不被误点亮（复审 P2-2）。
    const run=async (busyText,work,button)=>{
      const buttons=[...row.querySelectorAll('button')].filter(b=>b!==main),wasDisabled=buttons.map(b=>b.disabled),label=button?.textContent;
      buttons.forEach(b=>{b.disabled=true;});error.textContent='';toggleClass(row,'is-busy',true);tagText.textContent=busyText;
      if(button)button.textContent=busyText;
      try{await work();}
      catch(err){error.textContent=err.message;toggleClass(row,'is-busy',false);tagText.textContent=stateText;if(button)button.textContent=label;buttons.forEach((b,i)=>{b.disabled=wasDisabled[i];});}
    };
    const queueAction=action=>invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action});
    if(held) {
      const resume=node('button','确认发送','acp-queued-resume');resume.type='button';resume.dataset.queueAction='resume';
      // 2026-12-05：上一条结果不明时由 ACP 会话在发送时自动记为已核对（不重发旧消息），这里只看连接。
      resume.disabled=runtime.connection!=='connected';
      resume.addEventListener('click',()=>run('发送中…',()=>queueAction('resume'),resume));
      actions.append(resume);
    }
    const remove=node('button','×','acp-queued-x');remove.type='button';remove.dataset.queueAction='remove';
    remove.title=withdraw?'撤回到输入框（不发送）':'移除，这条不再发送';remove.setAttribute('aria-label',remove.title);
    remove.addEventListener('click',()=>run(withdraw?'撤回中…':'移除中…',async()=>{
      if(!withdraw)return queueAction('remove');
      // 先取全文再移出队列，成功后放回输入框；任何一步失败都不丢原文。
      const result=await invoke('acp:queue',{sessionId,id:entry.id,epoch:runtime.epoch,action:'read',withAttachments:true});
      await queueAction('remove');
      const body=String(result?.text || entry.preview || '');
      const extra=(result?.attachmentPaths || []).filter(file=>!body.includes(file)).map(file=>`"${file}"`);
      restoreDraft([body,...extra].filter(Boolean).join('\n'));
    }));
    actions.append(remove);
    row.append(tag,main,actions,full,error);
    return row;
  }
  function update(session) {
    lastSession = session;
    // W-B（agy 第 15 轮 P1-1）：Codex 热附着时会话对外按终端会话呈现，卡片发起的回合的审批由主进程放在 attachedApprovals，只显示这部分。
    const attachedApprovals = session && session.runtimeBackend !== BACKEND && session.attachedApprovals
      && Array.isArray(session.attachedApprovals.requests) && session.attachedApprovals.requests.length ? session.attachedApprovals : null;
    if (!session || !(session.runtimeBackend === BACKEND || require('./runtime-backend').isAcpFamily(session) || attachedApprovals)) {
      element.hidden = true;
      return;
    }
    const runtime = attachedApprovals ? { epoch: attachedApprovals.epoch, connection: 'connected', requests: attachedApprovals.requests } : session.nativeRuntime;
    const cancelling = runtime?.cancellation?.status === 'pending';
    const requests = runtime && runtime.connection === 'connected' && !cancelling ? runtime.requests || [] : [];
    const choices = session.nativeThreadChoices || [];
    // 退出计划模式就清掉它的 × 记录：同一会话下次再进计划模式，细条和「切回默认模式」照常出现。
    if (!attachedApprovals && runtime?.connection === 'connected' && runtime.collaborationMode !== 'plan' && runtime.permissionChoice !== 'plan') closedKeys.delete('plan-mode:' + sessionId);
    const next = JSON.stringify([
      runtime && runtime.epoch,
      runtime?.turnId,
      requests,
      choices,
      session.acpConfigOptions,
      session.nativeActionError,
      isNativeNoticeDismissed(session, session.nativeActionError),
      runtime?.configurationError,
      runtime?.submission?.status,
      runtime?.state,
      runtime?.connection,
      runtime?.collaborationMode,
      runtime?.cancellation,
      runtime?.emptyRecovery,
      runtime?.queued,
      runtime?.mcpAuth,
      runtime?.permissionChoice,
      runtime?.authRequired,
      session.runtimeBackend,
      require('../core/session-observer-policy').isSessionViewer(session),
      [...closedKeys], [...readNever()],
    ]);
    if (signature === next) return;
    signature = next;
    // Reuse the actual form nodes. Resolving another request must preserve
    // focus, secret answers, draft text and a reply already in flight.
    const keep = new Set(requests.map(r => JSON.stringify([runtime.epoch,r.id])));
    for (const key of forms.keys()) if (!keep.has(key)) { forms.delete(key); folded.delete(key); foldedStrips.delete(key); }
    const children = [];
    const queued=runtime?.queued || [];
    const queueKeys=new Set();
    for(const entry of queued) {
      const key=JSON.stringify([runtime.epoch,entry.id,entry.status,entry.reason,runtime.connection,runtime.submission?.status]);
      queueKeys.add(key);
      if(!queueForms.has(key))queueForms.set(key,renderQueued(entry,runtime));
      children.push(queueForms.get(key));
    }
    for(const key of queueForms.keys())if(!queueKeys.has(key))queueForms.delete(key);
    // 「正在停止」「尚未开始」、配置报错不需要用户决定，改放输入框状态行①（renderer/channel-status.js nativeStatusNotice）。
    // 和待发送细条同一套外观；只有授权、提问、选线程这类要你拍板的才是紧凑决策卡。
    const strip = options => createNativeStrip({ document: doc, ...options });
    if (runtime?.collaborationMode === 'plan' && !isClosed('plan-mode:' + sessionId) && !isClosed('plan-mode')) {
      const bar = strip({ kind: 'plan-mode', legacy: 'codex-native-mode', tone: 'info', tag: '计划模式',
        text: '只讨论和只读调查，后续消息都沿用这个模式',
        actions: [{ label: '切回默认模式',
          disabled: runtime.connection !== 'connected' || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state),
          onClick: () => action({action:'collaboration-mode',mode:'default',epoch:runtime.epoch}, bar.element, bar.error) }],
        onClose: () => { closedKeys.add('plan-mode:' + sessionId); repaint(); } });
      children.push(bar.element);
    }
    // Antigravity 权限档常规切换已移至输入框底栏 chip（renderer/composer-agy-permission.js）；
    // 仅在计划模式下浮层才显示醒目提示与一键「切回全自动」，与 Claude / Codex 计划模式横幅一致，避免常态常驻空白浮卡。
    const viewer = require('../core/session-observer-policy').isSessionViewer(session);
    if (session.runtimeBackend === 'agy-acp' && runtime?.authRequired && !isClosed('agy-auth:' + sessionId + ':' + runtime.epoch)) {
      // 主进程的 authRequired 是布尔，原因在 runtime.reason；兼容旧的 { message } 对象形态（P1-2）。
      const authMessage = (typeof runtime.authRequired === 'object' && runtime.authRequired.message)
        || (typeof runtime.reason === 'string' && runtime.reason.trim()) || '';
      const closeKey = 'agy-auth:' + sessionId + ':' + runtime.epoch;
      const authText = !authMessage ? 'Antigravity 需要重新登录，到终端登录后再回到卡片'
        : /antigravity/i.test(authMessage) ? authMessage : 'Antigravity 需要重新登录：' + authMessage;
      const bar = strip({ kind: 'agy-auth', legacy: 'agy-auth-required', tone: 'warn', tag: '登录失效', text: authText,
        actions: [{ label: '去终端登录', primary: true, disabled: viewer, onClick: async (event, openTerm) => {
          openTerm.disabled = true; openTerm.textContent = '正在切到终端…'; bar.error.textContent = '';
          try {
            // 走统一入口：切到终端后前台跟着翻页，终端按窗口真实宽高启动，不缩成 120×30。
            const result = typeof takeover === 'function' ? await takeover('pty-now')
              : await invoke('channel:takeover', { sessionId, to: 'pty', immediate: true, reason: 'auth-required' });
            if (result && result.ok === false) throw new Error(result.message || '切到终端失败');
          } catch (err) { bar.error.textContent = err.message; openTerm.disabled = false; openTerm.textContent = '去终端登录'; }
        } }],
        onClose: () => { closedKeys.add(closeKey); repaint(); } });
      children.push(bar.element);
    }
    if (session.runtimeBackend === 'agy-acp' && runtime?.connection === 'connected' && runtime?.permissionChoice === 'plan'
        && !isClosed('plan-mode:' + sessionId) && !isClosed('plan-mode')) {
      const busy = viewer || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
      const bar = strip({ kind: 'agy-plan-mode', legacy: 'codex-native-mode agy-permission-mode', tone: 'info', tag: '计划模式',
        text: '先出计划再动手，改动前会请你批准',
        actions: [{ label: '切回全自动', disabled: busy,
          title: viewer ? '只读观看，不能切换' : busy ? '本轮结束后可切换' : '切回全自动会重启 Antigravity（约 3 秒），对话不丢',
          onClick: () => action({ action: 'permission-mode', mode: 'bypass' }, bar.element, bar.error) }],
        onClose: () => { closedKeys.add('plan-mode:' + sessionId); repaint(); } });
      children.push(bar.element);
    }
    // Codex MCP 服务需要登录（/mcp 或启动时发现）：一键在浏览器里登录，完成后自动刷新。
    // × 按本次登录状态记：登录后再失效、换服务都会重新出现。
    // 审查复核：登录完成（没有待登录服务）时清掉本会话的 MCP 关闭记录，下次失效会重新提示。
    // 待登录服务集合一变（有服务登录成功或新失效），清掉本会话的 MCP 关闭记录，新的登录请求会重新提示。
    const mcpNames = JSON.stringify((runtime?.mcpAuth || []).map(s => s.name).sort());
    if (mcpNames !== lastMcpNames) { lastMcpNames = mcpNames; for (const key of [...closedKeys]) if (key.startsWith('mcp:') && key.includes(':' + sessionId + ':')) closedKeys.delete(key); }
    // 不用的 MCP 每次重连都会再要登录：按服务记「不再提示」，要用时在 /mcp 里登录。
    const mcpPending = (runtime?.mcpAuth || []).filter(server => !readNever().has('mcp-never:' + server.name));
    if (mcpPending.length) {
      // 一个服务一行：「MCP 要登录 · 服务名」+ 登录；「重连」只放在最后一行。
      // 审查 P2-5：登录入口不做永久静音；× 只关这一个服务、本会话本次连接（登录状态一变会重新出现）。
      const shown = mcpPending.filter(server => !isClosed('mcp:' + JSON.stringify([server.name, server.status]) + ':' + sessionId + ':' + runtime.epoch));
      shown.forEach((server, index) => {
        const last = index === shown.length - 1;
        const closeKey = 'mcp:' + JSON.stringify([server.name, server.status]) + ':' + sessionId + ':' + runtime.epoch;
        const state = server.status === 'started' ? '已打开登录页，等你在浏览器里完成' : server.status === 'failed' ? '上次登录没完成' : '需要登录后才能用';
        const login = async (event, button) => {
          const label = button.textContent;
          button.disabled = true; button.textContent = '正在打开…'; bar.error.textContent = '';
          try {
            const result = await invoke('codex:native-action', { sessionId, action: 'mcp-login', name: server.name });
            if (!result?.ok) throw new Error(result?.message || '登录未开始');
            if (result.result?.authorizationUrl && openExternal) openExternal(result.result.authorizationUrl);
          } catch (err) { bar.error.textContent = err.message; }
          button.disabled = false; button.textContent = label;
        };
        const bar = strip({ kind: 'mcp-auth', legacy: 'codex-mcp-auth', tone: 'warn', tag: 'MCP 登录', text: server.name + ' · ' + state,
          actions: [
            { label: server.status === 'started' ? '重新打开登录页' : '登录', primary: true, disabled: viewer, data: { mcpLogin: server.name }, onClick: login },
            last && { label: '重连', disabled: viewer, title: '重新读取 MCP 配置并重连各服务', onClick: () => action({ action: 'mcp-reload' }, bar.element, bar.error) },
            { label: '不再提示', quiet: true, className: 'native-notice-never', title: '以后不再提示这个服务要登录（要用时在 /mcp 里登录）', onClick: () => {
              const set = readNever(); set.add('mcp-never:' + server.name);
              try { globalThis.localStorage?.setItem(NEVER_KEY, JSON.stringify([...set].slice(-200))); } catch {}
              repaint();
            } },
          ],
          onClose: () => { closedKeys.add(closeKey); repaint(); } });
        children.push(bar.element);
      });
    }
    // 已核对、不重发（main/ipc/prompt-submit-handlers.js）；结果不明只在输入框状态行留一句（channel-status.js）。
    if (runtime?.emptyRecovery && !isClosed('empty:' + sessionId + ':' + runtime.epoch)) {
      const box=node('div',null,'codex-native-request'), error=node('div','','codex-native-error');
      box.append(closeControls('empty:' + sessionId + ':' + runtime.epoch), node('strong','旧线程没法恢复'));
      box.append(node('p','这个会话原来的线程找不到可恢复的记录，也没法判断上次的任务做没做过。只有确定这个会话从没让 AI 干过活，才新开一个线程；不会自动重发任务。'));
      const confirm=node('input');confirm.type='checkbox';
      const label=node('label','我确定这个会话没让 AI 干过活','codex-native-confirm');label.prepend(confirm);box.append(label);
      const restart=node('button','新开线程','is-primary');restart.type='button';restart.disabled=true;
      confirm.addEventListener('change',()=>{restart.disabled=!confirm.checked;});
      restart.addEventListener('click',()=>action({action:'restart-empty',...runtime.emptyRecovery,confirmed:true},box,error));
      box.append(restart,error);children.push(box);
    }
    if (session.nativeActionError && !isNativeNoticeDismissed(session, session.nativeActionError) && !isClosed('err:' + sessionId + ':' + session.nativeActionError) && !readNever().has('err:' + sessionId + ':' + session.nativeActionError) && !((runtime?.state === 'unknown' || runtime?.connection === 'disconnected')
        && [runtime?.reason,runtime?.submission?.error].includes(session.nativeActionError))) {
      // 报错一行：点开看全文；× 隐藏这一次（不改实际状态、不重发），「不再提示」以后同一句不再出现。
      const message = session.nativeActionError, errKey = 'err:' + sessionId + ':' + message;
      const billing = /^Token Plan /.test(String(message));
      const bar = strip({ kind: 'action-error', legacy: 'native-dismissible-notice', tone: billing ? 'warn' : 'error', tag: billing ? '额度' : '出错了', text: message,
        actions: [{ label: '不再提示', quiet: true, className: 'native-notice-never', title: '以后同一句报错不再提示', onClick: () => {
          const set = readNever(); set.add(errKey);
          try { globalThis.localStorage?.setItem(NEVER_KEY, JSON.stringify([...set].slice(-200))); } catch {}
          dismissNativeNotice(session, message); closedKeys.add(errKey); repaint();
        } }],
        closeTitle: '隐藏这次提示（保留实际状态，不会重发消息）',
        onClose: () => { dismissNativeNotice(session, message); repaint(); } });
      bar.close.className += ' native-notice-dismiss';
      children.push(bar.element);
    }
    const threadsKey = 'threads:' + sessionId + ':' + JSON.stringify(choices.map(thread => thread.id));
    if (choices.length && folded.has(threadsKey)) {
      children.push(createNativeStrip({ document: doc, kind: 'request-folded', tone: 'warn', tag: '等你处理',
        text: '选择要恢复的 Codex 会话 · ' + choices.length + ' 个可选',
        actions: [{ label: '展开', primary: true, onClick: () => { folded.delete(threadsKey); repaint(); } }] }).element);
    } else if (choices.length) {
      // 选线程要你拍板：一张紧凑卡片，一行一个线程（名字 + 目录）；右上角「收起」（ESC 同效）收成一行，不会找不回。
      const box = node('div', null, 'codex-native-request codex-native-threads');
      box.append(node('strong','选择要恢复的 Codex 会话'), createFoldButton(doc, () => { folded.add(threadsKey); repaint(); }));
      const list = node('div',null,'codex-native-thread-list');
      const error = node('div','','codex-native-error');
      for (const thread of choices) {
        const b = node('button', null, 'codex-native-thread');
        b.append(node('span', thread.name || thread.preview || thread.id, 'codex-native-thread-name'), node('span', thread.cwd || '', 'codex-native-thread-cwd'));
        b.title = (thread.name || thread.preview || thread.id) + (thread.cwd ? ' · ' + thread.cwd : '');
        b.type = 'button';
        b.dataset.threadId = thread.id;
        b.addEventListener('click',()=>action({action:'choose-thread',threadId:thread.id},list,error));
        list.append(b);
      }
      box.append(list,error);
      children.push(box);
    }
    for (const request of requests) {
      const key = JSON.stringify([runtime.epoch,request.id]);
      if (!forms.has(key)) forms.set(key,renderRequest(request,runtime.epoch,session));
      if (!folded.has(key)) { children.push(forms.get(key)); continue; }
      if (!foldedStrips.has(key)) foldedStrips.set(key, createFoldedStrip(doc, forms.get(key), () => { folded.delete(key); foldedStrips.delete(key); repaint(); }));
      children.push(foldedStrips.get(key));
    }
    const focused = doc.activeElement;
    // insertBefore keeps existing nodes attached, unlike replaceChildren.
    children.forEach((child,index) => {
      if (element.children[index] !== child) element.insertBefore(child,element.children[index] || null);
    });
    while (element.children.length > children.length) element.lastElementChild.remove();
    if (focused && element.contains(focused) && doc.activeElement !== focused) focused.focus();
    element.hidden = element.childElementCount === 0;
  }
  return { element, update };
}
module.exports = { createCodexNativeControls };
