'use strict';
const { isNativeNoticeDismissed, dismissNativeNotice } = require('./native-notice-dismissal');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function createClaudeNativeControls({ sessionId, ipcRenderer, onHistory, onRestoreDraft, openExternal }) {
  const openUrl = url => {
    if (typeof openExternal === 'function') return openExternal(url);
    try { require('electron').shell.openExternal(url); } catch {}
  };
  const element = document.createElement('section');
  element.className = 'claude-native-controls codex-native-controls';
  element.hidden = true;
  element.setAttribute('aria-label', '原生会话操作');
  // Only for what needs the user: the same contract as the Codex panel, which
  // stays hidden unless there is an approval, a recovery step or an error.
  // Runtime status belongs to the composer and is not repeated here.
  const notice = document.createElement('div');
  notice.className = 'claude-native-notice';
  // Plan mode is a session-wide setting, so it gets the same banner and
  // "切回默认模式" button as the Codex panel instead of a bare /plan off.
  // Built and mounted only while plan mode is on: a hidden button here would
  // still be the panel's first button and swallow clicks meant for a form.
  let modeBox = null, modeReset = null, modeClosed = false;
  function mountModeBox(runtime) {
    if (!modeBox) {
      modeBox = document.createElement('div'); modeBox.className = 'codex-native-mode';
      const text = document.createElement('span'); text.className = 'native-mode-tag'; text.textContent = '计划模式';
      text.title = '只讨论不改文件；后续消息沿用此模式。';
      const close = document.createElement('button'); close.type = 'button'; close.className = 'native-notice-x';
      close.textContent = '×'; close.title = '关闭'; close.setAttribute('aria-label', '关闭');
      close.addEventListener('click', () => { modeClosed = true; modeBox.remove(); refreshVisibility(); });
      const modeError = document.createElement('div'); modeError.className = 'codex-native-error';
      modeReset = document.createElement('button'); modeReset.type = 'button'; modeReset.textContent = '切回默认模式';
      modeReset.addEventListener('click', async () => {
        modeReset.disabled = true; modeError.textContent = '';
        try {
          const result = await ipcRenderer.invoke('claude-native:set-permission-mode', { sessionId, mode: 'default' });
          if (!result?.ok) throw new Error(result?.error || '引擎未确认');
        } catch (failure) { modeError.textContent = failure.message; modeReset.disabled = false; }
      });
      modeBox.append(text, modeReset, close, modeError);
    }
    if (!modeBox.isConnected) element.insertBefore(modeBox, requests);
    modeReset.disabled = viewer || runtime.connection !== 'connected'
      || !['idle', 'completed', 'failed', 'interrupted'].includes(runtime.state);
  }
  const requests = document.createElement('div');
  const error = document.createElement('div'); error.className = 'claude-native-error';
  error.style.color = '#e88'; error.setAttribute('role', 'alert');
  const errorRow = document.createElement('div'); errorRow.className = 'native-dismissible-notice';
  const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.textContent = '忽略本次';
  dismiss.className = 'native-notice-dismiss';
  dismiss.title = '隐藏本次提示，保留实际状态；不会重发消息';
  errorRow.append(error, dismiss);
  let currentSession = null;
  dismiss.addEventListener('click', () => { dismissNativeNotice(currentSession, error.textContent); refreshVisibility(); });
  let displayedActionError = null;
  element.append(notice, requests, errorRow);
  const refreshVisibility = () => {
    errorRow.hidden = !error.textContent || isNativeNoticeDismissed(currentSession, error.textContent);
    element.hidden = !(notice.textContent || modeBox?.isConnected || requests.childElementCount
      || !errorRow.hidden);
  };
  let signature = '';
  let viewer = false;
  const forms = new Map();
  const pendingForms = new WeakSet();
  async function act(request, decision, button) {
    if(viewer)return;
    const form = button.closest('form');
    if (pendingForms.has(form)) return;
    pendingForms.add(form);
    form.querySelectorAll('button,input,textarea,select').forEach(control => { control.disabled = true; });
    error.textContent = '';
    try {
      const result = await ipcRenderer.invoke('claude-native:respond', { sessionId, requestId: request.id,
        epoch: request.epoch, submissionId: request.submissionId, decision });
      if (!result?.ok) throw new Error(result?.error || '操作未确认');
    } catch (failure) {
      error.textContent = failure.message; pendingForms.delete(form);
      form.querySelectorAll('button,input,textarea,select').forEach(control => { control.disabled = viewer; });
    }
    refreshVisibility();
  }
  function update(session) {
    if (session?.runtimeBackend !== 'claude-stream-json') { element.hidden = true; return; }
    currentSession = session;
    const runtime = session.nativeRuntime || {};
    viewer = require('../core/session-observer-policy').isSessionViewer(session);
    // 不需要用户决定的提示（更新设置中、停止未确认、尚未开始）改放输入框状态行①，
    // 见 renderer/channel-status.js 的 nativeStatusNotice；这里只留要用户动手的请求、计划模式与报错。
    notice.textContent = '';
    if (runtime.permissionMode === 'plan' && !modeClosed) mountModeBox(runtime);
    else { if (runtime.permissionMode !== 'plan') modeClosed = false; if (modeBox?.isConnected) modeBox.remove(); }
    const recovering = runtime.state === 'unknown' || runtime.connection === 'disconnected';
    const actionError = recovering && session.nativeActionError === runtime.reason ? null : session.nativeActionError || null;
    if (actionError !== displayedActionError) {
      if (actionError) error.textContent = actionError;
      else if (error.textContent === displayedActionError) error.textContent = '';
      displayedActionError = actionError;
    }
    // 2026-11-30 u-02：工具审批已在对应回答卡片里显示（「Claude 想运行 … 允许 / 本会话都允许 / 拒绝」）时，这里不再重复一份；
    // 卡片不在界面上（切到别的视图、该轮卡片没挂出来）时仍在这里兜底，不会让请求没人看见。
    const shownInCard = request => request.method === 'claude/requestApproval' && !!element.ownerDocument
      ?.querySelector?.(`.turn-card[data-session-id="${CSS.escape(String(sessionId))}"] .turn-perm[data-request-id="${CSS.escape(String(request.id))}"]`)
      ?.getClientRects?.().length;
    const activeRequests = (runtime.cancellation?.status === 'pending' ? [] : runtime.requests || []).filter(request => !shownInCard(request));
    const next = JSON.stringify([runtime.epoch, viewer, activeRequests.map(item => [item.id,item.submissionId])]);
    if (next === signature) { refreshVisibility(); return; }
    signature = next;
    const children = [];
    for (const request of activeRequests) {
      const key = JSON.stringify([runtime.epoch, request.id, request.submissionId]);
      if (forms.has(key)) { children.push(forms.get(key)); continue; }
      const box = document.createElement('form'); box.dataset.requestId = request.id;
      box.className = 'codex-native-request';
      box.dataset.epoch = String(runtime.epoch);
      const el = (tag, text, className) => {
        const node = document.createElement(tag);
        if (text != null) node.textContent = text;
        if (className) node.className = className;
        return node;
      };
      const actions = el('div', null, 'codex-native-actions');
      const addButton = (label, type, onClick) => {
        const b = el('button', label); b.type = type; b.disabled = viewer;
        if (onClick) b.addEventListener('click', () => onClick(b));
        actions.append(b); return b;
      };
      const plan = request.method === 'claude/requestApproval' && request.params?.toolName === 'ExitPlanMode';
      if (request.method === 'claude/elicitation') {
        // MCP 填表 / 登录：与 ACP 会话同一套表单（renderer/elicitation-form.js），答完原样交回 MCP 服务。
        const p = request.params || {};
        const server = p.serverName ? `「${p.serverName}」` : 'MCP 服务';
        box.append(el('strong', server + (p.mode === 'url' ? '需要你登录验证' : '需要你填写信息')));
        if (p.title && p.title !== p.serverName) box.append(el('p', p.title));
        if (p.message) box.append(el('p', p.message));
        if (p.mode === 'url') {
          if (p.url) box.append(el('p', p.url, 'codex-native-field'));
          if (p.url && /^https?:\/\//i.test(p.url)) addButton('打开验证页面', 'button', () => openUrl(p.url));
          addButton('我已完成', 'button', b => act(request, { action: 'accept' }, b));
          addButton('不登录', 'button', b => act(request, { action: 'decline' }, b));
        } else {
          const schema = p.requestedSchema || { type: 'object', properties: {} };
          const shared = require('./elicitation-form');
          const fields = shared.buildElicitationFields({ form: box, node: el, schema, order: p.propertyOrder, disabled: viewer });
          for (const field of fields) if (field.input.parentNode?.style) field.input.parentNode.style.display = 'block';
          const submit = addButton('提交', 'submit');
          box.addEventListener('submit', event => {
            event.preventDefault();
            if (!box.reportValidity()) return;
            try { act(request, shared.readElicitationAnswer(fields, schema), submit); }
            catch (failure) { error.textContent = failure.message; refreshVisibility(); }
          });
          addButton('跳过', 'button', b => act(request, { action: 'decline' }, b));
          addButton('取消', 'button', b => act(request, { action: 'cancel' }, b));
        }
      } else if (request.method === 'claude/requestUserInput') {
        box.append(el('strong', 'Claude 需要你回答'));
        const inputs = [];
        for (const question of request.params.questions || []) {
          const label = el('label'); label.style.display = 'block';
          if (question.header) label.append(el('b', question.header + ' · '));
          label.append(el('span', question.question));
          const input = el(question.isSecret ? 'input' : 'textarea'); input.required = true;
          if (question.isSecret) input.type = 'password';
          input.rows = 2; input.setAttribute('aria-label', question.question);
          input.disabled = viewer;
          label.append(input); box.append(label); inputs.push([question.question, input]);
          for (const option of question.options || []) {
            const choose = el('button', option.label); choose.type = 'button';
            choose.title = option.description || '';
            choose.addEventListener('click', () => {
              if (viewer || pendingForms.has(box)) return;
              if (question.multiSelect) {
                const values = input.value ? input.value.split(', ') : [];
                input.value = values.includes(option.label) ? values.filter(value=>value!==option.label).join(', ')
                  : [...values, option.label].join(', ');
              } else input.value = option.label;
              input.focus();
            });
            box.append(choose);
            // 选项说明直接写在按钮后，不用悬停才看得到（终端里也是直接列出）。
            if (option.description) box.append(el('span', option.description, 'codex-native-field'));
          }
        }
        const allow = addButton('提交回答', 'submit');
        addButton('拒绝', 'button', b => act(request, { behavior: 'deny' }, b));
        box.addEventListener('submit', event => {
          event.preventDefault();
          if (!box.reportValidity()) return;
          act(request, { behavior: 'allow', updatedInput: { ...request.raw.input,
            answers: Object.fromEntries(inputs.map(([question, input]) => [question, input.value])) } }, allow);
        });
      } else {
        const live = require('./turn-live-status');
        box.append(el('strong', plan ? 'Claude 拟好了计划，请你审阅' : '工具审批：' + request.params.toolName));
        if (plan) {
          const body = el('pre', String(request.raw?.input?.plan || 'Claude 没有附上计划正文'));
          body.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:30vh;overflow:auto';
          box.append(body);
        } else {
          // 2026-11-20：授权卡先说人话（要跑什么命令、改哪个文件），原始请求折叠备查。
          const rows = require('../core/human-readable').humanFields(request.raw.input, { max: 6 });
          for (const [label, value] of rows) {
            const line = el('p');
            const key = el('span', label + '：'); key.style.color = 'var(--text-muted)';
            const val = el('b', value); val.style.overflowWrap = 'anywhere';
            line.append(key, val); box.append(line);
          }
          // 多行命令全文、改文件的差异预览：与卡片里的批准框同一份内容。
          const detailHtml = live.permDetail(request, escapeHtml);
          if (detailHtml) { const detail = el('div', null, 'turn-perm'); detail.innerHTML = detailHtml; box.append(detail); }
          const raw = el('details');
          const detail = el('pre', JSON.stringify(request.raw.input, null, 2));
          detail.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:18vh;overflow:auto';
          raw.append(el('summary', '查看原始请求'), detail); box.append(raw);
        }
        const note = el(plan ? 'textarea' : 'input');
        if (!plan) note.type = 'text';
        note.placeholder = plan ? '修改意见（点「带意见打回」时发给 Claude，可不填）' : '拒绝理由（可选，发给 Claude）';
        note.setAttribute('aria-label', plan ? '计划修改意见' : '拒绝理由');
        note.className = 'turn-perm-note'; note.disabled = viewer;
        note.value = live.permNote(request.id);
        note.addEventListener('input', () => live.setPermNote(request.id, note.value));
        box.append(note);
        const respond = (action, b) => act(request, live.claudePermissionDecision(request, action, action === 'deny' ? note.value : ''), b);
        // 批准只能显式点按钮：理由框里按回车不能隐式提交成「允许」（表单的默认提交一律拦掉）。
        addButton(plan ? '批准并执行' : '允许本次', 'button', b => respond('allow', b));
        if (plan) addButton('批准并自动改文件', 'button', b => respond('allow-edits', b));
        const denyButton = addButton(plan ? '带意见打回' : '拒绝', 'button', b => respond('deny', b));
        box.addEventListener('submit', event => event.preventDefault());
        // 单行理由框里回车 = 带着这条理由拒绝（计划意见框是多行，回车照常换行）。
        if (!plan) note.addEventListener('keydown', event => {
          if (event.key !== 'Enter' || event.isComposing || event.shiftKey) return;
          event.preventDefault();
          if (!viewer && !pendingForms.has(box)) respond('deny', denyButton);
        });
      }
      box.append(actions);
      forms.set(key, box); children.push(box);
    }
    const focused = document.activeElement;
    const keep = new Set(children);
    for (const [key, form] of forms) if (!keep.has(form)) forms.delete(key);
    children.forEach((child,index) => {
      if (requests.children[index] !== child) requests.insertBefore(child,requests.children[index] || null);
      child.querySelectorAll('button,input,textarea,select').forEach(control => {
        control.disabled = viewer || pendingForms.has(child);
      });
    });
    while (requests.children.length > children.length) requests.lastElementChild.remove();
    if (focused && requests.contains(focused) && document.activeElement !== focused) focused.focus();
    refreshVisibility();
  }
  // 卡片里的批准框挂出或撤下后重新核对一次，避免两处同时显示或两处都不显示。
  if (typeof window !== 'undefined') window.addEventListener('hub:card-perm-changed', event => {
    if (event.detail?.sessionId === sessionId && currentSession && element.isConnected) update(currentSession);
  });
  return { element, update };
}

module.exports = { createClaudeNativeControls };
