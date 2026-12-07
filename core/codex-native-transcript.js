'use strict';
const {displayUserText,hubAttachedFields}=require('./synthetic-user-filter');
const {TERMINAL,BACKEND}=require('./codex-native-runtime');
// Live native turns stamp each tool item as it starts and completes. The
// model was working for the rest of the turn. An ACP tool can be announced
// while the model still streams its arguments; it runs from in_progress.
const MODEL_ITEMS=new Set(['userMessage','agentMessage','reasoning','acpPlan','plan']);
function nativeGeneration(turn,items,ts,tsEnd) {
  if(turn.hubGeneration)return turn.hubGeneration;
  const output=turn.hubUsage?.output_tokens;
  if(!TERMINAL.has(turn.status) || !Number.isFinite(ts) || !Number.isFinite(tsEnd) || !Number.isSafeInteger(output))return null;
  const tools=items.filter(i=>!MODEL_ITEMS.has(i.type)).map(i=>[i.hubRunningAt ?? i.hubStartedAt,i.hubCompletedAt ?? tsEnd]);
  if(tools.some(([start])=>!Number.isFinite(start)))return null;
  return {outputTokens:output,activeMs:tsEnd-ts-require('./turn-speed-metrics').coveredMs(tools,ts,tsEnd),
    calls:null,method:'minus-tools'};
}

// 本轮计划步骤统一成 [{content,status}]（差距清单 #10）：Codex 来自 turn/plan/updated，ACP 来自最后一条 plan 更新。
// 状态统一成 pending / in_progress / completed，卡片待办进度三家共用一种读法。
const PLAN_STATUS={inProgress:'in_progress',in_progress:'in_progress',pending:'pending',completed:'completed'};
function planEntriesOf(turn,items) {
  let entries=null;
  if(Array.isArray(turn.hubPlan?.steps))entries=turn.hubPlan.steps.map(s=>({content:s.step,status:PLAN_STATUS[s.status] || s.status}));
  else {
    const plan=items.findLast?.(i=>i.type==='acpPlan' && Array.isArray(i.entries));
    if(plan)entries=plan.entries.slice(0,100).map(e=>({content:String(e?.content ?? '').slice(0,500),status:PLAN_STATUS[e?.status] || String(e?.status ?? '')}));
  }
  return entries ? {planEntries:entries,...(turn.hubPlan?.explanation ? {planExplanation:turn.hubPlan.explanation} : {})} : {};
}

