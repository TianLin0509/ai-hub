'use strict';

const { BACKEND } = require('../core/codex-native-runtime.js');
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');
const { queuedPromptSummary, splitPeerMessage } = require('./queued-prompt-summary');

// Each form is bound to one server request and transport epoch. A state repaint
// never replaces typed answers, and a second click cannot reply twice.

// restoreDraft（可选）：把撤回的待发送消息放回输入框（renderer.js mountFloatingInput 传入）；不传时 × 只移除。
function createCodexNativeControls({ sessionId, invoke, document: doc = document, openExternal, takeover = null, restoreDraft = null }) {
  const element = doc.createElement('section');
  element.className = 'codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '原生会话操作');
  let signature = '';
  const forms = new Map();
  const queueForms = new Map();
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
  const closeControls = (key, { never = false, neverKey = key } = {}) => {
    const row = node('span', null, 'native-notice-close');
    if (never) {
      const forever = node('button', '不再提示', 'native-notice-never'); forever.type = 'button';
      forever.addEventListener('click', () => {
        const set = readNever(); set.add(neverKey);
        try { globalThis.localStorage?.setItem(NEVER_KEY, JSON.stringify([...set].slice(-200))); } catch {}
        closedKeys.add(key); repaint();
      });
      row.append(forever);
    }
    const x = node('button', '×', 'native-notice-x'); x.type = 'button'; x.title = '关闭'; x.setAttribute('aria-label', '关闭');
    x.addEventListener('click', () => { closedKeys.add(key); repaint(); });
    row.append(x);
    return row;
  };
  // 2026-11-20：授权请求先说人话（命令、文件、权限），原始数据折叠备查。
  const humanRows = value => require('../core/human-readable').humanFields(value, { max: 6 }).map(([label, text]) => {
    const line = node('p'); line.append(node('span', label + '：', 'codex-native-field'), node('b', text)); return line;
  });
  const rawFold = (title, value) => { const fold = node('details'); fold.append(node('summary', title), node('pre', JSON.stringify(value, null, 2))); return fold; };
  const action = async (payload, form, error) => {
    const buttons = [...form.querySelectorAll('button,select')];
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
    const button = (label, run) => {
      const b = node('button', label);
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
        for(const option of q.options || []) {const choose=node('button',option.label);choose.type='button';choose.title=option.description || '';
          choose.addEventListener('click',()=>{input.value=q.multiSelect && input.value ? input.value+', '+option.label:option.label;input.focus();});form.append(choose);}
        fields.push([String(index),input]);
      }
      form.addEventListener('submit',event=>{event.preventDefault();if(!form.reportValidity())return;
        const option=p.options.find(o=>o.kind==='allow_once');if(!option){error.textContent='原生提问缺少提交选项';return;}
        reply({outcome:{outcome:'selected',optionId:option.optionId},answers:Object.fromEntries(fields.map(([key,input])=>[key,input.value]))});
      });
      const submit=node('button','提交回答');submit.type='submit';controls.append(submit);button('取消',()=>reply({outcome:{outcome:'cancelled'}}));
    } else if (request.method === 'session/request_permission') {
      const isAgy = session?.runtimeBackend === 'agy-acp';
      form.append(node('strong', isAgy ? 'Antigravity 请求授权' : '原生 Harness 请求授权'), node('p', p.toolCall?.title || p.reason || ''));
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
      if (rawInput) form.append(...humanRows(rawInput), rawFold('查看原始请求', rawInput));
      for (const option of p.options || []) button(option.name || option.optionId,
        () => reply({outcome:{outcome:'selected',optionId:option.optionId}}));
      button('取消', () => reply({outcome:{outcome:'cancelled'}}));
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
      const submit=node('button','提交回答'); submit.type='submit';controls.append(submit);
      button('跳过',()=>reply({action:'decline'}));button('取消',()=>reply({action:'cancel'}));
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
          const choose = node('button', option.label);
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
      const send = node('button','提交回答');
      send.type = 'submit';
      controls.append(send);
    } else if (request.method === 'mcpServer/elicitation/request') {
      form.append(node('strong', 'MCP 需要确认'), node('p', p.message || ''));
      if (p.url && /^https?:\/\//i.test(p.url)) {
        button('打开验证页面', () => openExternal && openExternal(p.url));
      }
      let input;
      if (p.requestedSchema) {
        const details = node('details');
        details.append(node('summary','查看所需字段'),node('pre',JSON.stringify(p.requestedSchema,null,2)));
        input = node('textarea');
        input.setAttribute('aria-label','MCP 回答 JSON');
        input.placeholder = '按所需字段填写 JSON 对象';
        input.rows = 4;
        form.append(details,input);
      }
      button('确认', () => {
        let content = null;
        try {
          if (input) {
            content = JSON.parse(input.value);
            if (!content || Array.isArray(content) || typeof content !== 'object') throw new Error('请填写 JSON 对象');
          }
          reply({action:'accept',content});
        } catch(err) { error.textContent = err.message; }
      });
      button('拒绝', () => reply({action:'decline',content:null}));
      button('取消', () => reply({action:'cancel',content:null}));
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
      const details = node('details');
      details.append(node('summary','查看完整请求'),node('pre',JSON.stringify(p,null,2)));
      form.append(details);
      button('允许本次', () => reply({decision:'accept'}));
      button('拒绝', () => reply({decision:'decline'}));
    }
    form.append(controls,error);
    return form;
  }
  // 每条一行贴在输入框上沿：状态 + 谁发的 + 第一句话；点这一行看全文；× 撤回（自己打的话回到输入框）或移除；
  // 只有「已暂停」（重启恢复、上一条出错）才出现「确认发送」。写给 AI 的会话互发说明不显示。
  const toggleClass = (el, name, on) => {
    const names = String(el.className || '').split(/\s+/).filter(n => n && n !== name);
    if (on) names.push(name);
    el.className = names.join(' ');
  };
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
    const next = JSON.stringify([
      runtime && runtime.epoch,
      runtime?.turnId,
      requests,
      choices,
      session.acpConfigOptions,
      session.nativeActionError,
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
    for (const key of forms.keys()) if (!keep.has(key)) forms.delete(key);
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
    if (runtime?.collaborationMode === 'plan' && !isClosed('plan-mode:' + sessionId) && !isClosed('plan-mode')) {
      const modeBox = node('div', null, 'codex-native-mode');
      const tag = node('span', '计划模式', 'native-mode-tag'); tag.title = '讨论与只读调查；后续消息沿用此模式。';
      modeBox.append(tag);
      const error = node('div', '', 'codex-native-error');
      const reset = node('button', '切回默认模式'); reset.type = 'button';
      reset.disabled = runtime.connection !== 'connected' || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
      reset.addEventListener('click', () => action({action:'collaboration-mode',mode:'default',epoch:runtime.epoch}, modeBox, error));
      modeBox.append(reset, closeControls('plan-mode:' + sessionId), error); children.push(modeBox);
    }
    // Antigravity 权限档常规切换已移至输入框底栏 chip（renderer/composer-agy-permission.js）；
    // 仅在计划模式下浮层才显示醒目提示与一键「切回全自动」，与 Claude / Codex 计划模式横幅一致，避免常态常驻空白浮卡。
    const viewer = require('../core/session-observer-policy').isSessionViewer(session);
    if (session.runtimeBackend === 'agy-acp' && runtime?.authRequired && !isClosed('agy-auth:' + sessionId + ':' + runtime.epoch)) {
      const box = node('div', null, 'codex-native-request agy-auth-required');
      const error = node('div', '', 'codex-native-error');
      // 主进程的 authRequired 是布尔，原因在 runtime.reason；兼容旧的 { message } 对象形态（P1-2）。
      const authMessage = (typeof runtime.authRequired === 'object' && runtime.authRequired.message)
        || (typeof runtime.reason === 'string' && runtime.reason.trim()) || '';
      box.append(node('strong', 'Antigravity 需要重新登录'), node('p', authMessage || '当前账号认证已失效，请切到终端完成登录后再回到卡片。'));
      const openTerm = node('button', '去终端登录'); openTerm.type = 'button';
      openTerm.disabled = viewer;
      openTerm.addEventListener('click', async () => {
        openTerm.disabled = true; error.textContent = '';
        try {
          // 走统一入口：切到终端后前台跟着翻页，终端按窗口真实宽高启动，不缩成 120×30。
          const result = typeof takeover === 'function' ? await takeover('pty-now')
            : await invoke('channel:takeover', { sessionId, to: 'pty', immediate: true, reason: 'auth-required' });
          if (result && result.ok === false) throw new Error(result.message || '切到终端失败');
        } catch (err) { error.textContent = err.message; openTerm.disabled = false; }
      });
      box.append(openTerm, closeControls('agy-auth:' + sessionId + ':' + runtime.epoch), error);
      children.push(box);
    }
    if (session.runtimeBackend === 'agy-acp' && runtime?.connection === 'connected' && runtime?.permissionChoice === 'plan'
        && !isClosed('plan-mode:' + sessionId) && !isClosed('plan-mode')) {
      const box = node('div', null, 'codex-native-mode agy-permission-mode');
      const tag = node('span', '计划模式', 'native-mode-tag'); tag.title = '先出计划再动手；改动前会在这里请你批准。';
      box.append(tag);
      const error = node('div', '', 'codex-native-error');
      const reset = node('button', '切回全自动'); reset.type = 'button';
      reset.disabled = viewer || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
      reset.title = viewer ? '只读观看，不能切换' : reset.disabled ? '本轮结束后可切换' : '切回全自动会重启 Antigravity（约 3 秒），对话不丢';
      reset.addEventListener('click', () => action({ action: 'permission-mode', mode: 'bypass' }, box, error));
      box.append(reset, closeControls('plan-mode:' + sessionId), error);
      children.push(box);
    }
    // Codex MCP 服务需要登录（/mcp 或启动时发现）：一键在浏览器里登录，完成后自动刷新。
    // × 按本次登录状态记：登录后再失效、换服务都会重新出现。
    // 审查复核：登录完成（没有待登录服务）时清掉本会话的 MCP 关闭记录，下次失效会重新提示。
    // 待登录服务集合一变（有服务登录成功或新失效），清掉本会话的 MCP 关闭记录，新的登录请求会重新提示。
    const mcpNames = JSON.stringify((runtime?.mcpAuth || []).map(s => s.name).sort());
    if (mcpNames !== lastMcpNames) { lastMcpNames = mcpNames; for (const key of [...closedKeys]) if (key.startsWith('mcp:') && key.includes(':' + sessionId + ':')) closedKeys.delete(key); }
    const mcpKey = runtime?.mcpAuth?.length ? 'mcp:' + JSON.stringify(runtime.mcpAuth.map(s => [s.name, s.status]).sort()) : '';
    if (runtime?.mcpAuth?.length && !isClosed(mcpKey + ':' + sessionId + ':' + runtime.epoch)) {
      const box = node('div', null, 'codex-native-request codex-mcp-auth');
      const error = node('div', '', 'codex-native-error');
      box.append(node('strong', 'MCP 服务需要登录'));
      for (const server of runtime.mcpAuth) {
        const row = node('div', null, 'codex-native-actions');
        row.append(node('span', server.name + (server.status === 'started' ? ' · 已打开登录页，等待完成' : server.status === 'failed' ? ' · 上次登录未完成' : '')));
        const login = node('button', server.status === 'started' ? '重新打开登录页' : '登录'); login.type = 'button';
        login.dataset.mcpLogin = server.name; login.disabled = viewer;
        login.addEventListener('click', async () => {
          login.disabled = true; error.textContent = '';
          try {
            const result = await invoke('codex:native-action', { sessionId, action: 'mcp-login', name: server.name });
            if (!result?.ok) throw new Error(result?.message || '登录未开始');
            if (result.result?.authorizationUrl && openExternal) openExternal(result.result.authorizationUrl);
          } catch (err) { error.textContent = err.message; }
          login.disabled = false;
        });
        row.append(login); box.append(row);
      }
      const reload = node('button', '重连 MCP'); reload.type = 'button';
      reload.title = '重新读取 MCP 配置并重连各服务'; reload.disabled = viewer;
      reload.addEventListener('click', () => action({ action: 'mcp-reload' }, box, error));
      // 审查 P2-5：登录入口不做永久静音；× 只关本会话本次连接的这一条。
      box.append(reload, error, closeControls(mcpKey + ':' + sessionId + ':' + runtime.epoch));
      children.push(box);
    }
    // 已核对、不重发（main/ipc/prompt-submit-handlers.js）；结果不明只在输入框状态行留一句（channel-status.js）。
    if (runtime?.emptyRecovery && !isClosed('empty:' + sessionId + ':' + runtime.epoch)) {
      const box=node('div',null,'codex-native-request'), error=node('div','','codex-native-error');
      box.append(closeControls('empty:' + sessionId + ':' + runtime.epoch));
      box.append(node('p','旧线程没有可恢复记录，且旧版本没有提交凭证。仅在确认这个席位从未执行任务时，才建立新线程；不会自动重发任务。'));
      const confirm=node('input');confirm.type='checkbox';
      const label=node('label','我确认这个席位从未执行过任务','codex-native-confirm');label.prepend(confirm);box.append(label);
      const restart=node('button','为原席位建立新线程');restart.type='button';restart.disabled=true;
      confirm.addEventListener('change',()=>{restart.disabled=!confirm.checked;});
      restart.addEventListener('click',()=>action({action:'restart-empty',...runtime.emptyRecovery,confirmed:true},box,error));
      box.append(restart,error);children.push(box);
    }
    if (session.nativeActionError && !isNativeNoticeDismissed(session, session.nativeActionError) && !isClosed('err:' + sessionId + ':' + session.nativeActionError) && !readNever().has('err:' + sessionId + ':' + session.nativeActionError) && !((runtime?.state === 'unknown' || runtime?.connection === 'disconnected')
        && [runtime?.reason,runtime?.submission?.error].includes(session.nativeActionError))) {
      const row = node('div', null, 'native-dismissible-notice');
      const dismiss = node('button', '忽略本次', 'native-notice-dismiss'); dismiss.type = 'button';
      dismiss.title = '隐藏本次提示，保留实际状态；不会重发消息';
      dismiss.addEventListener('click', () => {
        dismissNativeNotice(session, session.nativeActionError);
        signature = ''; update(session);
      });
      row.append(node('p', session.nativeActionError, 'codex-native-error'), dismiss, closeControls('err:' + sessionId + ':' + session.nativeActionError, { never: true, neverKey: 'err:' + sessionId + ':' + session.nativeActionError }));
      children.push(row);
    }
    if (choices.length) {
      children.push(node('strong','选择要恢复的 Codex 会话'));
      const list = node('div',null,'codex-native-thread-list');
      const error = node('div','','codex-native-error');
      for (const thread of choices) {
        const b = node('button',(thread.name || thread.preview || thread.id) + ' · ' + (thread.cwd || ''));
        b.type = 'button';
        b.dataset.threadId = thread.id;
        b.addEventListener('click',()=>action({action:'choose-thread',threadId:thread.id},list,error));
        list.append(b);
      }
      children.push(list,error);
    }
    for (const request of requests) {
      const key = JSON.stringify([runtime.epoch,request.id]);
      if (!forms.has(key)) forms.set(key,renderRequest(request,runtime.epoch,session));
      children.push(forms.get(key));
    }
    const focused = doc.activeElement;
    // insertBefore keeps existing nodes attached, unlike replaceChildren.
    children.forEach((child,index) => {
      if (element.children[index] !== child) element.insertBefore(child,element.children[index] || null);
    });
    while (element.children.length > children.length) element.lastElementChild.remove();
    if (focused && element.contains(focused) && doc.activeElement !== focused) focused.focus();
    element.hidden = element.childElementCount === 0;
    // 只有待发送消息时外框不画卡片（每条细条自带底色和细边框）。
    toggleClass(element, 'is-queue-only', children.length > 0 && children.every(child => String(child.className || '').split(/\s+/).includes('acp-queued-prompt')));
  }
  return { element, update };
}
module.exports = { createCodexNativeControls };
