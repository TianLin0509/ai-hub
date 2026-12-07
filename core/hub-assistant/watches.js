'use strict';
const {readFinals,nativeId}=require('./live-history');
class AssistantWatches{
  constructor(store,{getSession,getOpenSession=getSession,onNotification=()=>{},readFinal=readFinals,mute=null}){this.store=store;this.mute=mute;this.getSession=getSession;this.getOpenSession=getOpenSession;this.onNotification=onNotification;this.readFinal=readFinal;
    store.db.exec('CREATE TABLE IF NOT EXISTS assistant_watches(session_id TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS assistant_notifications(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,value TEXT NOT NULL,created_at INTEGER NOT NULL,read_at INTEGER); CREATE INDEX IF NOT EXISTS assistant_notifications_created ON assistant_notifications(created_at);');
  }
  list(){return this.store.stmt('SELECT value FROM assistant_watches').all().map(r=>JSON.parse(r.value));}
  save(watch){this.store.stmt('INSERT INTO assistant_watches VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value').run(watch.sessionId,JSON.stringify(watch));}
  saveChanged(previous,next){
    const {updatedAt:_old,...before}=previous,{updatedAt:_next,...after}=next;
    if(JSON.stringify(before)===JSON.stringify(after))return false;
    this.save({...next,updatedAt:Date.now()});return true;
  }
  follow(sessionId,{auto=false}={}){
    const old=this.list().find(w=>w.sessionId===sessionId);if(old){if(old.auto&&!auto){const next={...old,auto:false};this.save(next);return next;}return old;}
    const meta=this.getSession(sessionId);if(!meta)throw new Error('找不到这个原会话');
    const now=Date.now(),result=this.readFinal(meta);
    const watch={id:sessionId,sessionId,title:meta.title||meta.name||'未命名会话',createdAt:now,updatedAt:now,nativeSessionId:nativeId(meta),cursor:result.cursor,seen:result.records.map(r=>r.notificationKey||r.id),state:!this.getOpenSession(sessionId)?'paused-closed':result.available?'watching':'waiting-binding',lastError:result.available?null:result.issue};
    if(auto)watch.auto=true;
    this.save(watch);return watch;
  }
  unfollow(sessionId){this.store.stmt('DELETE FROM assistant_watches WHERE session_id=?').run(sessionId);return{ok:true};}
  notifications({unreadOnly=false,limit=50}={}){
    const rows=this.store.stmt(`SELECT value,read_at FROM assistant_notifications ${unreadOnly?'WHERE read_at IS NULL':''} ORDER BY created_at DESC LIMIT ?`).all(Math.max(1,Math.min(200,Number(limit)||50)));
    return{ok:true,notifications:rows.map(r=>({...JSON.parse(r.value),readAt:r.read_at})),unreadCount:this.store.stmt('SELECT count(*) n FROM assistant_notifications WHERE read_at IS NULL').get().n};
  }
  // 原来每次把最近 200 条正文整份读出并解析、再全表数未读，一天约占主进程十几分钟；先比编号，有新的才取正文。
  // 带版本号的卡（交卷合并卡重推，返工 R1）返回「编号#版本」，手机按它判断是否推过。
  recentNotificationIds(limit=200){return this.store.stmt("SELECT id,json_extract(value,'$.rev') rev FROM assistant_notifications ORDER BY created_at DESC LIMIT ?").all(Math.max(1,Math.min(200,Number(limit)||200))).map(r=>r.rev?r.id+'#'+r.rev:r.id);}
  addNotice({id,title,text,kind='assistant-notice',label='助理提醒',...extra}){
    const notice={...extra,id,sessionId:'assistant',title,text,createdAt:Date.now(),readAt:null,kind,label};
    const changed=this.store.stmt('INSERT OR IGNORE INTO assistant_notifications VALUES(?,?,?,?,NULL)').run(id,'assistant',JSON.stringify(notice),notice.createdAt).changes;
    if(changed){try{this.onNotification(notice);}catch{}}
    return changed?notice:null;
  }
  // 按编号取（返工 R2：夜间暂缓摘要不能只看最近 200 条）。
  notificationsByIds(ids=[]){const out=[];for(const id of ids.slice(0,500)){const r=this.store.stmt('SELECT value,read_at FROM assistant_notifications WHERE id=?').get(id);if(r)out.push({...JSON.parse(r.value),readAt:r.read_at});}return out;}
  isMuted(watch,record){try{return !!this.mute?.(watch,record);}catch{return false;}}
  markRead(id){this.store.stmt('UPDATE assistant_notifications SET read_at=COALESCE(read_at,?) WHERE id=?').run(Date.now(),id);return{ok:true};}
  // 已读回写（2026-12-06 消息降噪 E1 第 10 条）：点开助理页标全部；关掉简述卡、点开会话标对应的几条。返回新标的条数。
  markReadMany({ids=null,all=false,jumps=null}={}){
    const now=Date.now();
    if(all)return{ok:true,marked:this.store.stmt('UPDATE assistant_notifications SET read_at=? WHERE read_at IS NULL').run(now).changes};
    let marked=0;
    for(const id of (Array.isArray(ids)?ids:[]).filter(x=>typeof x==='string'&&x).slice(0,500))marked+=this.store.stmt('UPDATE assistant_notifications SET read_at=? WHERE id=? AND read_at IS NULL').run(now,id).changes;
    const want=new Set((Array.isArray(jumps)?jumps:[]).filter(x=>typeof x==='string'&&x));
    if(want.size)for(const r of this.store.stmt('SELECT id,value FROM assistant_notifications WHERE read_at IS NULL ORDER BY created_at DESC LIMIT 500').all()){let v=null;try{v=JSON.parse(r.value);}catch{}if(v&&(want.has(v.jump)||want.has(v.sessionId)))marked+=this.store.stmt('UPDATE assistant_notifications SET read_at=? WHERE id=? AND read_at IS NULL').run(now,r.id).changes;}
    return{ok:true,marked};
  }
  // 同一张卡更新正文（交卷合并，第 7 条）：不新增一条、不重推手机（手机按编号记过已推）；重新标未读，界面收到 updated 通知后替换旧卡。
  updateNotice(id,patch={}){
    const row=this.store.stmt('SELECT value FROM assistant_notifications WHERE id=?').get(id);if(!row)return null;
    const notice={...JSON.parse(row.value),...patch,id,readAt:null};
    this.store.stmt('UPDATE assistant_notifications SET value=?,read_at=NULL WHERE id=?').run(JSON.stringify(notice),id);
    try{this.onNotification({...notice,updated:true});}catch{}
    return notice;
  }
  poll(){
    for(const watch of this.list()){
      try{
        const meta=this.getOpenSession(watch.sessionId);
        if(!meta){if(watch.state!=='paused-closed')this.save({...watch,state:'paused-closed',lastError:null,updatedAt:Date.now()});continue;}
        if(watch.nativeSessionId&&nativeId(meta)!==watch.nativeSessionId)throw new Error('原生会话身份发生变化，已暂停关注');
        const result=this.readFinal(meta,{cursor:watch.cursor});if(!result.available)throw new Error(result.issue);
        // mute：不推的回复（「无更新」暗号、改走交卷直送的负责人）只记为已看过，不写提醒。
        const seen=new Set(watch.seen),newRecords=result.records.filter(r=>!seen.has(r.notificationKey||r.id)&&(!watch.cursor?!!r.timestamp&&r.timestamp>=watch.createdAt:true)&&!this.isMuted(watch,r));
        for(const record of result.records)seen.add(record.notificationKey||record.id);
        const next={...watch,nativeSessionId:result.identity,cursor:result.cursor,seen:[...seen].slice(-500),state:'watching',lastError:null};
        // Keep reading at the existing cadence. Only disk writes are skipped;
        // cursor advances without a final reply must still be persisted.
        if(!newRecords.length){this.saveChanged(watch,next);continue;}
        const notices=[];this.store.db.exec('BEGIN IMMEDIATE');
        try{
          for(const source of newRecords){
            const id=watch.sessionId+':'+(source.notificationKey||source.id);
            const notice={id,sessionId:watch.sessionId,title:meta.title||watch.title,text:source.text,createdAt:Date.now(),readAt:null,source:{...source,text:undefined},kind:'target-final-reply',label:'目标会话的新回复（原文）'};
            const changed=this.store.stmt('INSERT OR IGNORE INTO assistant_notifications VALUES(?,?,?,?,NULL)').run(id,watch.sessionId,JSON.stringify(notice),notice.createdAt).changes;
            if(changed)notices.push(notice);
          }
          this.saveChanged(watch,next);
          this.store.db.exec('COMMIT');
        }catch(error){this.store.db.exec('ROLLBACK');throw error;}
        for(const notice of notices){try{this.onNotification(notice);}catch{}}
      }catch(error){this.saveChanged(watch,{...watch,state:'error',lastError:error.message});}
    }
    return this.notifications();
  }
}
function reminderIntent(text){return !/(不要|不必|无需|别|不用).{0,12}(提醒|通知|反馈|关注)/.test(text)&&(/(回复|答复|回答|结果|进展).{0,25}(提醒|通知|反馈)|(提醒|通知).{0,25}(回复|答复|回答|结果)|第一时间.{0,8}(反馈|告诉我|提醒|通知)/.test(text)||/^(?:请|帮我)?关注\s*\S.{1,100}$/.test(String(text).trim()));}
module.exports={AssistantWatches,reminderIntent};