// Content presentation never changes execution state. IDs come from the same
// native thread/turn/items used for live delivery and survive renderer reload.
function nativeTranscriptTurns(threadId, turns) {
  const cards=[];
  for(const turn of turns) {
    const ts=turn.startedAt ? turn.startedAt*1000 : turn.hubStartedAt || null;
    const tsEnd=turn.completedAt ? turn.completedAt*1000 : turn.hubCompletedAt || ts;
    const items=turn.items || [];
    for(const [itemOrder,item] of items.entries()) {
      if(item.type!=='userMessage')continue;
      const attachments=(item.content || []).filter(i=>['image','localImage'].includes(i.type))
        .map(i=>({type:'image',path:i.path || null,url:i.url || null}));
      const raw=(item.content || []).filter(i=>i.type==='text').map(i=>i.text).join('\n');
      const text=displayUserText(raw) || (!raw.trim() && attachments.length ? '[图片]' : '');
      if(text)cards.push({id:threadId+':'+item.id,role:'user',text,ts,source:BACKEND,clientSubmissionId:item.clientId,
        displayTurnKey:threadId+':'+turn.id,itemOrder,attachments,...hubAttachedFields(raw)});
    }
    const messages=items.filter(i=>i.type==='agentMessage');
    let clientSubmissionId=null;
    const ownerByItem=new Map();
    const orderByItem=new Map();
    const displayMessages=[];
    items.forEach((i,itemOrder)=>{
      if(i.type==='userMessage')clientSubmissionId=i.clientId || null;
      ownerByItem.set(i.id,clientSubmissionId);
      orderByItem.set(i.id,itemOrder);
      if(i.type==='reasoning') {
        const text=[...(i.summary || []),...(i.content || [])].map(x=>typeof x==='string'?x:x.text || '').filter(Boolean).join('\n\n');
        if(text)displayMessages.push({id:threadId+':'+turn.id+':'+i.id,
          itemId:i.id,providerTurnId:turn.id,clientSubmissionId,itemOrder,
          phase:'commentary',fromThinking:true,text,ts:i.hubStartedAt || ts});
      }
      if(i.type==='agentMessage')displayMessages.push({id:threadId+':'+turn.id+':'+i.id,
        itemId:i.id,providerTurnId:turn.id,clientSubmissionId,itemOrder,
        phase:i.phase || 'message',text:i.text || '',
        ts:i.hubStartedAt || ts,tsEnd:i.hubCompletedAt || tsEnd});
    });
    const finals=messages.filter(i=>i.phase==='final_answer' || !i.phase);
    const text=(TERMINAL.has(turn.status) && finals.length ? finals : messages).map(i=>i.text || '').join('\n\n');
    const tools=items.filter(i=>!['userMessage','agentMessage','reasoning'].includes(i.type)).map(i=>{
      const itemStart = Number.isFinite(i.hubRunningAt) ? i.hubRunningAt : (Number.isFinite(i.hubStartedAt) ? i.hubStartedAt : ts);
      const itemEnd = Number.isFinite(i.hubCompletedAt) ? i.hubCompletedAt : (i.status === 'completed' ? tsEnd : undefined);
      const computedDuration = i.durationMs ?? (Number.isFinite(i.hubRunningAt ?? i.hubStartedAt) && Number.isFinite(i.hubCompletedAt) && i.hubCompletedAt >= (i.hubRunningAt ?? i.hubStartedAt)
        ? i.hubCompletedAt - (i.hubRunningAt ?? i.hubStartedAt) : null);
      const planText = i.type === 'acpPlan' && Array.isArray(i.entries) && i.entries.length
        ? i.entries.slice(0, 100).map(e => `${e?.status === 'completed' ? '✓' : (e?.status === 'in_progress' || e?.status === 'inProgress') ? '▶' : '○'} ${String(e?.content ?? '').slice(0, 500)}`).join('\n')
        : null;
      return {
        id:i.id,callId:i.id,name:i.type,itemOrder:orderByItem.get(i.id),input:i,
        output:i.aggregatedOutput ?? i.result ?? i.error ?? (i.type==='plan' && typeof i.text==='string' ? i.text : planText),
        exitCode:i.exitCode ?? null,durationMs:computedDuration,isError:i.isError === true || !!i.error,
        clientSubmissionId:ownerByItem.get(i.id),
        status:(!i.status || i.status==='inProgress') ? (TERMINAL.has(turn.status)?'unknown':'running') : i.status,
        startedAt:itemStart,...(itemEnd !== undefined ? {completedAt:itemEnd} : {}),
      };
    });
    const thinking=displayMessages.filter(m=>m.fromThinking).map(m=>m.text).join('\n');
    if(text || tools.length || thinking || TERMINAL.has(turn.status))cards.push({id:threadId+':'+turn.id+':assistant',
      role:'assistant',kind:'codex',text,ts,tsEnd,thinking,toolCalls:tools,source:BACKEND,displayMessages,
      stopReason:turn.status,nativeOutcome:TERMINAL.has(turn.status)?turn.status:null,
      displayTurnKey:threadId+':'+turn.id,
      providerTurnId:turn.id,
      ...(!TERMINAL.has(turn.status) && turn.hubLiveStream ? { liveStream: turn.hubLiveStream } : {}),
      ...(turn.hubUsage ? { usage: turn.hubUsage } : {}),
      ...planEntriesOf(turn,items),
      ...(turn.hubDiff ? { turnDiff: turn.hubDiff } : {}),
      generation:nativeGeneration(turn,items,ts,tsEnd),
      speedTier: turn.hubSpeedTier,
      durationMs:ts && tsEnd ? tsEnd-ts : undefined});
  }
  return cards.map(require('./turn-speed-metrics').withTurnSpeed);
}
module.exports={nativeTranscriptTurns};
