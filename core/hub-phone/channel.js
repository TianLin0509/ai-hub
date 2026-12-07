'use strict';
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {seal,open,credentials,invite}=require('./crypto');
// 手机协议 v2（App 1.1）：voice_message 识别后直接交给助理，转写只回传显示；hello 声明能力后才下发 profile；set_profile 切换助理模型。
// 旧 App 只认 text/voice/status/answer/image/transcript，未声明能力前不向它发送新类型。
const {SessionChat,SESSION_TYPES}=require('./session-chat');
const TYPES=['text','voice','voice_message','hello','set_profile','set_front_desk','speak','memo_update','podcast_get','voice_prepare','workbench_get','workbench_action','session_cards_get','video_chunk_get','video_cover_get','tasks_get','task_action','ack',...SESSION_TYPES];
// 本 Hub 能处理的手机消息能力，随 profile 下发；手机据此决定是否发 voice_prepare（老 Hub 不认会回「校验未通过」）。
// session_chat（App 2.1）：手机直接给会话发话、停止、按键，见 session-chat.js。
// tasks（App 3.0，2026-11-14）：任务清单与「就这样 / 恢复 / 按推荐」，口径与电脑助理页左栏一致，见 core/hub-assistant/front-client.js。
// answer_detail / quiet_notice / ack（App 3.1，2026-11-21）：长回复结论+展开全文、不响铃的提醒、手机收到回执（用于到达率与端到端延迟）。
const HUB_CAPS=['voice_prepare','workbench','session_cards','learning_video','session_chat','file_preview','tasks','answer_detail','quiet_notice','ack'];
// text / voice_message 统一交给前台，指定普通会话走 session_send。
const MAX_VOICE_BYTES=16000*2*120;
const ACTIVE=['dispatching','waiting','unknown'];
// 兜底处理节奏（2026-12-03 轻量化）：10 分钟内手机主动往来算「最近」，30 分钟内算「在用」；都不是且无在途任务时 30 秒兜底一次。
// 不算主动往来的消息：回执、连上时的能力声明（App 后台重连也会发）、口播与视频的分块拉取（可能是预取）。
const PASSIVE_TYPES=['ack','hello','podcast_get','video_chunk_get','video_cover_get'];
const RECENT_USE_MS=10*60000,PHONE_IN_USE_MS=30*60000,IDLE_FALLBACK_MS=30000;
const LONG_POLL_SECONDS=15; // 中继支持长等待时，新消息一到即返回；旧中继忽略该参数、立即返回
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const FRONT_TTL_MS={glasses:5*60000,'glasses-app':5*60000,phone:30*60000};
const FRONT_TYPES=['text','voice','voice_message'];
// 已交出去、在等答复的条目（waiting / unknown）最多占住队首这么久；原会话不在忙就放行后面的，不重发本条。
const HOLD_MS=30*60000;
// 待核对超过一天的不再回头找迟到答复（找到了也没人要），直接归档。
const UNRESOLVED_KEEP_MS=24*3600000;
const WORKBENCH_SNAPSHOT=/^workbench-[0-9a-f]{8}-[0-9a-f]{4}-/;
// 消息自带的发出时刻：只认 Hub 时钟前后 1 天内的数（手机时钟乱了就不用它，按 Hub 收到时刻算）。
function sentAtOf(m){const v=Number(m?.time||m?.at)||0,now=Date.now();return v>now-86400000&&v<now+5*60000?v:0;}
class PhoneChannel{
 constructor({assistant,journal,renderHtml=null,transcribe,prepareVoice=null,fallback=null,imageRoots=[],speak=null,inboxRoot=null,lock=null,usageFile,frontDoor}){if(frontDoor!==undefined)this.frontDoor=frontDoor;Object.assign(this,{assistant,journal,renderHtml,transcribe,prepareVoice,fallback,imageRoots,speak,inboxRoot,lock});this.usageFile=usageFile!==undefined?usageFile:(journal?.dir?path.join(journal.dir,'..','..','diagnostics','phone-usage.jsonl'):null);this.closed=false;this.refused=[];this.issue=null;this.online=false;this.lastPoll=0;this.lastUse=Number(journal?.state?.lastInbound)||0;this.sessionChat=new SessionChat(this);this.sessionChat.recover();}
 status(){const s=this.journal.state;return{ok:true,version:'1.1.0',protocol:2,enabled:s.enabled,connected:this.online,issue:this.issue,paired:!!s.credentials,pending:s.inbox.filter(r=>r.state==='queued').length,unknown:s.inbox.filter(r=>['unknown','unresolved'].includes(r.state)).length,voice:true,phoneApp:s.phoneApp||null,backend:this.assistant.overview().backendKind||null,delivery:this.delivery(),waitingForPreviousHub:!!this.lockTimer};}
 // 「已连接」只说明能拉到消息；送达情况单独给出：待发条数、最早一条等了多久、最近一次送达、拒收记录。
 delivery(){const un=this.journal.state.outbox.filter(r=>!r.sent),oldest=un.reduce((m,r)=>r.at&&(!m||r.at<m)?r.at:m,0)||null,stuck=!!oldest&&Date.now()-oldest>10*60000;return{pending:un.length,oldestAt:oldest,stuck,lastSentAt:this.lastSentAt||null,issue:this.sendIssue||null,refused:this.refused.slice(-5)};}
  async request(endpoint,{method='GET',body,role='hub',wait=0}={}){const c=this.journal.state.credentials;if(!c)throw Error('请先连接手机');const q=method==='GET'?`?channel=${c.channel}&role=${role}&after=${this.journal.state.cursor}${wait?'&wait='+wait:''}`:'';const headers={Authorization:'Bearer '+c.hubToken,'Content-Type':'application/json'};if(endpoint==='/create'){const file='';const secret=process.env.HUB_PHONE_REGISTER_KEY||(fs.existsSync(file)?fs.readFileSync(file,'utf8').trim():'');if(!/^[A-Za-z0-9_-]{43}$/.test(secret))throw Error('手机连接服务尚未配置，请先完成手机服务部署');headers['X-Register-Key']=secret;}const r=await fetch(c.url+endpoint+q,{method,headers,body:body&&JSON.stringify({...body,channel:c.channel,role}),signal:AbortSignal.timeout(wait?(wait+15)*1000:20000)});if(!r.ok)throw Object.assign(Error('手机连接服务暂时不可用（'+r.status+'）'),{status:r.status});return r.json();}
 // 拿到写入锁才接管记录：重新载入旧进程最后写下的状态，再开始收发。
 own(){if(!this.lock||this.lock.held)return true;if(!this.lock.tryAcquire())return false;console.log('[phone] channel writer acquired');this.journal.claim?.();return true;}
 async pair(){if(!this.own())throw Error('另一个 Hub 进程正在负责手机连接，请等它退出后再试');const s=this.journal.state;if(!s.credentials)this.journal.change(x=>{x.credentials=credentials();x.notices=this.assistant.notifications({limit:200}).notifications.map(n=>n.id);x.created=Date.now();});const {channel,hubToken,phoneToken}=s.credentials;await this.request('/create',{method:'POST',body:{channel,hubToken,phoneToken}});this.journal.change(x=>{x.enabled=true;});this.start();return{...this.status(),code:invite(s.credentials)};}
 emit(id,value){const s=this.journal.state;if(s.outbox.some(r=>r.id===id))return;if(value.type==='status'&&value.requestId)this.log({id:value.requestId,role:'delivery',state:value.state,text:value.text});const c=s.credentials;this.journal.change(x=>{x.outbox.push({id,payload:seal(c.key,c.channel,id,'hub',{...value,time:Date.now()}),sent:false,at:Date.now(),...(value.type==='answer'?{track:true}:{})});});}
 observeReceipt(r){if(r?.status!=='confirmed'||r.notSent||r.contentMismatch)return;const row=this.journal.state.inbox.find(x=>x.id===r.clientSubmissionId&&x.sessionId===r.sessionId);if(row&&(ACTIVE.includes(row.state)||row.state==='unresolved')){this.journal.change(()=>{row.turnId=r.turnId||null;if(row.state!=='unresolved')row.state='waiting';row.issue=null;row.t={...row.t,confirmed:row.t?.confirmed||Date.now()};});const by=this.assistantLabel(row);this.emit('receipt-'+row.id,{type:'status',requestId:row.id,state:'received',lane:'assistant',by,text:'已交给助理会话（'+by+'）处理。'});}}
 // 有任务在途或 10 分钟内手机主动发过消息时 1.5 秒兜底一次；有没发出去的待发消息时 5 秒重试；其余 30 秒（2026-12-03 轻量化，原 5 秒）。
 // 中继按 IP 限每分钟 180 次，手机与电脑常在同一出口。手机自动发的「收到」回执不算主动往来（每次推送都会回一条）。
 // 收消息走独立的长等待循环（消息一到立刻处理）；处理由 kick 触发（新消息、助理答完、关注提醒、备忘/工作台/口播变化），定时器只做兜底。
 start(){if(this.timer||this.closed)return;clearTimeout(this.lockTimer);this.lockTimer=null;if(!this.own()){this.lockTimer=setTimeout(()=>{this.lockTimer=null;this.start();},2000);this.lockTimer.unref?.();return;}this.timer=setInterval(()=>{if(this.lock&&Date.now()-(this.lastBeat||0)>=10000){this.lastBeat=Date.now();try{this.lock.beat();}catch{}}this.startPhotoDispatch();if(Date.now()-this.lastPoll>=this.fallbackMs())void this.tick();},500);this.timer.unref();void this.receiveLoop();void this.tick();}
 kick(){if(this.closed)return;if(this.working){this.rekick=true;return;}void this.tick();}
 fallbackMs(now=Date.now()){const s=this.journal.state;if(s.inbox.some(r=>r.state==='queued'||r.state==='transcribing'||ACTIVE.includes(r.state))||this.sessionChat.active()||now-(this.lastUse||0)<RECENT_USE_MS)return 1500;return s.outbox.some(r=>!r.sent)?5000:IDLE_FALLBACK_MS;}
 // 手机在用：最近 30 分钟手机（或经中继的另一入口）主动发过消息。任务清单只在这时定时比对推送；手机重新连上（hello）或要清单（tasks_get）时照常立即推。
 phoneInUse(now=Date.now()){return now-(this.lastUse||0)<PHONE_IN_USE_MS;}
 // 记一次主动往来（回执除外），并告诉助理服务「这个入口在用」：助理不在就后台先拉起。
 noteUse(m,packet){if(PASSIVE_TYPES.includes(m?.type))return;this.lastUse=Date.now();const src=String(m?.endpoint||'').startsWith('glasses')||String(packet?.id||'').startsWith('glasses-')?'glasses':'phone';try{this.assistant.noteUsage?.(src);}catch(e){console.warn('[phone] usage signal',e.message);}}
 async receiveLoop(){
  if(this.receiving||(this.lock&&!this.lock.held))return;this.receiving=true;
  try{while(!this.closed&&this.journal.state.enabled&&this.journal.state.credentials){
   const started=Date.now();
   try{const polled=await this.request('/poll',{wait:LONG_POLL_SECONDS});if(this.closed)break;this.online=true;this.issue=null;
    const messages=polled.messages||[];await this.ingest(messages);
    if(messages.length){this.startPhotoDispatch();this.kick();}else if(Date.now()-started<1000)await sleep(1500);}
   catch(e){this.online=false;this.issue=e.message;await sleep(3000);}
  }}finally{this.receiving=false;}
 }
 async ingest(messages){const s=this.journal.state;
  for(const packet of messages){if(packet.seq<=s.cursor)continue;if(!s.inbox.some(r=>r.id===packet.id)){try{const m=open(s.credentials.key,s.credentials.channel,packet.id,'phone',packet.payload);this.validate(m);this.noteUse(m,packet);
     if(m.type==='hello'){this.journal.change(x=>{x.cursor=packet.seq;x.lastInbound=Date.now();x.phoneCaps=m.caps.map(String).slice(0,20);x.phoneApp=String(m.app||'').slice(0,20);x.memoSignature=null;x.podcastSignature=null;x.workbenchSignature=null;x.tasksSignature=null;x.inbox.push({id:packet.id,type:'hello',state:'done'});});await this.sendProfile(packet.id).catch(e=>console.warn('[phone] profile',e.message));this.sendReminders();if(this.supports('workbench'))this.sendWorkbench(packet.id);continue;}
     // 按下说话键的提前通知：立即让电脑准备本地识别，不进收件箱、不回执。
     // 手机打开 / 离开某个会话页：订阅即时生效，不进收件箱、不回执。
     // 手机收到回执（App 3.1）：只记到达时间，不进收件箱、不回执。
     if(m.type==='ack'){this.journal.change(x=>{x.cursor=packet.seq;x.lastInbound=Date.now();});this.observeAck(m);continue;}
     if(m.type==='session_watch'){this.journal.change(x=>{x.cursor=packet.seq;x.lastInbound=Date.now();});this.sessionChat.watch(m);continue;}
     if(m.type==='voice_prepare'){this.journal.change(x=>{x.cursor=packet.seq;x.lastInbound=Date.now();});try{this.prepareVoice?.();}catch(e){console.warn('[phone] voice_prepare',e.message);}continue;}
     if(m.attachment){const saved=this.saveAttachment(m.attachment);m.text=(String(m.text||'').trim()||'帮我看看这个文件')+'\n\n（我从手机分享了一个文件：'+saved+'）';m.noFast=true;m.shared=require('node:path').basename(saved);delete m.attachment;}
     if(m.to==='assistant'||m.context)m.noFast=true;
     this.journal.change(x=>{x.inbox.push({...m,id:packet.id,state:SESSION_TYPES.includes(m.type)?'session-queued':'queued',t:{received:Date.now()},...(sentAtOf(m)?{sentAt:sentAtOf(m)}:{})});x.cursor=packet.seq;x.lastInbound=Date.now();});if(m.type==='text'||m.type==='voice_message')this.usage({ev:'in',id:packet.id,type:m.type,endpoint:m.endpoint||'phone',phoneAt:Number(m.at)||null});if(m.type==='text'){this.log({id:packet.id,role:'user',input:'text',source:'phone',text:m.text});this.log({id:packet.id,role:'delivery',state:'queued',text:'已到电脑，等待助理接收'});if(this.isPhoto(m))this.emit('desktop-receipt-'+packet.id,{type:'status',requestId:packet.id,state:'received',text:'电脑已收到照片，正在交给拍图助理。'});}}catch{this.journal.change(x=>{x.cursor=packet.seq;});this.emit('invalid-'+packet.id,{type:'status',requestId:packet.id,state:'rejected',text:'消息校验未通过，未提交任务。'});}}else this.journal.change(x=>{x.cursor=packet.seq;});}
 }
 validate(m){
  if(m.type==='session_cards_get'&&(typeof m.sessionId!=='string'||! /^[A-Za-z0-9_-]{1,100}$/.test(m.sessionId)||m.before!=null&&(typeof m.before!=='string'||m.before.length>160)))throw Error('卡片请求无效');
  if(m.type==='ack'&&(!Array.isArray(m.ids)||m.ids.length>50||m.ids.some(x=>typeof x!=='string'||x.length>120)))throw Error('回执无效');
  if(m.type==='video_cover_get'&&(typeof m.videoId!=='string'||! /^[A-Za-z0-9-]{8,64}$/.test(m.videoId)))throw Error('封面请求无效');
  if(m.type==='video_chunk_get'&&(typeof m.videoId!=='string'||! /^[A-Za-z0-9-]{8,64}$/.test(m.videoId)||!Number.isInteger(m.index)||m.index<0))throw Error('视频请求无效');
  if(m.context!==undefined&&(!['text','voice_message'].includes(m.type)||!m.context||!['session','plan','lesson','summary','video'].includes(m.context.kind)||typeof m.context.id!=='string'||m.context.id.length>100))throw Error('工作台上下文无效');
  if(m.type==='workbench_action'&&(!['configure','confirm','done','reopen'].includes(m.action)||m.day!==undefined&&(typeof m.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(m.day))||m.itemId!==undefined&&(typeof m.itemId!=='string'||m.itemId.length>100)))throw Error('工作台操作无效');
  if(m.type==='task_action'&&(typeof m.sessionId!=='string'||! /^[A-Za-z0-9_-]{1,100}$/.test(m.sessionId)||!['park','restore','recommend'].includes(m.action)))throw Error('任务操作无效');
  if(!TYPES.includes(m.type))throw Error('消息类型不支持');
  if(m.type==='text'&&(typeof m.text!=='string'||!m.text.trim()||m.text.length>50000))throw Error('任务文字无效');
  this.sessionChat.validate(m);
  if(m.attachment!==undefined&&(!['text','session_send'].includes(m.type)||typeof m.attachment!=='object'||typeof m.attachment.name!=='string'||m.attachment.name.length>160||typeof m.attachment.data!=='string'||m.attachment.data.length>7400000))throw Error('分享的文件无效（单个不超过 4MB）');
  if(m.noFast!==undefined&&typeof m.noFast!=='boolean')throw Error('跳过快答标记无效');
  if(m.endpoint!==undefined&&!['phone','glasses','glasses-app'].includes(m.endpoint))throw Error('入口标识无效');
  if(m.rawText!==undefined&&(typeof m.rawText!=='string'||m.rawText.length>2000))throw Error('原话无效');
  if(m.memo!==undefined&&(m.type!=='voice_message'||typeof m.memo!=='boolean'))throw Error('备忘标记无效');
  // 手机输入框上方选了「交给助理会话」，或点了回答下方的「重新回答」：这一条跳过快答。
  if(m.to!==undefined&&(!['text','voice_message'].includes(m.type)||!['assistant','front'].includes(m.to)))throw Error('交给谁的标记无效');
  if(m.type==='voice_message'&&(typeof m.pcm!=='string'||!m.pcm||m.pcm.length>Math.ceil(MAX_VOICE_BYTES/3)*4+4))throw Error('语音无效');
  if(m.type==='set_profile'&&!['kind','model'].every(k=>typeof m[k]==='string'&&m[k]&&m[k].length<=160))throw Error('助理设置无效');
  if(m.type==='hello'&&(!Array.isArray(m.caps)||m.caps.length>20))throw Error('手机能力声明无效');
  if(m.type==='speak'&&(typeof m.text!=='string'||!m.text.trim()||m.text.length>20000||typeof m.answerId!=='string'||m.answerId.length>120))throw Error('朗读请求无效');
  if(m.type==='podcast_get'&&(typeof m.podcast!=='string'||!/^[A-Za-z0-9-]{8,64}$/.test(m.podcast)||!Number.isInteger(m.episode)||m.episode<1||m.episode>99||!['audio','text'].includes(m.kind)))throw Error('口播请求无效');
  if(m.type==='memo_update'&&(typeof m.ref!=='string'||!m.ref||m.ref.length>64||!['done','drop','reopen','snooze'].includes(m.action)||m.until!==undefined&&(typeof m.until!=='string'||m.until.length>40)))throw Error('备忘操作无效');
  if(m.type==='set_front_desk'&&(!['api','cli'].includes(m.mode)||m.model!==undefined&&(typeof m.model!=='string'||m.model.length>80)))throw Error('回答方式设置无效');
 }
 supports(cap){return(this.journal.state.phoneCaps||[]).includes(cap);}
 // 提醒同步到手机：手机按时间设本地闹钟，App 在后台也能准时响。
 syncReminder({action,reminder}){if(!reminder||!this.journal.state.credentials)return;this.emit('reminder-'+action+'-'+reminder.id+(action==='set'?'-'+reminder.at:''),{type:'reminder',action,id:reminder.id,at:reminder.at,text:reminder.text,repeat:reminder.repeat||''});this.kick();}
 sendReminders(){for(const r of this.assistant.reminders?.upcoming?.()||[])this.emit('reminder-set-'+r.id+'-'+r.at,{type:'reminder',action:'set',id:r.id,at:r.at,text:r.text,repeat:r.repeat||''});}
 // 手机分享来的文件：存进工作区当天的「手机分享」文件夹，消息里给出路径交给助理会话处理。
 saveAttachment(a){
  const fs=require('node:fs'),path=require('node:path');
  const now=new Date(Date.now()+8*3600000),day=now.toISOString().slice(0,10).replace(/-/g,''),hms=now.toISOString().slice(11,19).replace(/:/g,'');
  const dir=path.join(this.inboxRoot||require('../storage-roots').workspaceRoot({fallback:'C:/Work'}),day+'-手机分享');fs.mkdirSync(dir,{recursive:true});
  const safe=String(a.name||'文件').replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_').replace(/^\.+/,'').slice(-100)||'文件';
  const file=path.join(dir,hms+'-'+safe),data=Buffer.from(a.data,'base64');if(data.length>5.5*1024*1024)throw Error('分享的文件超过 5MB');
  fs.writeFileSync(file,data);return file;
 }
 // 手机对话记录（助理 Tab「对话记录」）：记失败不影响收发。
 // 口播清单（标题、各集状态与时长）变了就发给手机；音频与阅读版由手机按需要。
 sendWorkbench(requestId,refresh=false){if(!this.supports('workbench')||!this.assistant.workbench)return;const value=refresh?this.assistant.workbench.refresh():this.assistant.workbench.snapshot();this.emit('workbench-'+crypto.randomUUID(),{type:'workbench',...(requestId?{requestId}:{}),...value});this.journal.change(x=>{x.workbenchSignature=this.assistant.store?.get('workbench.revision')||0;});}
 sendPodcasts(){const studio=this.assistant.podcasts;if(!studio)return;const sig=studio.signature();if(sig===this.journal.state.podcastSignature)return;this.emit('podcasts-'+crypto.randomUUID(),{type:'podcasts',items:studio.summary()});this.journal.change(x=>{x.podcastSignature=sig;});}
 // 备忘清单变了（含跨天分组变化）就把整份精简清单发给手机；原话截到 600 字。
 // 任务清单：变了才推（签名含额度读数，按 5% 取整，免得每次额度刷新都推一遍）；最多每 5 秒算一次。
 sendTasks(requestId,force=false){const fc=this.assistant.frontClient;if(!fc||!this.supports('tasks'))return;const now=Date.now();if(!force&&now-(this.tasksCheckedAt||0)<5000)return;this.tasksCheckedAt=now;
  let sig;try{const st=fc.status();sig=fc.signature()+JSON.stringify(st.quota.map(q=>[q.provider,q.no,Math.round((q.remain5h??-5)/5),Math.round((q.remain7d??-5)/5)]));}catch(e){console.warn('[phone] tasks',e.message);return;}
  if(!force&&sig===this.journal.state.tasksSignature)return;
  const t=fc.tasks();this.emit('tasks-'+crypto.randomUUID(),{type:'tasks',...(requestId?{requestId}:{}),tasks:t.tasks.slice(0,40),waiting:t.waiting,running:t.running,parked:t.parked,status:fc.status()});
  this.journal.change(x=>{x.tasksSignature=sig;});}
 sendMemos(force=false){const memos=this.assistant.memos;if(!memos)return;const sig=memos.signature();if(!force&&sig===this.journal.state.memoSignature)return;const v=memos.view(),cut=m=>({...m,raw:String(m.raw||'').slice(0,600)});this.emit('memos-'+crypto.randomUUID(),{type:'memos',open:v.open.map(cut),closed:v.closed.map(cut),groups:v.groups});this.journal.change(x=>{x.memoSignature=sig;});}
 log(entry){try{this.assistant.logDialog?.(entry);}catch(e){console.warn('[phone] dialog log',e.message);}}
 isPhoto(row){return require('../hub-assistant/photo-assistant').isPhotoRequest(row);}
 assistantLabel(row){if(this.isPhoto(row))return '拍图助理';const p=this.assistant.currentProfile?.();if(!p)return'助理会话';let kind=p.kind;try{kind=require('../ai-kinds').getKindLabel(p.kind);}catch{}return[kind,p.label].filter(Boolean).join(' · ');}
 // 助理设置与回答方式任一变化（电脑面板改的也算）都重发 profile，手机两边保持一致。
 profileSignature(){return JSON.stringify([this.assistant.currentProfile?.(),this.assistant.frontDesk?.(),this.watchingCount()]);}
 // 关注中且正在运行的任务数：手机据此在后台继续等结果，任务停下就不再常驻后台。
 watchingCount(){try{return(this.assistant.followedTasks?.()||[]).filter(w=>['watching','waiting-binding'].includes(w.state)&&this.assistant.sessionBusy?.(w.sessionId)).length;}catch{return 0;}}
 async sendProfile(requestId){
  if(!this.supports('profile')||!this.assistant.phoneProfile)return;
  const profile=await this.assistant.phoneProfile();
  this.journal.change(x=>{x.profileSignature=this.profileSignature();});
  this.emit('profile-'+crypto.randomUUID(),{type:'profile',...(requestId?{requestId}:{}),...profile,hubCaps:HUB_CAPS.filter(c=>c==='workbench'?!!this.assistant.workbench:c==='session_cards'?typeof this.assistant.sessionCards==='function':c==='learning_video'?!!this.assistant.videos:c==='session_chat'||c==='file_preview'?this.sessionChat.available():c==='tasks'?!!this.assistant.frontClient:true),watching:this.watchingCount(),switching:!!this.assistant.switching});
 }
 async tick(){if(this.lock&&!this.lock.held)return;const s=this.journal.state;if(this.working||this.closed||!s.enabled||!s.credentials)return;this.working=true;this.lastPoll=Date.now();
 try{
  // 长等待循环在跑时由它收消息；单独调用 tick（测试、旧路径）时自己取一次。
  if(!this.receiving){const polled=await this.request('/poll');if(this.closed||!s.enabled)return;this.online=true;this.issue=null;await this.ingest(polled.messages||[]);}
  if(this.closed||!s.enabled)return;
  this.expireStale();
  this.startPhotoDispatch();
  for(const row of s.inbox.filter(r=>r.state==='queued'&&['workbench_get','workbench_action'].includes(r.type))){
   try{if(!this.supports('workbench')||!this.assistant.workbench)throw Error('工作台需要新版手机和 Hub');if(row.type==='workbench_action')this.assistant.workbench.action(row);this.sendWorkbench(row.id,row.type==='workbench_get');this.journal.change(()=>{row.state='done';});}
   catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('workbench-error-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:e.message});}
  }
  for(const row of s.inbox.filter(r=>r.state==='queued'&&['session_cards_get','video_chunk_get','video_cover_get'].includes(r.type))){
   try{const cards=row.type==='session_cards_get',cover=row.type==='video_cover_get';if(!this.supports(cards?'session_cards':'learning_video'))throw Error('手机需要更新');
    // 封面：钩子屏定格的小图，手机缓存做缩略图。
    const body=cards?this.assistant.sessionCards(row):cover?{id:row.videoId,data:this.assistant.videos.cover(row.videoId)}:this.assistant.videos.chunk(row.videoId,row.index);
    this.emit('readonly-'+row.id,{type:cards?'session_cards':cover?'video_cover':'video_chunk',requestId:row.id,...body,...(cards?{append:!!row.before}:{})});this.journal.change(()=>{row.state='done';});
   }catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('readonly-error-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:e.message});}
  }
  // 手机直接对话会话（读卡片、发话、停止、按键）：不排在助理任务后面。
  // 任务清单与操作。按推荐 = 对那个会话说一句「按你推荐的做」，转成 session_send 走会话发话同一条路（忙时排队、送达回执）。
  for(const row of s.inbox.filter(r=>r.state==='queued'&&['tasks_get','task_action'].includes(r.type))){
   try{const fc=this.assistant.frontClient;if(!fc)throw Error('电脑 Hub 需要更新后才有任务清单');
    if(row.type==='task_action'){const r=fc.act({sessionId:row.sessionId,action:row.action});
     if(r.send){this.journal.change(()=>{row.type='session_send';row.text=r.send;row.state='session-queued';});continue;}
     this.emit('task-done-'+row.id,{type:'status',requestId:row.id,state:'done',sessionId:row.sessionId,text:row.action==='park'?'已收起，助理再来消息时会重新出现。':'已恢复。'});}
    this.journal.change(()=>{row.state='done';});this.sendTasks(row.id,true);
   }catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('task-error-'+row.id,{type:'status',requestId:row.id,state:'rejected',sessionId:row.sessionId,text:e.message});}
  }
  if(this.sessionChat.pending())try{await this.sessionChat.process();}catch(e){console.warn('[phone] session chat',e.message);}
  // 朗读请求不排队：合成后把音频地址发给手机（手机直接从阿里云下载播放）。
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='speak')){this.journal.change(()=>{row.state='speaking';});try{if(!this.speak)throw Error('电脑未配置朗读');const a=await this.speak(row.text);this.emit('audio-'+row.id,{type:'audio',requestId:row.id,answerId:row.answerId,url:a.url,expiresAt:a.expiresAt});console.log('[phone] speak',row.id.slice(0,8),JSON.stringify({chars:a.chars,tokens:a.tokens,ms:a.ms}));this.journal.change(()=>{row.state='done';delete row.text;});}catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;delete row.text;});this.emit('speakerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'朗读暂不可用：'+e.message});}}
  // 回答方式设置不排队：助理忙时也立即生效。
  // 手机上点「完成 / 明天 / 以后 / 不做了」：直接改备忘（不排在助理任务后面），改完重发清单。
  // 手机要某一集的音频或阅读版：直接从口播目录读出来发过去（音频约 1～2MB）。
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='podcast_get')){try{const studio=this.assistant.podcasts;if(!studio)throw Error('电脑上没有口播');const fs=require('node:fs'),f=studio.file(row.podcast,row.episode,row.kind);const body=row.kind==='audio'?{data:fs.readFileSync(f).toString('base64')}:{text:fs.readFileSync(f,'utf8').slice(0,60000)};this.emit('podcast-file-'+row.id,{type:'podcast_file',requestId:row.id,podcast:row.podcast,episode:row.episode,kind:row.kind,...body});this.journal.change(()=>{row.state='done';});}catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('podcasterror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'口播没取到：'+e.message});}}
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='memo_update')){try{this.assistant.memoAction(row.ref,{action:row.action,until:row.until||''});this.journal.change(()=>{row.state='done';});}catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('memoerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'备忘没改成：'+e.message});}}
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='set_front_desk')){try{this.assistant.setFrontDesk({mode:row.mode,...(row.model?{model:row.model}:{})});this.journal.change(()=>{row.state='done';});await this.sendProfile(row.id).catch(e=>console.warn('[phone] profile',e.message));}catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('profileerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'回答方式未切换：'+e.message});}}
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='voice_message'))await this.transcribeRow(row);
  const detached=s.inbox.filter(r=>r.state==='unresolved');
  const revisit=detached.length?detached[(this.reconcileIndex=(this.reconcileIndex||0)+1)%detached.length]:null;
  const finalCache=new Map();
  for(const active of [...s.inbox.filter(r=>ACTIVE.includes(r.state)),...(revisit?[revisit]:[])]){if(active.state==='answered')continue;let finals;try{if(!finalCache.has(active.sessionId))finalCache.set(active.sessionId,this.assistant.readLiveFinal(active.sessionId).records);finals=finalCache.get(active.sessionId);}catch(e){finals=[];if(/找不到原会话/.test(e.message)){this.journal.change(()=>{active.state='lost';active.issue=e.message;});this.emit('lost-'+active.id,{type:'status',requestId:active.id,state:'unknown',text:'助理会话已不在本窗口，结果请在电脑上查看；不会自动重发。'});}}const answer=finals.find(r=>r.clientSubmissionId===active.id||this.isPhoto(active)&&r.clientSubmissionIds?.includes(active.id)||active.turnId&&r.turnId===active.turnId);if(answer){const found=Date.now();
    if(this.isPhoto(active)&&answer.clientSubmissionIds?.length>1){await this.replyPhotoBatch(answer,active,found);continue;}
    if(!active.logged){this.log({id:active.id,role:'assistant',lane:'assistant',by:this.assistantLabel(active),text:answer.text,ms:active.t?.received?found-active.t.received:null});active.logged=true;}
    await this.reply('answer-'+active.id,answer.text,{requestId:active.id,lane:'assistant',role:'front',by:this.assistantLabel(active),...(active.t?.received?{ms:found-active.t.received}:{})});this.journal.change(()=>{active.state='answered';active.t={...active.t,answerFound:found,answerQueued:Date.now()};});
   const t=active.t||{},span=(a,b)=>t[a]&&t[b]?t[b]-t[a]:null;console.log('[phone] timing',active.id.slice(0,8),JSON.stringify({asr:span('asrStart','asrDone'),toDispatch:span('received','dispatch'),submit:span('dispatch','confirmed'),turn:span('confirmed','answerFound'),total:span('received','answerQueued')}));}}
  this.releaseUncertain();
  // 拍板与「待定」不排在前台答复后面：排队中的文字先过 intake，程序能办的当场办完（m1 合同 v1）。
  for(const row of s.inbox.filter(r=>r.state==='queued'&&r.type==='text'&&!r.intaken&&!this.isPhoto(r)))await this.intake(row);
  {const target=this.assistant;if(target&&!target.switching&&!s.inbox.some(r=>ACTIVE.includes(r.state)&&!this.isPhoto(r))){const row=s.inbox.find(r=>r.state==='queued'&&!this.isPhoto(r));if(row){
    if(row.type==='voice'){this.journal.change(()=>{row.state='transcribing';});try{const text=await this.transcribe(row.pcm);if(!text.trim())throw Error('没有听清，请重新录音');this.emit('transcript-'+row.id,{type:'transcript',requestId:row.id,text});this.journal.change(()=>{row.state='transcribed';delete row.pcm;});}catch(e){this.emit('voiceerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:e.message});this.journal.change(()=>{row.state='rejected';delete row.pcm;});}}
    else if(row.type==='set_profile'){this.journal.change(()=>{row.state='switching';});try{const r=await this.assistant.setProfile({kind:row.kind,model:row.model,effort:row.effort||undefined});if(!r.ok)throw Error(r.error||'切换未完成');this.journal.change(()=>{row.state='done';});await this.sendProfile(row.id).catch(e=>console.warn('[phone] profile',e.message));}catch(e){this.journal.change(()=>{row.state='rejected';row.issue=e.message;});this.emit('profileerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'助理设置未切换：'+e.message});await this.sendProfile().catch(()=>{});}}
    else{
     if(row.type==='voice_message')await this.transcribeRow(row);
     if(row.state==='queued'){
      // 助理暂时起不来时本条留在队首重试；连续 3 次失败就明确告诉手机，避免整条队列被挡住。
      try{await this.dispatch(row);}catch(e){this.issue=e.message;this.journal.change(()=>{row.attempts=(row.attempts||0)+1;if(row.attempts>=3){row.state='rejected';row.issue=e.message;}});if(row.state==='rejected'&&!(await this.tryFallback(row,e.message))){this.log({id:row.id,role:'system',text:'助理暂时无法接收：'+e.message});this.emit('rejected-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'助理暂时无法接收：'+e.message+'。本条未提交，请稍后重发。'});}}
     }
    }
   }}}
  if(this.supports('profile')&&this.assistant.phoneProfile&&!this.assistant.switching){if(this.profileSignature()!==s.profileSignature)await this.sendProfile();}
  if(this.supports('workbench')&&this.assistant.workbench&&(this.assistant.store?.get('workbench.revision')||0)!==s.workbenchSignature)this.sendWorkbench();
  if(this.supports('memo'))this.sendMemos();
  if(this.supports('tasks')&&this.phoneInUse())this.sendTasks();
  if(this.supports('podcast'))this.sendPodcasts();
  await this.pushNotices();
  if(this.sessionChat.watches.size)try{await this.sessionChat.push();}catch(e){console.warn('[phone] session live',e.message);}
  await this.flush(4);
 }catch(e){this.online=false;this.issue=e.message;}finally{this.working=false;if(this.closed)this.lock?.release();if(this.rekick&&!this.closed){this.rekick=false;setTimeout(()=>void this.tick(),0);}}}
 // Serialize only the short native submission, never wait for an old answer.
 // This worker is independent of answer/TTS work and keeps receiving new photos.
 startPhotoDispatch(){
  const s=this.journal.state;if(this.photoWork||this.closed||!s.enabled||!s.credentials||!this.assistant.photo)return this.photoWork;
  this.expireStale();
  if(!s.inbox.some(r=>r.state==='queued'&&this.isPhoto(r)))return;
  let progressed=false;
  this.photoWork=(async()=>{
   while(!this.closed&&s.enabled){const row=s.inbox.find(r=>r.state==='queued'&&this.isPhoto(r));if(!row)break;
    try{await this.dispatch(row);}catch(e){this.issue=e.message;this.journal.change(()=>{row.attempts=(row.attempts||0)+1;row.issue=e.message;if(row.attempts>=3)row.state='rejected';});
     if(row.state==='rejected')this.emit('rejected-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'拍图助理暂未就绪：'+e.message+'。本张未提交，其他照片继续处理。'});
    }
    if(row.state==='queued')break; // A native input write is still pending; retry only unsent work.
    progressed=true;
   }
  })().catch(e=>{this.issue=e.message;}).finally(()=>{this.photoWork=null;if(progressed)this.kick();});
  return this.photoWork;
 }
 async replyPhotoBatch(answer,active,found){
  const rows=this.journal.state.inbox.filter(r=>r.sessionId===active.sessionId&&this.isPhoto(r)&&answer.clientSubmissionIds.includes(r.id));
  const anchor=rows.at(-1)||active,ids=rows.map(r=>r.id);
  if(!anchor.logged){this.log({id:anchor.id,role:'assistant',lane:'assistant',by:this.assistantLabel(anchor),text:answer.text,requestIds:ids});anchor.logged=true;}
  // One combined native answer produces one chat bubble and one speech request.
  // Existing phones use requestId; sibling statuses complete their photo rows.
  await this.reply('answer-'+anchor.id,answer.text,{requestId:anchor.id,requestIds:ids,lane:'assistant',role:'front',by:this.assistantLabel(anchor)});
  for(const row of rows)if(row!==anchor)this.emit('batch-answer-'+row.id,{type:'status',requestId:row.id,state:'answered',text:'本张照片已与同批照片一起答复，请查看最新答案。'});
  this.journal.change(()=>{for(const row of rows){row.state='answered';row.answerRequestId=anchor.id;row.t={...row.t,answerFound:found,answerQueued:Date.now()};}});
 }
 // 送达未知不等于永远占用队首。只在原会话已空闲且超过核对期时释放；
 // 原请求保留为待核对，不重发，并继续接收按提交编号匹配的迟到回答。
 releaseUncertain(){
  const now=Date.now();
  for(const row of this.journal.state.inbox){
   // 2026-11-27：11-22 一条「前台在线吗」交出去后答复一直没对上，停在 waiting，前台队列被它堵了 5 天，后面的话全排着；
   // waiting 和 unknown 一样，超过 30 分钟且原会话不在忙（含会话已不在）就放行，不重发本条，迟到的答复照样按编号接上。
   const since=row.t?.confirmed||row.t?.dispatch||row.t?.received;
   if(!['unknown','waiting'].includes(row.state)||!since||now-since<HOLD_MS||this.assistant.sessionBusy?.(row.sessionId)!==false)continue;
   this.journal.change(()=>{row.state='unresolved';row.issue='送达仍待核对，原会话已空闲；已恢复后续排队，不自动重发本条。';});
   this.emit('unresolved-'+row.id,{type:'status',requestId:row.id,state:'unknown',text:row.issue});
   this.log({id:row.id,role:'delivery',state:'unresolved',text:row.issue});
  }
  // 待核对超过一天：不再每轮回头找答复，静默归档（对话记录里已有「待核对」那一行）。
  const old=this.journal.state.inbox.filter(r=>r.state==='unresolved'&&now-(r.t?.confirmed||r.t?.dispatch||r.t?.received||0)>UNRESOLVED_KEEP_MS);
  if(old.length)this.journal.change(()=>{for(const r of old){r.state='lost';r.issue='待核对超过一天，已归档';}});
 }
 // 过期丢弃：排队中、要交给前台（或拍图助理）的话等太久就不发了，只记一笔并回执（幂等：只处理 queued，改成 expired 后不会再进来）。
 expireStale(){
  const now=Date.now(),stale=[];
  for(const row of this.journal.state.inbox){
   if(row.state!=='queued'||!FRONT_TYPES.includes(row.type))continue;
   const ttl=FRONT_TTL_MS[row.endpoint||'phone']||FRONT_TTL_MS.phone,from=Math.min(row.sentAt||Infinity,row.t?.received||Infinity);
   if(Number.isFinite(from)&&now-from>ttl)stale.push({row,mins:Math.round((now-from)/60000)});
  }
  if(!stale.length)return 0;
  this.journal.change(()=>{for(const {row}of stale){row.state='expired';row.issue='过期未处理';delete row.pcm;row.t={...row.t,expired:now};}});
  for(const {row,mins}of stale){
    const from='手机',said=String(row.rawText||row.text||'').split(String.fromCharCode(10))[0].slice(0,24);
   const text=`这条${from}消息${said?'「'+said+'」':''}发出 ${mins} 分钟后才轮到，已过期，没交给前台处理；还要办请再说一次。`;
   this.log({id:row.id,role:'delivery',state:'expired',text});
   this.emit('expired-'+row.id,{type:'status',requestId:row.id,state:'rejected',text});
   this.usage({ev:'expired',id:row.id,endpoint:row.endpoint||'phone',ageMs:mins*60000});
  }
  console.log('[phone] expired',stale.length,'stale message(s)');
  return stale.length;
 }
 // 2026-10-15：队首一条被中继以 409（同编号内容不同）拒收，原实现每轮重试同一条，后面 186 条（含 119 份工作台快照约 7MB）堵了一天半。
 // 中继明确拒收（400/409/413）的消息不可能再送达，记下原因跳过；工作台是整份快照，积压时只发最新一份。
 async flush(limit=8){const pending=this.journal.state.outbox.filter(r=>!r.sent),snapshots=pending.filter(r=>WORKBENCH_SNAPSHOT.test(r.id));
  if(snapshots.length>1)this.journal.change(()=>{for(const r of snapshots.slice(0,-1)){r.sent=true;r.skipped='superseded';}});
  for(const row of this.journal.state.outbox.filter(r=>!r.sent).slice(0,limit)){try{await this.request('/send',{method:'POST',body:{id:row.id,payload:row.payload}});}catch(e){if(![400,409,413].includes(e.status)){this.sendIssue=e.message;throw e;}console.warn('[phone] relay refused',row.id.slice(0,48),e.status);this.refused.push({id:row.id,status:e.status,at:Date.now()});this.refused=this.refused.slice(-20);this.journal.change(()=>{row.sent=true;row.skipped=e.status;});continue;}this.journal.change(()=>{row.sent=true;});this.lastSentAt=Date.now();if(row.track)this.usage({ev:'sent',id:row.id,waitMs:row.at?Date.now()-row.at:null});this.sendIssue=null;}}
  async transcribeRow(row){
   this.journal.change(()=>{row.state='transcribing';row.t={...row.t,asrStart:Date.now()};});
   try{const heard=(await this.transcribe(row.pcm)).trim();if(!heard)throw Error('没有听清，请再说一次');this.emit('transcript-'+row.id,{type:'transcript',requestId:row.id,text:heard,auto:true});
   const text=row.memo&&!/^(记|备忘|别忘)/.test(heard)?'记一下：'+heard:heard;
   this.journal.change(()=>{row.type='text';row.text=text;row.inputMode='voice';row.state='queued';row.t={...row.t,asrDone:Date.now()};delete row.pcm;});this.log({id:row.id,role:'user',input:'voice',text,durationMs:row.durationMs});}
   catch(e){this.log({id:row.id,role:'system',input:'voice',text:'语音识别失败：'+e.message});this.emit('voiceerror-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:'识别失败：'+e.message});this.journal.change(()=>{row.state='rejected';row.issue=e.message;delete row.pcm;});}
   await this.flush().catch(()=>{});
  }
  // 2026-11-13 取消千问快答；前台会话连续 3 次收不下时，由 DeepSeek Flash 兜底答一句（文字消息）。
  async tryFallback(row,reason){
   if(!this.fallback?.available?.()||this.isPhoto(row)||!row.text)return false;
   try{
    const result=await this.fallback.answer(row.text,{history:this.assistant.recentHistory?.()||[]});
    this.journal.change(()=>{row.state='answered';row.lane='fallback';row.t={...row.t,answerFound:Date.now()};});
    await this.reply('answer-'+row.id,result.text,{requestId:row.id,lane:'fallback',role:'front',by:result.by,...(row.t?.received?{ms:Date.now()-row.t.received}:{})},{cards:false});
    this.log({id:row.id,role:'assistant',lane:'fallback',by:result.by,text:result.text,reason,ms:row.t?.received?Date.now()-row.t.received:null});
    return true;
   }catch(e){console.warn('[phone] deepseek fallback failed',e.message);return false;}
  }
  // 入口适配层（m1 合同 v1）：Hub 进程内的前台总入口；取不到（Hub 未升级或前台服务未就绪）就走原路径，功能不倒退。
 async door(){if(this.frontDoor!==undefined)return this.frontDoor;let m;try{m=require('../hub-assistant/front-door');}catch{return null;}let fd;try{fd=await m.whenReady(0);}catch{return null;}return fd?.assistant===this.assistant?fd:null;}
 // 发给前台前先过 intake：「D3 按推荐」「有什么要我定的」由程序当场办完并回执，不经前台模型；其余带上手机字数约束照旧发。
 async intake(row){if(row.intaken||this.isPhoto(row)||typeof row.text!=='string')return false;const fd=await this.door();if(!fd?.intake){this.journal.change(()=>{row.intaken=true;});return false;}
  let r;try{r=await fd.intake({endpoint:row.endpoint||'phone',text:row.text,rawText:row.rawText??row.text,requestId:row.id,...(row.inputMode==='voice'?{inputMode:'voice'}:{})});}catch(e){console.warn('[phone] intake',e.message);this.journal.change(()=>{row.intaken=true;});return false;}
  if(r?.handled){this.journal.change(()=>{row.intaken=true;row.state='answered';row.logged=true;row.t={...row.t,answerFound:Date.now(),answerQueued:Date.now()};});await this.reply('answer-'+row.id,String(r.reply||'已处理。'),{requestId:row.id,lane:'decision',role:'front',by:'前台 · 程序直办',...(row.t?.received?{ms:Date.now()-row.t.received}:{})},{cards:false});return true;}
  this.journal.change(()=>{row.intaken=true;if(typeof r?.sendText==='string'&&r.sendText.trim())row.sendText=r.sendText;});return false;}
  async dispatch(row){
  if(await this.intake(row))return;
  const photo=this.isPhoto(row),target=photo?this.assistant.photo:this.assistant;const overview=target.overview();if(overview.submissionPending||!photo&&['running','waiting'].includes(overview.status))return;
  const ready=await target.ensureSession();if(!ready.ok)throw Error(ready.error||'助理未就绪');if(!row.routed){this.journal.change(()=>{row.routed=true;});this.log({id:row.id,role:'route',lane:'assistant',by:this.assistantLabel(row)});}
  this.journal.change(()=>{row.state='dispatching';row.sessionId=ready.sessionId;row.t={...row.t,dispatch:Date.now()};});
  try{const r=await target.send({text:(!this.isPhoto(row)&&row.context?this.assistant.workbench.context(row.context):'')+(row.sendText||row.text),requestId:row.id,...(row.inputMode==='voice'?{inputMode:'voice'}:{})});const receipt=r.receipt?.receipt;if(receipt?.status==='confirmed')this.observeReceipt({...receipt,sessionId:ready.sessionId,clientSubmissionId:row.id});else if(r.receipt?.notSent){this.journal.change(()=>{row.state='rejected';row.issue=r.receipt.message||r.receipt.error;});this.emit('rejected-'+row.id,{type:'status',requestId:row.id,state:'rejected',text:r.receipt.message||'本条消息未发送，请等助理就绪后重新发送。'});}else if(row.state==='dispatching')this.journal.change(()=>{row.state='unknown';row.issue=r.receipt?.message||r.receipt?.error;});}catch(e){this.journal.change(()=>{row.state=e.notSent?'rejected':'unknown';row.issue=e.message;});}
  if(row.state==='unknown')this.emit('unknown-'+row.id,{type:'status',requestId:row.id,state:'unknown',text:'任务是否送达尚未确认，正在核对，不会自动再发。'});
 }
 // 手机用量埋点（m4）：一行一个事件写 <dataDir>/diagnostics/phone-usage.jsonl（in 收到、answer 答复、push 提醒、sent 上中继、ack 手机收到），
 // 超过 300 KB 只留最后 1500 行；入口用量汇总（m1）与 summarizeUsage() 读它。
 usage(row){const file=this.usageFile;if(!file)return;try{fs.mkdirSync(path.dirname(file),{recursive:true});if(fs.existsSync(file)&&fs.statSync(file).size>300*1024)fs.writeFileSync(file,fs.readFileSync(file,'utf8').trim().split('\n').slice(-1500).join('\n')+'\n');fs.appendFileSync(file,JSON.stringify({at:Date.now(),...row})+'\n');}catch(e){console.warn('[phone] usage',e.message);}}
 // 回执里的 id 是 Hub 发出的消息编号；到达耗时以 Hub 自己的时钟算（出箱时刻 → 收到回执），不受手机时钟偏差影响。
 observeAck(m){const s=this.journal.state,now=Date.now();for(const id of m.ids){const row=s.outbox.find(r=>r.id===id);if(!row||row.acked)continue;row.acked=now;if(row.track)this.usage({ev:'ack',id,arriveMs:row.at?now-row.at:null});}this.journal.change(()=>{});}
 // 提醒推手机（2026-11-21 m4）：去掉「关注任务「前台」有新进展：」前缀、同类 2 分钟合并、超约 200 字给结论+展开全文（App 声明 answer_detail 才拆）。
 // 关注会话原文、代批公告标 quiet：进对话不响铃（App 声明 quiet_notice 才生效）。规则见 phone-format.js。
 async pushNotices(){const s=this.journal.state,fmt=require('./phone-format');this.merger||=new fmt.NoticeMerger();
  // 最近 200 条的编号都已推过、或早就判定不推（进展类、配对前的旧提醒），就不再整份读正文。
  // 推送编号：同一张卡更新后要重推（交卷合并卡离桌后，返工 R1）带版本号 rev，按「编号#版本」记已推。
  const nk=n=>n.rev?n.id+'#'+n.rev:n.id;s.deferred||=[];
  const ids=typeof this.assistant.recentNotificationIds==='function'?this.assistant.recentNotificationIds(200):null,seen=ids&&new Set([...s.notices,...s.deferred]);this.neverPush||=new Set();
  const policy=require('../hub-assistant/notice-policy'),now=this.clock?this.clock():Date.now(),quietNow=policy.isQuietHour(now);
  const all=ids&&ids.every(id=>seen.has(id)||this.neverPush.has(id))&&(quietNow||!s.deferred.length)?[]:this.assistant.notifications({limit:200}).notifications;
  for(const n of all)if(!(n.createdAt>=s.created)||n.kind==='session-progress'){this.neverPush.add(nk(n));if(this.neverPush.size>2000)this.neverPush.clear();}
  const fresh=all.filter(n=>!s.notices.includes(nk(n))&&!s.deferred.includes(nk(n))&&n.createdAt>=s.created&&n.kind!=='session-progress').sort((x,y)=>(x.createdAt||0)-(y.createdAt||0));
  // 推送路由改白名单（2026-12-06 消息降噪 E1 第 4、8 条，规则见 hub-assistant/notice-policy.js）：
  // 深夜静默按发送时刻判：03:00–08:30 除高危外暂缓（不记成已推），08:30 后对仍未读的补推一条摘要。
  const decide=new Map(fresh.map(n=>[n,policy.phoneDecision(n,{now})]));
  const skip=fresh.filter(n=>decide.get(n)==='skip'),hold=fresh.filter(n=>decide.get(n)==='quiet');
  if(skip.length)this.journal.change(x=>x.notices.push(...skip.map(nk)));
  if(hold.length)this.journal.change(x=>{x.deferred=[...(x.deferred||[]),...hold.map(nk)].slice(-200);});
  if(!quietNow&&s.deferred.length)await this.pushDeferred(all,nk);
  for(const {notices} of this.merger.offer(fresh.filter(n=>decide.get(n)==='push'))){const first=notices[0],ids=notices.map(nk);
   const p=fmt.noticePacket(notices,{limit:fmt.phoneLimit(),full:!this.supports('answer_detail')});
   const id='notice-'+crypto.createHash('sha256').update(ids.join('|')).digest('hex').slice(0,32);
   // 先发后记（2026-11-21 审查）：正文还没进发件箱就出错 → 不标已处理，下一轮重试；
   // 正文已进发件箱、后面配图/网页出错 → 照样标已处理，不重发同一条（unit-phone-outbox-refused 的约定）。
   try{await this.reply(id,p.text,{notice:true,...(p.detail?{detail:p.detail}:{}),...(p.quiet?{quiet:true}:{}),...(p.merged>1?{merged:p.merged}:{}),...(first.kind==='reminder'?{reminder:true}:{}),...(first.kind?.startsWith('daily-')?{daily:first.kind.slice(6)}:{})});}
   catch(e){if(!s.outbox.some(r=>r.id===id)){console.warn('[phone] notice not queued, retry next tick',e.message);continue;}console.warn('[phone] notice extras failed',e.message);}
   this.journal.change(x=>x.notices.push(...ids));
   this.usage({ev:'push',id,kind:first.kind||'',quiet:!!p.quiet,merged:p.merged,chars:[...p.text].length,full:[...(p.detail||p.text)].length,lagMs:Date.now()-(first.createdAt||Date.now())});
   if(first.kind?.startsWith('daily-'))this.sendWorkbench();}}
 // 夜里暂缓的提醒（返工 R1）：08:30 后把仍未读的合成一条摘要推一次（最多列 5 条），已读的不再打扰；推完清空暂缓表。
 async pushDeferred(all,nk){const s=this.journal.state,keys=[...s.deferred],byKey=new Map(all.map(n=>[nk(n),n]));
  // 不在最近 200 条里的按编号再取；取不到的也算进摘要条数，不静默记成已处理（返工 R2）。
  const lost=keys.filter(k=>!byKey.has(k));
  if(lost.length&&typeof this.assistant.notificationsByIds==='function'){try{for(const n of this.assistant.notificationsByIds([...new Set(lost.map(k=>k.split('#')[0]))]))byKey.set(nk(n),n);}catch(e){console.warn('[phone] deferred lookup',e.message);}}
  const missing=keys.filter(k=>!byKey.has(k)).length;
  const left=keys.map(k=>byKey.get(k)).filter(n=>n&&!n.readAt),total=left.length+missing;
  if(total){const clip=(t,n)=>{const c=[...String(t||'').replace(/\s+/g,' ').trim()];return c.length>n?c.slice(0,n).join('')+'…':c.join('');};
   const shown=left.slice(0,5),more=total-shown.length;
   const text=`夜里暂缓了 ${total} 条提醒：`+(shown.length?'\n'+shown.map((n,i)=>`${i+1}. ${clip(n.title,12)}：${clip(n.phoneText||n.text,40)}`).join('\n'):'')+(more>0?`\n另有 ${more} 条，详情在电脑`:'');
   const id='notice-night-'+crypto.createHash('sha256').update(keys.join('|')).digest('hex').slice(0,24);
   try{await this.reply(id,text,{notice:true});}catch(e){if(!s.outbox.some(r=>r.id===id)){console.warn('[phone] night digest not queued',e.message);return;}}
   this.usage({ev:'push',id,kind:'night-digest',quiet:false,merged:total,chars:[...text].length,full:[...text].length,lagMs:0});}
  this.journal.change(x=>{x.notices.push(...keys);x.deferred=[];});}
 // 手机回复约 200 字（m4）：App 声明 answer_detail 时，超长正文改为结论 + detail 全文；图片与 HTML 报告仍按全文取。
 async reply(id,text,extra={},{cards=true}={}){const source=extra.detail||text;if(!extra.detail&&this.supports('answer_detail')){const fmt=require('./phone-format'),c=fmt.clip(text,fmt.phoneLimit());if(c.detail){text=c.text;extra={...extra,detail:c.detail};}}this.emit(id,{type:'answer',text,...extra});if(extra.requestId&&!extra.notice)this.usage({ev:'answer',id,requestId:extra.requestId,lane:extra.lane||'',turnMs:extra.ms??null,chars:[...text].length,full:[...(extra.detail||text)].length});for(const [i,img]of require('./images').answerImages(source,{roots:this.imageRoots}).entries())this.emit(id+'-original-'+i,{type:'image',originId:id,png:img.data.toString('base64'),caption:img.caption,...extra,detail:undefined});if(!cards||!this.renderHtml||this.journal.state.outbox.some(r=>r.id===id+'-html-0-0'))return;
  // 回复只发 Markdown 文字；引用了本机 HTML 报告时才渲染成长图发过去。
  // 转图可能要十几秒：后台进行，文字先到手机，图片随后补上，不挡住后面的消息。
  const pages=require('./html-snapshot').answerHtmlFiles(source,{roots:this.imageRoots});if(!pages.length)return;
  const work=(async()=>{for(const [n,page]of pages.entries()){try{const html=require('node:fs').readFileSync(page.file,'utf8');if(html.length<=3*1024*1024)this.emit(id+'-page-'+n,{type:'html',originId:id,name:page.caption,html,...extra,detail:undefined});const images=await this.renderHtml(page.file);images.forEach((b,i)=>this.emit(id+'-html-'+n+'-'+i,{type:'image',originId:id,png:b.toString('base64'),caption:'网页：'+page.caption+(images.length>1?'（'+(i+1)+'/'+images.length+'）':''),...extra,detail:undefined}));}catch(e){this.emit(id+'-html-error-'+n,{type:'status',text:'网页「'+page.caption+'」暂时没能转成图片，可在电脑上打开。'});}}await this.flush().catch(()=>{});this.kick?.();})();
  this.htmlWork=work;}
 pause(){if(!this.own())throw Error('另一个 Hub 进程正在负责手机连接，请等它退出后再试');this.journal.change(s=>{s.enabled=false;});clearInterval(this.timer);this.timer=null;this.online=false;return this.status();}
 close(){this.closed=true;clearInterval(this.timer);clearTimeout(this.lockTimer);this.lockTimer=null;if(!this.working)this.lock?.release();}
}
module.exports={PhoneChannel};
