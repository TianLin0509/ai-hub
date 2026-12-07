'use strict';

const MAX_ENTRIES = 180;
const { backstageStatus } = require('../core/native-backstage-status');
const tui = require('./claude-tui-backstage');
// Esc 走现有中断，「回到卡片」只切视图。没传（分屏、群聊成员）时不显示后台输入框。
// terminalItems / onTerminal（审查 P2-3）：后台顶栏的「⋯」，条目与输入框旁「⋯」同一份（channel-status.realTerminalMenuItems）。
function createCodexBackstage({ document:doc, ipcRenderer, sessionId, getSession, focusComposer, renderProse, onModeChange = () => {}, onTakeover = null,
  onSend = null, onInterrupt = null, onBackToCard = null, terminalItems = null, onTerminal = null }) {
  const make = (tag, className, text) => { const node = doc.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const root = make('section', 'codex-backstage');
  const provider = require('../core/native-ui-labels').nativeUiLabel(getSession());
  root.setAttribute('aria-label', provider + ' 后台工作记录');
  root.addEventListener('click', event => event.stopPropagation());
  const toolbar = make('div','cb-toolbar');
  const heading = make('span','cb-heading cb-live');
  const indicator = make('span','cb-live-indicator');indicator.setAttribute('aria-hidden','true');
  const liveLabel = make('span','cb-live-label');liveLabel.setAttribute('role','status');
  const elapsed = make('span','cb-live-elapsed');elapsed.setAttribute('aria-hidden','true');
  heading.append(indicator,liveLabel,elapsed);
  const tabs = make('div','cb-tabs'); tabs.setAttribute('aria-label','后台显示方式');
  const button = (text, action, className = '') => { const node = make('button', className, text); node.type='button'; node.addEventListener('click',action); return node; };
  const readable = button('工作记录',()=>changeView('readable'));
  const raw = button('原始记录',()=>changeView('raw'));
  const legacy = button('原终端',()=>changeView('legacy'));
  tabs.append(readable,raw,legacy);
  const appearance = make('select','cb-appearance'); appearance.setAttribute('aria-label','后台观感');
  // 方案 E：Claude 会话多一个「Claude 终端」观感并默认用它；Codex / Antigravity 观感不变。
  const tuiCapable = tui.isClaudeSession(getSession());
  const displayKey = tuiCapable ? 'claude-backstage-display' : 'codex-backstage-display';
  for (const [value,text] of [...(tuiCapable?[['tui','Claude 终端']]:[]),['refined','清爽 CLI'],['classic','经典 CLI']]) { const option=make('option','',text);option.value=value;appearance.append(option); }
  const size = make('select','cb-font-size'); size.setAttribute('aria-label','后台字号');
  for (const value of [13,14,16,18]) { const option=make('option','',value+'px');option.value=String(value);size.append(option); }
  size.value='14';
  const exportButton = button('导出原始记录',()=>exportOriginal(),'cb-export');
  const compatibility = make('span','cb-compat');compatibility.hidden=true;
  let channelTo='',channelForcedLegacy=false,channelPriorMode='readable',channelSession=false,ptyChannel=false;
  // U1：真实终端入口在卡片输入框「后台」旁的「⋯」菜单里。
  const channelMessage=text=>String(text||'后台记录读取失败').replace(/[；;]\s*可切换[“"]?原终端[”"]?.*$/,'')+'；可以在「后台」旁的「⋯」里选「在真实终端打开」看真实终端。';
  const takeoverButton = button('',()=>{if(channelTo&&onTakeover)onTakeover(channelTo);},'cb-takeover');takeoverButton.hidden=true;
  const channelLabel = make('span','cb-channel-label');channelLabel.hidden=true;channelLabel.setAttribute('role','status');
  // 审查 P2-3：结构化时顶栏右侧「回到卡片」+「⋯」（在真实终端打开 / 取消延后 / 强制打开），后台视图里也够得着。
  const topBack = button('回到卡片',()=>{ if(onBackToCard) onBackToCard(); },'cb-top-back');topBack.hidden=true;topBack.title='回到卡片（同一份记录，不交接）';
  const moreWrap = make('span','cb-more');moreWrap.hidden=true;
  const moreButton = button('⋯',()=>toggleMore(),'cb-more-btn');moreButton.setAttribute('aria-haspopup','menu');moreButton.setAttribute('aria-expanded','false');moreButton.title='更多：在真实终端打开等';
  const moreMenu = make('div','cb-more-menu');moreMenu.hidden=true;moreMenu.setAttribute('role','menu');
  moreWrap.append(moreButton,moreMenu);
  function closeMore(){moreMenu.hidden=true;moreButton.setAttribute('aria-expanded','false');}
  function toggleMore(){
    if(!moreMenu.hidden){closeMore();return;}
    const items=typeof terminalItems==='function'?terminalItems()||[]:[];
    moreMenu.replaceChildren(...items.map(item=>{const node=button('',async()=>{closeMore();try{await onTerminal?.(item.to);}catch(err){error(err.message);}},'cb-more-item');node.setAttribute('role','menuitem');node.append(make('strong','',item.label),make('small','',item.desc||''));return node;}));
    if(!items.length)moreMenu.append(make('div','cb-more-empty','现在没有可用的真实终端操作'));
    moreMenu.hidden=false;moreButton.setAttribute('aria-expanded','true');
  }
  doc.addEventListener('click',event=>{if(!moreMenu.hidden&&!moreWrap.contains?.(event.target))closeMore();},true);
  toolbar.append(heading,channelLabel,tabs,appearance,size,compatibility,exportButton,topBack,moreWrap,takeoverButton);
  const area = make('div','cb-area');
  const viewport = make('div','cb-viewport'); viewport.tabIndex=0;viewport.setAttribute('aria-label','后台记录，可上下滚动');
  const older = button('加载较早记录',()=>loadOlder(),'cb-older'); older.hidden=true;
  const list = make('div','cb-list');
  const rawList = make('div','cb-raw-list');rawList.hidden=true;
  const empty = make('div','cb-empty');
  const emptyTitle=make('h2','','让想法开始运行'),emptyDetail=make('p','','在下方输入任务，执行过程和原始输出会在这里展开。');
  const emptyInput=button('开始输入 ↗',focusComposer);
  empty.append(make('div','cb-empty-mark','›_'),emptyTitle,emptyDetail,emptyInput);
  const loading = make('div','cb-notice','正在读取后台记录…');
  const follow = button('↓ 回到最新',()=>followLatest(),'cb-follow');follow.hidden=true;
  // 方案 E：运行中最后一行 ✶ Working…（计时 · token · esc 中断），只显示已有读数，不写进记录。
  const working = make('div','cbt-working');working.hidden=true;working.setAttribute('aria-hidden','true');
  viewport.append(older,loading,empty,list,working,rawList);area.append(viewport,follow);
  const status = make('div','cb-status');status.setAttribute('role','status');
  const stateText = make('span','cb-state');
  const stateDetail = make('span','cb-state-detail');
  const followState = make('span','cb-follow-state','跟随最新');
  status.append(stateText,stateDetail,followState);
  // 方案 E：后台底部输入框。回车 = 卡片输入框同一发送入口（session:send-prompt），Esc = 中断当前回合，「回到卡片」只切视图。
  const inputRow = make('div','cbt-input');inputRow.hidden=true;
  const inputBox = make('textarea','cbt-input-box');inputBox.rows=1;
  inputBox.placeholder='在后台直接打字发送（与卡片同一入口）· Enter 发送 · Shift+Enter 换行 · Esc 中断';
  inputBox.setAttribute('aria-label','后台输入框，与卡片输入框同一发送入口');
  const backButton = button('回到卡片',()=>{ if(onBackToCard) onBackToCard(); },'cbt-back');backButton.title='回到卡片（同一份记录，不交接）';
  inputRow.append(make('span','cbt-input-mark','>'),inputBox,backButton);
  // 审查 P1-2：后台输入框发出去的话没成功（要真实终端、斜杠命令反馈、未发送、失败），就在这里写一行原因。
  const sendNote = make('div','cbt-send-note');sendNote.hidden=true;sendNote.setAttribute('role','status');
  root.append(toolbar,area,status,sendNote,inputRow);
  const nodes = new Map();
  let mode='readable',visible=false,dead=false,host=null,timer=null,busy=false,dirty=true,revision=null,first=null,rawFirst=null,rawLast=null;
  let followBottom=true,unread=0,scrollTop=0,more=false,historyMore=false,unsupported=false,needsLatest=false,resizeFrame=null;
  let detailDialog=null,readCount=0,paintCount=0,pendingReset=true,modeEpoch=0,exporting=false;
  let statusTimer=null,tuiMode=false,ready=false,spinTick=0,runningType='';
  appearance.value=tuiCapable?'tui':'refined';
  try { const pref=JSON.parse(localStorage.getItem(displayKey)||'{}');if(['refined','classic'].includes(pref.appearance)||(tuiCapable&&pref.appearance==='tui'))appearance.value=pref.appearance;if([13,14,16,18].includes(pref.size))size.value=String(pref.size); }
  catch (error) { console.warn('[codex-backstage] display preference:',error.message); }
  function saveDisplay() {
    root.classList.toggle('cb-classic',appearance.value==='classic');root.style.setProperty('--cb-font-size',size.value+'px');
    const nextTui=appearance.value==='tui';
    if(nextTui!==tuiMode){tuiMode=nextTui;root.classList.toggle('cb-tui',tuiMode);root.dataset.look=tuiMode?'tui':'';if(ready&&mode==='readable')changeView('readable');else syncOwnInput();}
    try{localStorage.setItem(displayKey,JSON.stringify({appearance:appearance.value,size:Number(size.value)}));}catch(error){console.warn('[codex-backstage] display preference:',error.message);}if(followBottom)pin(); }
  appearance.addEventListener('change',saveDisplay);size.addEventListener('change',saveDisplay);saveDisplay();
  function nearBottom(){return viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<24;}
  function followUi(){follow.hidden=followBottom;follow.textContent=unread?`↓ ${unread} 次新输出 · 回到最新`:'↓ 回到最新';followState.textContent=followBottom?'跟随最新':'阅读历史';}
  function pin(){if(!visible||mode==='legacy')return;viewport.scrollTop=viewport.scrollHeight;scrollTop=viewport.scrollTop;}
  function anchor(){if(followBottom)return null;const rect=viewport.getBoundingClientRect();const row=[...((mode==='raw'?rawList:list).children)].find(node=>node.getBoundingClientRect().bottom>rect.top);return row?{row,top:row.getBoundingClientRect().top}:null;}
  function preserve(point){if(followBottom)pin();else if(point?.row.isConnected)viewport.scrollTop+=point.row.getBoundingClientRect().top-point.top;scrollTop=viewport.scrollTop;followUi();}
  viewport.addEventListener('wheel',event=>{if(event.deltaY<0){followBottom=false;followUi();}},{passive:true});
  // 审查 P2-4：Esc 只在后台输入框里中断回合；日志区的 Esc 不拦（沉浸模式等照常退出）。
  viewport.addEventListener('keydown',event=>{if(['ArrowUp','PageUp','Home'].includes(event.key)){followBottom=false;followUi();}});
  function autosize(){try{inputBox.style.height='auto';inputBox.style.height=Math.min(140,Math.max(24,inputBox.scrollHeight||0))+'px';}catch{}}
  async function submitInput(){
    const text=String(inputBox.value||'');if(!text.trim()||!onSend)return;
    inputBox.value='';autosize();showNote('');
    let sent=false;try{sent=(await onSend(text,report))!==false;}catch(err){error(err.message);}
    if(!sent){if(!inputBox.value){inputBox.value=text;autosize();}return;}
    followLatest();inputBox.focus?.();
  }
  inputBox.addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229)return;
    if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();event.stopPropagation();void submitInput();return;}
    // 有回合在跑才算中断并拦下 Esc；没有可停的，Esc 照常往外传。
    if(event.key==='Escape'&&onInterrupt&&onInterrupt()===true){event.preventDefault();event.stopPropagation();}
  });
  inputBox.addEventListener('input',autosize);
  // 后台自带输入框时，卡片输入框条暂时让位（同一个会话、同一个发送入口，只是换了位置）；回到卡片即恢复。
  // 不能用 display:none 收起输入框条：终端区会跟着变高、xterm 重新 fit 并给 PTY 发 resize，交接起终端时
  // 正好撞上「往 PowerShell 里敲 claude 命令」那一刻，命令被吞掉、交接 28 秒超时（11-30 隔离实例复现）。
  // 所以输入框条只隐身（占位不变），后台向下盖住它；终端区尺寸始终不变。
  function coverComposer(){const bar=host?.parentElement?.querySelector?.(':scope > .floating-input-bar');const h=bar?Math.round(bar.offsetHeight||0):0;if(root.style.getPropertyValue?.('--cbt-cover')!==h+'px')root.style.setProperty('--cbt-cover',h+'px');}
  function showNote(message,tone='error'){setText(sendNote,message);sendNote.dataset.tone=tone;sendNote.hidden=!message||inputRow.hidden;}
  function report({message='',restore=false,tone='error',text=''}={}){if(dead)return;if(restore&&text&&!inputBox.value){inputBox.value=text;autosize();}showNote(message,tone);if(followBottom)pin();}
  // 审查 P2-5：只读会话（观察者）不给后台输入框。
  function readOnly(){const session=getSession();return !!session?.readOnly||require('../core/session-observer-policy').isSessionViewer(session);}
  function syncOwnInput(){const show=tuiMode&&!!onSend&&mode==='readable'&&!ptyChannel&&!dead&&!readOnly();inputRow.hidden=!show;const on=show&&visible;host?.parentElement?.classList?.toggle('cb-tui-own-input',on);if(on)coverComposer();}
  viewport.addEventListener('scroll',()=>{if(!visible)return;scrollTop=viewport.scrollTop;if(nearBottom()){followBottom=true;unread=0;}else followBottom=false;followUi();},{passive:true});
  const ro=new ResizeObserver(()=>{if(!visible||!followBottom)return;cancelAnimationFrame(resizeFrame);resizeFrame=requestAnimationFrame(()=>{if(followBottom)pin();});});ro.observe(viewport);
  function setText(node,text){text=String(text??'');if(node.textContent===text)return;if(text.startsWith(node.textContent))node.append(doc.createTextNode(text.slice(node.textContent.length)));else node.textContent=text;}
  function error(message){loading.hidden=false;loading.classList.add('cb-error');loading.textContent=message;}
  async function request(options){readCount++;const result=await ipcRenderer.invoke('codex:backstage-read',{sessionId,...options});if(!result?.ok)throw Error(result?.message||'未能读取后台原始记录');return result;}
  function rowStatus(entry){if(entry.type==='diagnostic')return entry.level==='error'?'错误':entry.level==='warning'?'诊断':'记录';if(entry.exitCode!=null)return 'exit '+entry.exitCode;return ({running:'运行中',inProgress:'运行中',completed:'已完成',failed:'失败',declined:'已拒绝',interrupted:'已中断'})[entry.status]||entry.status||'状态未知';}
  function preview(entry){const fields=entry.fields||{};const field=fields.text||fields.output||fields.message||fields.summary||fields.error||fields.details;return field?field.preview:'';}
  // 方案 E：Claude 终端观感的一行。条目与工作记录是同一份（同一个 id / ordinal），只是画法不同。
  function tuiRow(entry,olderPage){
    let row=nodes.get(entry.id);
    if(!row&&nodes.size>=MAX_ENTRIES&&!followBottom&&!olderPage){needsLatest=true;return null;}
    if(!row){
      row=make('article','cb-entry cbt-row');row.dataset.entryId=entry.id;row.dataset.ordinal=String(entry.ordinal);
      row._line=make('div','cbt-line');row._mark=make('span','cbt-mark');row._text=make('span','cbt-text');row._line.append(row._mark,row._text);
      row._sub=make('div','cbt-sub');row._body=make('div','cbt-body');row._full=make('pre','cbt-full');row._full.hidden=true;
      row._more=button('查看完整原文 ↗',()=>openDetail(row._entry),'cbt-more');row._more.hidden=true;
      row.append(row._line,row._sub,row._body,row._full,row._more);
      row._line.addEventListener('click',()=>{if(['user','answer'].includes(row.dataset.tui))return;row._open=!row._open;tuiDetail(row);});
      nodes.set(entry.id,row);
      const next=[...list.children].find(node=>Number(node.dataset.ordinal)>entry.ordinal);list.insertBefore(row,next||null);
    }
    return row;
  }
  function tuiDetail(row){
    const entry=row._entry,kind=row.dataset.tui;
    row.classList.toggle('cbt-open',!!row._open);
    const full=kind==='tool'?[tui.toolOutputText(entry),entry.fields.details?.preview?'入参：'+entry.fields.details.preview:''].filter(Boolean).join('\n\n'):kind==='diag'?preview(entry):'';
    row._full.hidden=!row._open||!full;if(row._open)setText(row._full,full);
    const length=Object.values(entry.fields||{}).reduce((sum,field)=>sum+field.length,0);
    row._more.hidden=!row._open||!length||kind==='user'||kind==='answer';
  }
  function paintTui(entry,olderPage){
    const fields=entry.fields||{};
    if(entry.type==='reasoning'&&!fields.summary?.length&&!fields.text?.length)return;
    const isError=entry.status==='failed'||entry.exitCode>0||entry.level==='error'||!!fields.error;
    // 诊断帧（thinking_tokens、init 等）在终端里本来就看不到，只有出错或警告才画；原始记录 Tab 里仍是全量。
    if(entry.type==='diagnostic'&&!isError&&entry.level!=='warning'&&!nodes.has(entry.id))return;
    const row=tuiRow(entry,olderPage);if(!row)return;
    row._entry=entry;row.dataset.type=entry.type;row.dataset.status=entry.status||'';row.dataset.level=entry.level||'';
    const kind=entry.type==='userMessage'?'user':entry.type==='reasoning'?'think':entry.type==='agentMessage'?'answer':entry.type==='turn'?'turn':entry.type==='diagnostic'?'diag':'tool';
    row.dataset.tui=kind;row.classList.toggle('cb-failed',isError);
    if(['running','inProgress'].includes(entry.status))runningType=entry.type;
    else if(runningType===entry.type&&entry.status)runningType='';
    let mark='⏺',text='',sub='',subTone='',body=null,todos=null;
    if(kind==='user'){mark='>';text=fields.text?.preview||preview(entry);}
    else if(kind==='think'){mark='✻';text=fields.summary?.preview||fields.text?.preview||'';}
    else if(kind==='answer'){mark='⏺';body=fields.text?.preview||preview(entry);}
    else if(kind==='turn'){const t=tui.turnSummary(entry);mark='─';text=t.text;row.dataset.tone=t.tone;}
    else if(kind==='diag'){mark='!';text=(entry.title||'记录')+' · '+String(preview(entry)).split(/\r?\n/).find(line=>line.trim())?.slice(0,160);}
    else{
      const head=tui.toolHeader(entry,{cwd:getSession()?.cwd});
      if(tui.isTodoTool(entry)){text='Update Todos';todos=tui.todoItems(entry);}
      else{text=head.arg?`${head.name}(${head.arg})`:head.name;const out=tui.toolOutputSummary(entry);sub=out.text;subTone=out.tone;}
    }
    setText(row._mark,mark);setText(row._text,text);row._text.hidden=kind==='answer';
    if(todos){const sig=JSON.stringify(todos);if(row._subSig!==sig){row._subSig=sig;row._sub.replaceChildren(...todos.map(item=>{const line=make('div','cbt-todo',`${item.mark} ${item.text}`);line.dataset.state=item.state;return line;}));}row._sub.hidden=!todos.length;}
    else{if(row._subSig!==sub){row._subSig=sub;row._sub.replaceChildren();if(sub)row._sub.append(make('span','cbt-elbow','⎿'),make('span','cbt-sub-text',sub));}row._sub.hidden=!sub;row._sub.dataset.tone=subTone;}
    if(body!=null){
      const formatted=entry.status==='completed'&&!!renderProse;
      if(formatted){if(row._formattedSource!==body){row._body.innerHTML=renderProse(body);row._formattedSource=body;}}
      else{if(row._formattedSource!=null){row._body.replaceChildren();row._formattedSource=null;}setText(row._body,body);}
      row._body.classList.toggle('cb-markdown',formatted);row._body.hidden=!body;
    }else row._body.hidden=true;
    tuiDetail(row);
    if(nodes.size>MAX_ENTRIES){const removal=olderPage?list.lastElementChild:list.firstElementChild;if(removal!==row){nodes.delete(removal.dataset.entryId);removal.remove();more=true;if(olderPage)needsLatest=true;}}
  }
  function paint(entry,olderPage=false){
    if(tuiMode)return paintTui(entry,olderPage);
    if(entry.type==='reasoning'&&!entry.fields.summary?.length&&!entry.fields.text?.length)return;
    let row=nodes.get(entry.id);
    if(!row&&nodes.size>=MAX_ENTRIES&&!followBottom&&!olderPage){needsLatest=true;return;}
    if(!row){
      row=make('article','cb-entry');row.dataset.entryId=entry.id;row.dataset.ordinal=String(entry.ordinal);
      row._head=make('div','cb-entry-head');row._mark=make('span','cb-mark');row._title=make('span','cb-title');row._meta=make('span','cb-meta');row._head.append(row._mark,row._title,row._meta);
      row._command=make('pre','cb-command');row._body=make('div','cb-output');row._body.tabIndex=0;
      row._error=make('pre','cb-inline-error');
      row._details=make('details','cb-tool');row._summary=make('summary');row._summary.append(row._head);row._details.append(row._summary,row._command,row._body,row._error);
      row._full=button('查看完整内容',()=>openDetail(row._entry),'cb-full');row._length=make('span','cb-length');row._footer=make('div','cb-output-footer');row._footer.append(row._length,row._full);row._details.append(row._footer);row.append(row._details);
      row._details.open=['running','inProgress','failed'].includes(entry.status)||entry.exitCode>0||['agentMessage','userMessage','diagnostic'].includes(entry.type);
      nodes.set(entry.id,row);
      const next=[...list.children].find(node=>Number(node.dataset.ordinal)>entry.ordinal);list.insertBefore(row,next||null);
    }
    const last=row._entry;row._entry=entry;row.dataset.type=entry.type;row.dataset.status=entry.status;row.dataset.level=entry.level||'';
    const isError=entry.status==='failed'||entry.exitCode>0||entry.level==='error'||!!entry.fields.error;
    row.classList.toggle('cb-failed',isError);row.classList.toggle('cb-prose',['agentMessage','userMessage'].includes(entry.type));
    if(isError&&!(last?.status==='failed'||last?.exitCode>0||last?.level==='error'||last?.fields.error))row._details.open=true;
    setText(row._mark,entry.type==='userMessage'?'›':entry.type==='agentMessage'?'✳':isError?'×':entry.type==='diagnostic'?'·':['running','inProgress'].includes(entry.status)?'•':entry.type==='turn'?'—':'✓');
    let title=entry.title;
    if(entry.type==='agentMessage')title=entry.phase==='final_answer'?provider+' · 回答':provider;
    if(entry.type==='commandExecution'&&entry.fields.command?.preview)title='$ '+entry.fields.command.preview.split(/\r?\n/)[0].slice(0,140);
    setText(row._title,title);
    const prose=['agentMessage','userMessage'].includes(entry.type);
    const duration=Number(entry.durationMs);setText(row._meta,[entry.historical?'历史':null,entry.type==='userMessage'||(prose&&entry.status==='completed')?null:rowStatus(entry),duration>0?(duration/1000).toFixed(1)+'s':null].filter(Boolean).join(' · '));
    const command=entry.fields.command;row._command.hidden=!command||(entry.type==='commandExecution'&&command.preview.length<=140&&!command.preview.includes('\n'));setText(row._command,command?'$ '+command.preview:'');
    const errorText=entry.fields.error?.preview||(isError&&entry.type==='diagnostic'?entry.fields.details?.preview:'')||'';
    const text=preview(entry);const bodyText=text===errorText?'':text;
    const formatted=entry.type==='agentMessage'&&entry.status==='completed'&&!!renderProse;
    if(formatted){if(row._formattedSource!==bodyText){row._body.innerHTML=renderProse(bodyText);row._formattedSource=bodyText;}}
    else{if(row._formattedSource!=null){row._body.replaceChildren();row._formattedSource=null;}setText(row._body,bodyText);}
    row._body.classList.toggle('cb-markdown',formatted);row._body.hidden=!bodyText;
    if(followBottom&&row._details.open&&!prose)row._body.scrollTop=row._body.scrollHeight;
    setText(row._error,errorText);row._error.hidden=!errorText;
    const length=Object.values(entry.fields||{}).reduce((sum,field)=>sum+field.length,0);
    const cut=Object.values(entry.fields||{}).some(field=>field.length>field.preview.length);
    const showFull=length&&(!prose||cut);
    setText(row._length,cut?'显示末尾预览 · 原文 '+length.toLocaleString()+' 字符':'');row._full.hidden=!showFull;row._footer.hidden=!showFull;
    row._full.textContent=cut?'查看完整原文 ↗':'原始内容 ↗';
    if(nodes.size>MAX_ENTRIES){const removal=olderPage?list.lastElementChild:list.firstElementChild;if(removal!==row){nodes.delete(removal.dataset.entryId);removal.remove();more=true;if(olderPage)needsLatest=true;}}
  }
  function rawChunk(chunk,prepend=false){const row=make('section','cb-raw-chunk');row.dataset.seq=String(chunk.seq);row.append(make('div','cb-raw-source',`${new Date(chunk.stamp).toLocaleTimeString()} · ${chunk.id} / ${chunk.field} / v${chunk.generation}`),make('pre','cb-raw-text',chunk.text));if(prepend)rawList.prepend(row);else rawList.append(row);while(rawList.childElementCount>60){(prepend?rawList.lastElementChild:rawList.firstElementChild).remove();more=true;}rawFirst=Number(rawList.firstElementChild?.dataset.seq)||null;rawLast=Number(rawList.lastElementChild?.dataset.seq)||null;}
  function renderPage(page,{old=false,reset=false}={}){
    paintCount++;const point=anchor();loading.hidden=true;loading.classList.remove('cb-error');
    if(reset){nodes.clear();list.replaceChildren();rawList.replaceChildren();rawFirst=rawLast=null;first=null;needsLatest=false;runningType='';}
    if(mode==='raw'){
      for(const chunk of old?[...(page.chunks||[])].reverse():page.chunks||[])if(!rawList.querySelector(`[data-seq="${chunk.seq}"]`)){
        if(!old&&!followBottom&&rawList.childElementCount>=60){needsLatest=true;break;}
        if(old&&rawList.childElementCount>=60)needsLatest=true;
        rawChunk(chunk,old);
      }
    }else for(const entry of page.entries||[])paint(entry,old);
    if(!old)revision=page.revision;
    first=Number(list.firstElementChild?.dataset.ordinal)||null;historyMore=page.historyMore;
    more=old?page.more:more||page.more;
    older.hidden=!(more||historyMore||(mode==='raw'&&rawFirst>1));empty.hidden=!!(list.childElementCount||rawList.childElementCount);empty.querySelector('p').textContent=page.capture||'在下方输入任务，执行过程与输出会在这里展开。';
    if(!followBottom&&!old)unread++;preserve(point);updateStatus();
  }
  async function refresh(reset=false){
    pendingReset ||= reset;
    if(dead||!visible||!root.isConnected||mode==='legacy'||doc.hidden){dirty=true;return;}
    if(mode==='raw'&&needsLatest&&!followBottom&&!pendingReset){dirty=true;return;}
    if(busy){dirty=true;return;}busy=true;dirty=false;
    reset=pendingReset;pendingReset=false;
    const requestedEpoch=modeEpoch;
    const incremental=mode==='raw'?rawLast!=null&&!reset:revision!=null&&!reset;
    try{
      const page=await request(mode==='raw'?{mode:'raw',...(rawLast&&!reset?{after:rawLast}:{})}:{...(revision!=null&&!reset?{since:revision}:{}),limit:40});
      if(dead||requestedEpoch!==modeEpoch||!visible||doc.hidden){dirty=true;pendingReset ||= reset;return;}
      if(page.unsupported){unsupported=true;exportButton.disabled=true;compatibility.hidden=false;compatibility.textContent='后台待升级';compatibility.title=page.message;error(channelSession?channelMessage(page.message):page.message);if(!channelSession)changeView('legacy');return;}
      if(unsupported){unsupported=false;exportButton.disabled=exporting;compatibility.hidden=true;toolbar.title='';}
      if(page.compatibility){compatibility.hidden=false;compatibility.textContent='历史兼容视图';compatibility.title=page.capture;}
      else compatibility.hidden=true;
      renderPage(page,{reset:reset||page.reset});
      // Only catch up a bounded page when an event or user action found more
      // changes. There is no interval polling when the source is idle.
      if(page.more&&incremental&&!needsLatest)dirty=true;
    }catch(err){if(!dead)error(channelSession?channelMessage(err.message):err.message+'；可切换“原终端”查看兼容输出。');}
    finally{busy=false;if(dirty)schedule();}
  }
  function schedule(){dirty=true;if(dead||timer||!visible||!root.isConnected||mode==='legacy'||doc.hidden)return;timer=setTimeout(()=>{timer=null;void refresh();},80);}
  async function loadOlder(){if(busy)return;busy=true;older.disabled=true;followBottom=false;followUi();const requestedEpoch=modeEpoch;try{const page=await request(mode==='raw'?{mode:'raw',before:rawFirst}:{before:first,history:true,limit:40});if(!dead&&requestedEpoch===modeEpoch)renderPage(page,{old:true});}catch(err){error(err.message);}finally{busy=false;older.disabled=false;if(dirty)schedule();}}
  function followLatest(){followBottom=true;unread=0;followUi();if(needsLatest){needsLatest=false;revision=null;void refresh(true);}else pin();}
  function changeView(next){mode=next;modeEpoch++;pendingReset=true;onModeChange(next);root.dataset.view=mode;readable.setAttribute('aria-pressed',String(next==='readable'));raw.setAttribute('aria-pressed',String(next==='raw'));legacy.setAttribute('aria-pressed',String(next==='legacy'));host?.classList.toggle('codex-backstage-legacy',next==='legacy');list.hidden=next!=='readable';rawList.hidden=next!=='raw';area.hidden=next==='legacy';status.hidden=next==='legacy';appearance.hidden=next!=='readable';older.hidden=true;
    if(next!=='legacy'){revision=null;rawFirst=rawLast=null;more=false;followBottom=true;unread=0;void refresh(true);}else{loading.hidden=!unsupported;toolbar.title=unsupported?loading.textContent:'';}
    syncOwnInput();updateStatus(); }
  function updateStatus(){
    if(dead)return;
    const value=backstageStatus(getSession());
    const health = value.animated ? require('./hub-feedback-health').healthText() : '';
    if (health) value.detail = `${health} · ${value.detail}`;
    const animate=value.animated&&visible&&!doc.hidden;
    heading.dataset.state=value.state;heading.dataset.animated=String(animate);
    setText(liveLabel,`${value.provider} · ${value.title}`);setText(elapsed,value.elapsed);
    heading.title=value.detail+' 动态标记表示任务或请求尚未结束，不代表服务端持续返回心跳。';
    setText(indicator,value.animated?'':({completed:'✓',interrupted:'■',failed:'×',waiting:'?',unknown:'!'}[value.state]||'·'));
    status.dataset.state=value.state;setText(stateText,value.title);
    // 方案 E：底栏写 token / 上下文 / 模型（会话上已有的读数）；完整说明放悬停。
    const footer=tuiMode&&mode==='readable'?tui.footerText(getSession()):'';
    setText(stateDetail,footer||value.detail);stateDetail.title=value.detail;
    if(!inputRow.hidden&&visible)coverComposer();
    if(inputRow.hidden&&!sendNote.hidden)sendNote.hidden=true;
    const showWorking=tuiMode&&mode==='readable'&&value.animated&&!dead;
    working.hidden=!showWorking;
    if(showWorking){spinTick++;setText(working,tui.workingLine({elapsed:value.elapsed,thinking:runningType==='reasoning',session:getSession(),tick:spinTick}));if(followBottom&&visible)pin();}
    setText(emptyTitle,value.engaged?value.title:'让想法开始运行');
    setText(emptyDetail,value.engaged?value.detail:'在下方输入任务，执行过程与输出会在这里展开。');emptyInput.hidden=value.engaged;
    host?.classList.toggle('cb-native-engaged',value.engaged);
    // This clock renders existing evidence only: no polling, history reload,
    // xterm writes or runtime mutation. Stop it when hidden or settled.
    if(!animate){clearTimeout(statusTimer);statusTimer=null;}
    else if(!statusTimer)statusTimer=setTimeout(()=>{statusTimer=null;updateStatus();},1000);
  }
  async function exportOriginal(){if(exporting||unsupported)return;exporting=true;exportButton.disabled=true;try{const result=await ipcRenderer.invoke('codex:backstage-export',{sessionId});if(!result?.ok)throw Error(result?.message||'导出失败');}catch(err){error(err.message);}finally{exporting=false;exportButton.disabled=unsupported;}}
  async function openDetail(entry){
    if(detailDialog)detailDialog.close();
    const dialog=make('dialog','cb-detail-dialog');detailDialog=dialog;
    const head=make('header');head.append(make('strong','',entry.title+' · 原始内容'),button('关闭',()=>dialog.close()));
    const content=make('div','cb-detail-content');const nav=make('footer');const notice=make('span','','每页最多 128 Ki 字符；可逐页查看或导出全部原始记录。');const prev=button('上一页',()=>load({before:pageFirst}));const next=button('下一页',()=>load({after:pageLast}));nav.append(notice,prev,next);dialog.append(head,content,nav);doc.body.append(dialog);
    let pageFirst=0,pageLast=0;const expected=entry.id;
    async function load(cursor={after:0}){prev.disabled=next.disabled=true;try{const page=await request({mode:'detail',id:expected,...cursor});if(!dialog.isConnected)return;content.replaceChildren();for(const chunk of page.chunks||[]){const block=make('section');block.append(make('div','cb-raw-source',`${chunk.field} / v${chunk.generation}`),make('pre','cb-raw-text',chunk.text));content.append(block);}if(!page.chunks?.length)content.textContent='该步骤没有原始文本。';pageFirst=page.first;pageLast=page.last;prev.disabled=cursor.after===0||!page.chunks?.length;next.disabled=cursor.before!=null?!page.chunks?.length:!page.more;content.scrollTop=0;}catch(err){content.textContent='读取原文失败：'+err.message;}}
    dialog.addEventListener('close',()=>{dialog.remove();if(detailDialog===dialog)detailDialog=null;},{once:true});dialog.showModal();await load();
  }
  function visibility(){updateStatus();if(!doc.hidden&&visible&&dirty)schedule();}
  doc.addEventListener('visibilitychange',visibility);
  changeView('readable');ready=true;
  return {
    root,
    mount(target){host=target;target.classList.add('codex-backstage-enabled');target.classList.toggle('codex-backstage-legacy',mode==='legacy');target.append(root);onModeChange(mode);syncOwnInput();},
    setVisible(value,{force=false}={}){const was=visible;visible=!!value;root.hidden=!visible;syncOwnInput();updateStatus();
      // 刚切进后台：焦点还在已隐身的卡片输入框里时，挪到后台输入框，免得打字打进看不见的框。
      if(visible&&!was&&!inputRow.hidden){const active=doc.activeElement;if(!active||active===doc.body||active.closest?.('.floating-input-bar'))inputBox.focus?.();}if(!visible){clearTimeout(timer);timer=null;return;}viewport.scrollTop=scrollTop;if(force)followLatest();if(dirty||revision==null)schedule();},
    focusInput(){if(!inputRow.hidden)inputBox.focus?.();},
    notify(event){if(event?.error)error(event.error);schedule();updateStatus();},
    // 记录来源换了（Claude 换号分叉出新的原生会话 = 新的一份记录库）：旧游标对不上，下次从最新一页重读。
    resetSource(){if(dead)return;revision=null;rawFirst=rawLast=null;more=false;needsLatest=false;pendingReset=true;schedule();},
    updateStatus,
    setChannel(ch={}){
      const pty=ch.channel==='pty'||ch.channel==='pty-attached';
      // U1：结构化时顶部不再有「在终端里接管」（真实终端只从「⋯」进）；在真实终端里时这里是「回到卡片」（交回结构化）。
      // 只有「排队中 · 终端这一轮结束后发送」时顶栏多一个「打断并立即发送」。
      const label=onTakeover&&pty&&ch.takeoverTo==='send-now'?String(ch.takeoverLabel||''):'';channelTo=label?'send-now':'';
      takeoverButton.hidden=!label;if(takeoverButton.textContent!==label)takeoverButton.textContent=label;
      takeoverButton.disabled=!!ch.pending;takeoverButton.dataset.to=channelTo;
      takeoverButton.title=label?'打断终端里正在进行的这一轮，立即发出卡片里排队的话':'';
      ptyChannel=pty;
      const structured=!!ch.channel&&!pty;
      topBack.hidden=!(!!ch.channel&&onBackToCard);topBack.title=pty?'回到卡片（真实终端保持开着，不打断）':'回到卡片（同一份记录，不交接）';moreWrap.hidden=!(!!ch.channel&&typeof terminalItems==='function'&&typeof onTerminal==='function');if(moreWrap.hidden)closeMore();
      root.dataset.channel=ch.channel?(pty?'pty':'structured'):'';channelSession=!!ch.channel&&!!onTakeover;legacy.hidden=channelSession;
      if(channelSession&&!pty&&mode==='legacy'&&!channelForcedLegacy)changeView('readable');
      channelLabel.hidden=!pty;if(pty&&channelLabel.textContent!==(ch.text||'真实终端已打开'))channelLabel.textContent=ch.text||'真实终端已打开';
      if(pty&&mode!=='legacy'){channelPriorMode=mode;channelForcedLegacy=true;changeView('legacy');}
      else if(!pty&&channelForcedLegacy&&ch.channel==='structured'&&!ch.busy){channelForcedLegacy=false;changeView(channelPriorMode);}
      syncOwnInput();
    },
    stats(){return{readCount,paintCount,entries:nodes.size,mode,visible,followBottom,revision};},
    dispose(){dead=true;visible=false;host?.parentElement?.classList?.remove('cb-tui-own-input');clearTimeout(timer);clearTimeout(statusTimer);cancelAnimationFrame(resizeFrame);ro.disconnect();doc.removeEventListener('visibilitychange',visibility);detailDialog?.close();root.remove();host?.classList.remove('codex-backstage-enabled','codex-backstage-legacy','cb-native-engaged');},
  };
}

module.exports={createCodexBackstage,MAX_ENTRIES};
