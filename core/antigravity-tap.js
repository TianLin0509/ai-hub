'use strict';
const fs=require('fs');
const path=require('path');
const {EventEmitter}=require('events');
const {UUID,isAntigravity}=require('./antigravity-config');
const {parseAntigravityTranscriptToTurns,hash,releaseIncremental}=require('./antigravity-transcript-parser');
const STOP_FLUSH_GRACE_MS=20000;
const EVENTS=['turn-complete','progress-update','turn-started','turn-aborted','turn-error','session-bound','prompt-submitted','background-work-changed','context-window-observed'];
class AntigravityTap extends EventEmitter {
  constructor(){super();this._bound=new Map();}
  hasSession(id){return this._bound.has(id);}
  registerSession(id,ctx){
    this.unregisterSession(id);
    if(!ctx.antigravityEventsFile)throw Error('Antigravity 原生事件路径缺失');
    const s={...ctx,id,offset:0,turns:[],lastText:null,lastTokens:null,lastContextUsed:null,lastContextMax:null,lastModelId:null,lastProgressKey:null,active:false,lastStop:null,error:null};
    // 登记总是紧跟新建会话（新拉起的 agy 进程），事件文件里已有的行都是上一个进程留下的历史。
    // 历史只静默重放、认清最后绑定的是哪段对话，不再逐条播报开工/答完、不重写回执。以前每条历史 Stop
    // 都重写一次回执并整份重新解析记录，一次登记解析上百遍，主进程卡 4–11 秒（2026-12-03 生产卡顿现场）。
    let historyBytes=0;try{historyBytes=fs.statSync(s.antigravityEventsFile).size;}catch{}
    Object.assign(s,{historyBytes,replaying:true,boundChatId:ctx.geminiChatId||null,boundTranscriptPath:ctx.transcriptPath||null});
    this._bound.set(id,s);
    s.timer=setInterval(()=>this._poll(s),400);s.timer.unref?.();this._poll(s);
  }
  // 历史重放完：只解析一次记录；旧用户消息不当新提问；最后绑定的对话和登记时不同就补一次 session-bound。
  _endReplay(s){
    s.replaying=false;
    Object.assign(s,{active:false,pendingStop:null,backgroundJob:null,lastText:null});
    // 解析出错也要把「最后一条用户消息」记上，免得下一轮把旧提问当新提问播出去（审查 #2）。
    try{this._read(s);}finally{s.lastUser=s.turns.filter(t=>t.role==='user').at(-1)?.id;}
    if(s.geminiChatId && (s.geminiChatId!==s.boundChatId || s.transcriptPath!==s.boundTranscriptPath))
      this.emit('session-bound',{hubSessionId:s.id,kind:'gemini',geminiChatId:s.geminiChatId,
        geminiProjectHash:'antigravity',geminiProjectRoot:s.cwd,sessionPath:s.transcriptPath,transcriptPath:s.transcriptPath});
  }
  unregisterSession(id){const s=this._bound.get(id);if(s){clearInterval(s.timer);releaseIncremental(s.transcriptPath);}this._bound.delete(id);}
  notePrompt(id){const s=this._bound.get(id);if(s)s.lastText=null;}
  _receiptPath(s){return path.join(path.dirname(s.antigravityEventsFile),'native-'+s.geminiChatId+'.json');}
  _read(s){
    if(!s.transcriptPath)return;
    const files=[path.join(path.dirname(s.transcriptPath),'transcript.jsonl'),path.join(path.dirname(s.transcriptPath),'transcript_full.jsonl'),this._receiptPath(s)];
    const signature=files.map(f=>{try{const st=fs.statSync(f);return `${st.size}:${st.mtimeMs}`;}catch(e){if(e.code==='ENOENT')return 'missing';throw e;}}).join('|');
    if(signature===s.signature)return;
    s.turns=parseAntigravityTranscriptToTurns(s.transcriptPath,{rawSteps:true,incremental:true,expectedSessionId:s.geminiChatId,receiptsFile:this._receiptPath(s)});s.signature=signature;
    this._observeMetrics(s);
  }
  _observeMetrics(s){
    const latest=[...s.turns].reverse().find(t=>t.role==='assistant'&&t.usage);
    if(!latest||!latest.usage)return;
    const u=latest.usage;
    const contextUsed=Number(u.context_tokens)||0;
    const contextMax=Number(u.context_window)||0;
    const modelId=latest.model||s.lastModelId||null;
    s.lastTokens={
      input:Number(u.input_tokens)||0,
      cached:Number(u.cache_read_input_tokens)||0,
      output:Number(u.output_tokens)||0,
      total:contextUsed+(Number(u.output_tokens)||0),
      contextUsed,
      contextMax,
      model:modelId,
    };
    if(modelId)s.lastModelId=modelId;
    if(contextUsed>0&&contextMax>0&&(s.lastContextUsed!==contextUsed||s.lastContextMax!==contextMax)){
      s.lastContextUsed=contextUsed;
      s.lastContextMax=contextMax;
      this.emit('context-window-observed',{
        hubSessionId:s.id,
        kind:'gemini',
        contextUsed,
        contextEffectiveMax:contextMax,
        contextPct:Math.min(100,Math.round((contextUsed/contextMax)*1000)/10),
        modelId,
        observedAt:Date.now(),
      });
    }
  }
  _fail(s,error){
    if(s.error===error.message)return;
    s.error=error.message;console.warn('[antigravity-tap]',s.id,error.message);
    this.emit('turn-error',{hubSessionId:s.id,kind:'gemini',error:error.message,message:error.message,source:'antigravity-cli'});
  }
  _poll(s){
    try{
      if(fs.existsSync(s.antigravityEventsFile) && fs.statSync(s.antigravityEventsFile).size!==s.bytes){
        const raw=fs.readFileSync(s.antigravityEventsFile,'utf8');
        if(raw.length<s.offset)throw Error('Antigravity 事件记录意外被截断');
        if(!s.offset)s.bytes=0;
        const end=raw.lastIndexOf('\n')+1;
        // Advance past each line before handling it: one bad line must not make
        // the next poll replay the lines before it (a second turn-started).
        while(s.offset<end){
          const next=raw.indexOf('\n',s.offset)+1,line=raw.slice(s.offset,next-1);
          const lineStart=s.bytes||0;
          s.offset=next;s.bytes=lineStart+Buffer.byteLength(line,'utf8')+1;
          if(!line.trim())continue;
          // 起点在登记时文件末尾之前的行（含旧进程写了一半、登记后才补完的那行）都算历史（审查 #3）。
          const history=lineStart<(s.historyBytes||0);
          // 历史读完、遇到新进程的第一行：先收尾重放，再照常处理，免得收尾时把新回合的状态清掉（审查 #1）。
          if(s.replaying && !history)this._endReplay(s);
          try{if(history)this._replayEvent(s,JSON.parse(line));else this._event(s,JSON.parse(line));}
          catch(error){if(history)console.warn('[antigravity-tap]',s.id,'history line skipped:',error.message);else this._fail(s,error);}
        }
      }
      if(s.replaying)this._endReplay(s);
      this._read(s);
      this._observeUser(s);
      if(s.pendingStop)this._finishStop(s);
      if(s.active){
        const lastUser=s.turns.findLastIndex(t=>t.role==='user');
        const recentSteps=s.turns.slice(lastUser+1).filter(t=>t.role==='assistant');
        const recent=recentSteps.filter(t=>t.text).at(-1);
        const text=recent?.text||'';
        const thinking=recentSteps.filter(t=>t.thinking).at(-1)?.thinking||'';
        const toolCount=recentSteps.reduce((n,t)=>n+(t.toolCalls?.length||0),0);
        const progressKey=`${recent?.id||''}:${text.length}:${thinking.length}:${toolCount}`;
        if(progressKey!==s.lastProgressKey){
          s.lastProgressKey=progressKey;
          this.emit('progress-update',{hubSessionId:s.id,kind:'gemini',source:'antigravity-cli',text,toolCount,at:recent?.ts||recentSteps.at(-1)?.ts||Date.now()});
        }
      }
      s.error=null;
    }catch(error){this._fail(s,error);}
  }
  _observeUser(s){
    const u=s.turns.filter(t=>t.role==='user').at(-1);
    if(u&&u.id!==s.lastUser){s.lastUser=u.id;this.emit('prompt-submitted',{hubSessionId:s.id,kind:'gemini',text:u.text,
      ...(u.rawUserText?{rawText:u.rawUserText}:{}),
      transcriptPath:s.transcriptPath,submittedAt:u.ts||Date.now(),signalSource:'antigravity_user_message'});}
  }
  // 历史行：只跟随对话切换，不读记录、不发事件。
  _replayEvent(s,e){
    this._checkIdentity(s,e);
    if(s.geminiChatId && s.geminiChatId!==e.conversationId){releaseIncremental(s.transcriptPath);Object.assign(s,{turns:[],signature:null,transcriptPath:null,lastTokens:null,lastContextUsed:null,lastContextMax:null,lastModelId:null,lastProgressKey:null});}
    s.geminiChatId=e.conversationId;
    if(e.transcriptPath){if(s.transcriptPath&&s.transcriptPath!==e.transcriptPath)releaseIncremental(s.transcriptPath);s.transcriptPath=e.transcriptPath;}
  }
  _checkIdentity(s,e){
    if(e.hubSessionId!==s.id||!UUID.test(e.conversationId||''))throw Error('Antigravity 事件身份无效');
    if(e.transcriptPath && !new RegExp('[\\\\/]brain[\\\\/]'+e.conversationId+'[\\\\/]','i').test(e.transcriptPath))throw Error('Antigravity 转录路径身份无效');
  }
  _event(s,e){
    this._checkIdentity(s,e);
    // The hook env is private to this PTY, so another conversation id means the
    // user switched conversations inside agy (/new, /resume). Follow it, like
    // Codex /new rebinding, instead of rejecting every later event forever.
    if(s.geminiChatId && s.geminiChatId!==e.conversationId){
      console.log('[antigravity-tap]',s.id,'conversation switched',s.geminiChatId,'->',e.conversationId);
      this._backgroundDone(s,{ts:e.observedAt}); // 换了对话：上一段「等后台」随之结束
      releaseIncremental(s.transcriptPath); // 换了对话：旧记录的增量缓存随之释放（审查 #2）
      Object.assign(s,{turns:[],signature:null,lastUser:null,lastText:null,lastTokens:null,lastContextUsed:null,lastContextMax:null,lastModelId:null,lastProgressKey:null,active:false,pendingStop:null,transcriptPath:null,backgroundJob:null});
    }
    const fresh=!s.geminiChatId||s.geminiChatId!==e.conversationId||s.transcriptPath!==e.transcriptPath;
    s.geminiChatId=e.conversationId;
    if(e.transcriptPath){if(s.transcriptPath&&s.transcriptPath!==e.transcriptPath)releaseIncremental(s.transcriptPath);s.transcriptPath=e.transcriptPath;}
    if(fresh)this.emit('session-bound',{hubSessionId:s.id,kind:'gemini',geminiChatId:s.geminiChatId,
      geminiProjectHash:'antigravity',geminiProjectRoot:s.cwd,sessionPath:s.transcriptPath,transcriptPath:s.transcriptPath});
    // Read native content before publishing lifecycle so collectors see this turn.
    this._read(s);
    if(e.observedAt < (s.registeredAt||0))return;
    const ev={hubSessionId:s.id,kind:'gemini',source:'antigravity-cli',signalSource:'antigravity_hook',startedAt:e.observedAt,transcriptPath:s.transcriptPath,ts:e.observedAt,modelId:e.modelName};
    if(e.event==='PreInvocation'){
      // 后台任务把会话叫醒、前台又开始干活：「等后台」结束（2026-12-01 方案 A）。
      this._backgroundDone(s,ev);
      if(!s.active){s.active=true;s.lastText=null;s.pendingStop=null;this.emit('turn-started',ev);}
      this._observeUser(s);
    }
    // 前台这一步正常答完、但还有非常驻后台任务（fullyIdle=false）：agy 会在它们结束后自己续跑。
    // 这一轮仍算在跑，只告诉界面「在等后台」，等 PreInvocation 或 fullyIdle=true 再收。
    if(e.event==='Stop' && e.fullyIdle===false && !e.error && !/^error$/i.test(e.terminationReason||'')
        && ['model_stop','NO_TOOL_CALL'].includes(e.terminationReason) && !s.backgroundJob){
      s.backgroundJob=`agy-bg:${e.executionNum??''}:${e.observedAt}`;
      this.emit('background-work-changed',{hubSessionId:s.id,kind:'gemini',phase:'started',jobId:s.backgroundJob,
        description:'',changedAt:e.observedAt,transcriptPath:s.transcriptPath,signalSource:'antigravity_hook_fully_idle'});
    }
    // 带报错的 Stop 一律是本轮终态（2026-12-02 生产实测：429 额度墙 71 次报错里 19 次 fullyIdle=false，
    // 以前只认 fullyIdle=true，这 19 次既不报失败也不收尾，卡片一直「工作中」、也触发不了换号续跑）。
    if(e.event==='Stop' && e.fullyIdle===false && (e.error||/^error$/i.test(e.terminationReason||''))){
      this._backgroundDone(s,ev);
      const key=`${e.executionNum}:${e.observedAt}`;if(s.lastStop===key)return;
      s.active=false;s.pendingStop=null;s.lastStop=key;
      const error=e.error||'Antigravity 执行失败';this.emit('turn-error',{...ev,error,message:error});return;
    }
    if(e.event==='Stop' && e.fullyIdle===true){
      this._backgroundDone(s,ev);
      const key=`${e.executionNum}:${e.observedAt}`;if(s.lastStop===key)return;s.active=false;
      if(e.error||/^error$/i.test(e.terminationReason||'')){s.lastStop=key;const error=e.error||'Antigravity 执行失败';this.emit('turn-error',{...ev,error,message:error});return;}
      // 1.3.3 emits NO_TOOL_CALL for a successful final response; newer hook
      // documentation calls the same normal completion model_stop.
      if(!['model_stop','NO_TOOL_CALL'].includes(e.terminationReason)){s.lastStop=key;this.emit('turn-aborted',{...ev,reason:e.terminationReason||'未收到正常结束原因'});return;}
      s.pendingStop={key,ev,observedAt:e.observedAt,since:Date.now()};
      this._finishStop(s);
    }
  }
  _backgroundDone(s,ev){
    if(!s.backgroundJob)return;
    const jobId=s.backgroundJob;s.backgroundJob=null;
    this.emit('background-work-changed',{hubSessionId:s.id,kind:'gemini',phase:'finished',jobId,
      changedAt:ev.ts||Date.now(),transcriptPath:s.transcriptPath,signalSource:'antigravity_hook_fully_idle'});
  }
  // Stop can arrive before agy flushes the final step to transcript.jsonl.
  // Wait for the text on later polls; only a long absence is a real failure.
  _finishStop(s){
    const p=s.pendingStop;if(!p)return;
    const lastUser=s.turns.findLastIndex(t=>t.role==='user');
    const latest=s.turns.slice(lastUser+1).filter(t=>t.role==='assistant').at(-1);
    // A tool hand-off/result is not the final answer. Stop may be ahead of
    // the last planner row on disk; wait rather than publishing the progress.
    const answer=latest?.text && !latest.toolCalls?.length ? latest : null;
    if(!answer){
      if(Date.now()-p.since<STOP_FLUSH_GRACE_MS)return;
      s.pendingStop=null;s.lastStop=p.key;
      const error='Antigravity 已停止，但最终正文没有写入原生记录';
      this.emit('turn-error',{...p.ev,error,message:error});return;
    }
    s.pendingStop=null;s.lastText=answer.text;
    // The receipt only upgrades the card label to final; failing to write it must
    // never swallow the completion that group chat and status are waiting for.
    const file=this._receiptPath(s),tmp=file+'.'+process.pid+'.tmp';
    try{
      let receipts={};try{receipts=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};}catch{receipts={};}
      receipts[answer.id]={ts:answer.ts,textHash:hash(answer.text),outcome:'completed',completedAt:p.observedAt};
      fs.writeFileSync(tmp,JSON.stringify(receipts),'utf8');fs.renameSync(tmp,file);
      this._read(s);
    }catch(error){console.warn('[antigravity-tap]',s.id,'completion receipt not written:',error.message);try{fs.rmSync(tmp,{force:true});}catch{}}
    s.lastStop=p.key;
    this.emit('turn-complete',{...p.ev,text:s.lastText||'',completedAt:p.observedAt});
  }
  getLastAssistantText(id){return this._bound.get(id)?.lastText||null;}
  getStreamingText(id){const s=this._bound.get(id);if(!s?.active)return null;
    const lastUser=s.turns.findLastIndex(t=>t.role==='user');
    const recent=s.turns.slice(lastUser+1).filter(t=>t.role==='assistant');
    const a=recent.filter(t=>t.text).at(-1);
    const thinking=recent.filter(t=>t.thinking).at(-1)?.thinking||'';
    const blocks=[];
    if(thinking&&!a?.text)blocks.push({type:'thinking',thinking});
    for(const step of recent){
      for(const tc of (step.toolCalls||[])){
        if(String(tc.id||'').endsWith('-result'))continue;
        blocks.push({type:'tool_use',id:tc.id,name:tc.name,input:tc.input});
      }
    }
    if(a?.text)blocks.push({type:'text',text:a.text});
    return blocks.length?blocks:null;}
  clearStreamingBuf(){}
  getLastTokens(id){return this._bound.get(id)?.lastTokens||null;}
  clearLastTokens(id){const s=this._bound.get(id);if(s)s.lastTokens=null;}
  async extractLatestGeminiTurn(id,since=0){const s=this._bound.get(id);if(!s)return null;this._read(s);const t=s.turns.filter(t=>t.role==='assistant'&&t.text&&(!since||t.ts>=since)).at(-1);return t?{text:t.text,source:'antigravity-cli'}:null;}
  getDebugSnapshot(){return [...this._bound.values()].map(s=>({hubSessionId:s.id,conversationId:s.geminiChatId,transcriptPath:s.transcriptPath,active:s.active,error:s.error}));}
}
// Existing Gemini transcripts stay readable; every new session uses the native agy adapter.
class GoogleCliTap extends EventEmitter {
  constructor(legacy){super();this.legacy=legacy;this.agy=new AntigravityTap();for(const b of [legacy,this.agy])for(const e of EVENTS)b.on(e,v=>this.emit(e,v));}
  get _bound(){return new Map([...this.legacy._bound,...this.agy._bound]);}
  get _pending(){return this.legacy._pending;}
  _for(id){return this.agy.hasSession(id)?this.agy:this.legacy;}
  registerSession(id,ctx){this.unregisterSession(id);(isAntigravity(ctx)?this.agy:this.legacy).registerSession(id,ctx);}
  unregisterSession(id){this.legacy.unregisterSession(id);this.agy.unregisterSession(id);}
  hasSession(id){return this.agy.hasSession(id)||this.legacy.hasSession(id);}
  getDebugSnapshot(){return {legacy:this.legacy.getDebugSnapshot(),antigravity:this.agy.getDebugSnapshot()};}
}
for(const method of ['notePrompt','getLastAssistantText','getStreamingText','clearStreamingBuf','getLastTokens','clearLastTokens','extractLatestGeminiTurn'])
  GoogleCliTap.prototype[method]=function(id,...args){return this._for(id)[method](id,...args);};
module.exports={AntigravityTap,GoogleCliTap};
