'use strict';
// Ownership guards only decide whether Hub may attach a thread. They never
// infer whether a turn is running, waiting or complete.
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),{randomUUID}=require('crypto');
const WebSocket=require('ws');
function alive(pid){if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;if(e.code==='EPERM')return true;throw e;}}
function ownerDirectory(options){
  const root=options.nativeProvider==='claude'
    ? options.env?.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude')
    : options.ownershipHome || options.env?.CODEX_HOME || path.join(os.homedir(),'.codex');
  return path.join(root,'.hub-native-owners');
}
function ownershipDatabase(options){
  const dir=ownerDirectory(options);fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'owners.sqlite');
  const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(file);
  try{db.exec('PRAGMA busy_timeout=100; CREATE TABLE IF NOT EXISTS owners (thread TEXT PRIMARY KEY, hub_pid INTEGER NOT NULL, server_pid INTEGER, session TEXT, nonce TEXT NOT NULL)');}
  catch(error){db.close();throw error;}
  db.exec('CREATE TABLE IF NOT EXISTS owner_birth (thread TEXT PRIMARY KEY, nonce TEXT NOT NULL, observed_at INTEGER NOT NULL)');
  return {db,file};
}
function claimThread(options,threadId,serverPid){
  const {db,file}=ownershipDatabase(options),nonce=randomUUID();
  try{
    db.exec('BEGIN IMMEDIATE');
    const previous=db.prepare('SELECT owners.*, owner_birth.observed_at FROM owners LEFT JOIN owner_birth ON owners.thread=owner_birth.thread AND owners.nonce=owner_birth.nonce WHERE owners.thread=?').get(threadId);
    // 就允许覆盖——停掉的结构化进程有时来不及释放锁（崩溃、uncertain 收尾）。别的 Hub 的记录照旧要两者都死。
    const owned=require('./owned-process');
    // 同一 Hub 会话自己的记录：身份核对失败（探针超时）不报错，按「不确定」走下面的接管分支（只接管记录、不杀进程）。
    const sameSession=previous && previous.hub_pid===process.pid && options.id && previous.session===options.id;
    const serverDead=previous && Number.isInteger(previous.server_pid) && previous.server_pid>0
      && (()=>{try{return !owned.matches(previous.server_pid,previous.observed_at);}catch(error){if(sameSession)return false;throw error;}})();
    const ownStale=previous && previous.hub_pid===process.pid && serverDead;
    // 交接鲁棒化（2026-12-02，生产日志 66 次 Claude 终端→卡片失败都是这条）：同一 Hub、同一个 Hub 会话自己留下的记录
    // （旧结构化进程没来得及释放、或 claim 后还没绑上子进程 PID 就被停掉），持有者就是本 Hub 名下的旧子进程。
    // 不报错给用户：活着的旧子进程按进程树结束（后台、隐藏窗口），记录直接覆盖。别的 Hub 会话 / 别的 Hub 照旧拒绝。
    const ownSession=previous && !ownStale && previous.hub_pid===process.pid && options.id && previous.session===options.id;
    let evicted=null;
    if(ownSession){
      const pid=Number(previous.server_pid);
      // 旧记录登记的就是这次申请者自己的进程（如 Codex 同一个 app-server 重开线程）：不是旧写入方，直接接管。
      if(Number.isInteger(pid) && pid>0 && pid!==process.pid && pid!==Number(serverPid) && owned.alive(pid)){
        let mine;
        // 复审第 2 轮 P1：旧进程还活着、身份却核对不了（满载探针超时）——不杀也不接管，否则两个进程同写一个会话（分叉）。
        try{mine=owned.matches(pid,previous.observed_at);}
        catch(error){throw Object.assign(new Error('该原生会话的旧写入进程还在、身份暂时核对不了，这次不接管（避免两个进程同时写同一会话）'),{code:'OWN_WRITER_UNVERIFIED',pid});}
        // 确认是本会话的旧写入进程：不在这里同步等（会卡主进程，复审第 2 轮 P2），交给 claimThreadAsync 结束并确认退出后再来。
        if(mine)throw Object.assign(new Error('该原生会话的旧写入进程还在，结束它之后再接管'),{code:'OWN_WRITER_ALIVE',pid,observedAt:previous.observed_at});
        // PID 已被回收给出生更晚的无关进程：不是我们的，不杀，直接接管记录。
      }
      evicted={serverPid:null,session:previous.session};
    }
    if(previous && !ownStale && !ownSession && (owned.matches(previous.hub_pid,previous.observed_at)||owned.matches(previous.server_pid,previous.observed_at)))throw new Error('该原生会话仍由另一个进程持有，请在原会话结束后恢复');
    db.prepare('INSERT OR REPLACE INTO owners VALUES (?,?,?,?,?)').run(threadId,process.pid,serverPid || null,options.id || null,nonce);
    db.prepare('INSERT OR REPLACE INTO owner_birth VALUES (?,?,?)').run(threadId,nonce,Date.now());
    db.exec('COMMIT');return evicted?{file,threadId,nonce,evicted}:{file,threadId,nonce};
  }finally{db.close();}
}
// 本 Hub 名下、同一会话的旧写入进程：后台起进程树清扫（Windows 隐藏窗口的 taskkill /T /F），根进程随后直接结束。
function evictOwnProcess(pid){
  try{require('./channel/process-tree').killTree(pid).catch(()=>{});}catch{}
}
// 异步结束并确认退出：最多 waitMs（默认 3 秒），不阻塞主进程；过 0.8 秒还在就直接结束根进程。确认退出才返回 true。
// Codex 终审 P0：每次动手前都按「PID + 创建时间」核对仍是登记的那个进程——已退出 / PID 被复用就算旧进程没了（不杀新进程）；
// 核对不了（探针失败）就不动手、按没结束处理（漏杀可接受，误杀不可接受）。
async function confirmEvicted(pid,kill,waitMs=3000,observedAt=null){
  const owned=require('./owned-process');
  const same=()=>{if(!owned.alive(pid))return false;try{return owned.matches(pid,observedAt);}catch{return null;}};
  let now=same();
  if(now===false)return true;
  if(now===null)return false;
  try{kill(pid);}catch{}
  const started=Date.now();let hard=false;
  while(Date.now()-started<waitMs){
    if(!owned.alive(pid))return true;
    if(!hard && Date.now()-started>=Math.min(800,waitMs/2)){
      hard=true;now=same();
      if(now===false)return true;
      if(now===true){try{process.kill(pid,'SIGKILL');}catch{}}
    }
    await new Promise(r=>setTimeout(r,50));
  }
  return same()===false;
}
// 交接鲁棒化：同一 Hub 会话的旧写入进程还活着时，先（异步）结束它并确认退出，再重新 claim；确认不了就不接管。
async function claimThreadAsync(options,threadId,serverPid){
  // 同步核对前先异步预热出生时间查询（冷的那一次忙时超过 4 秒，会报「身份暂时核对不了」；2026-12-03 m7）。
  try{await require('./process-birth-helper').warmAsync();}catch{}
  try{return claimThread(options,threadId,serverPid);}
  catch(error){
    if(error?.code!=='OWN_WRITER_ALIVE')throw error;
    if(!await confirmEvicted(error.pid,options.evictProcess||evictOwnProcess,options.evictWaitMs,error.observedAt))
      throw Object.assign(new Error('该原生会话的旧写入进程没能结束，这次不接管（避免两个进程同时写同一会话）'),{code:'OWN_WRITER_STUCK',pid:error.pid});
    const lease=claimThread(options,threadId,serverPid);
    return {...lease,evicted:{serverPid:error.pid,session:options.id||null}};
  }
}
function releaseThread(lease){
  if(!lease)return;
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(lease.file);
  try{db.exec('PRAGMA busy_timeout=100');db.prepare('DELETE FROM owners WHERE thread=? AND nonce=?').run(lease.threadId,lease.nonce);}
  finally{db.close();}
}
function bindServerPid(lease,serverPid){
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(lease.file);
  try{
    db.exec('PRAGMA busy_timeout=100; BEGIN IMMEDIATE');
    const result=db.prepare('UPDATE owners SET server_pid=? WHERE thread=? AND nonce=?').run(serverPid,lease.threadId,lease.nonce);
    db.prepare('UPDATE owner_birth SET observed_at=? WHERE thread=? AND nonce=?').run(Date.now(),lease.threadId,lease.nonce);
    if(result.changes!==1)throw new Error('原生会话写入权已经变化');
    db.exec('COMMIT');
  }finally{db.close();}
}
function getJson(port,url){return new Promise((resolve,reject)=>{
  const req=http.get({hostname:'127.0.0.1',port,path:url,timeout:2000},res=>{let text='';res.on('error',reject);res.on('data',c=>{text+=c;if(text.length>1024*1024)req.destroy(new Error('本机 Hub 响应过大'));});res.on('end',()=>{try{resolve(JSON.parse(text));}catch(e){reject(e);}});});req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('旧 Hub 暂未响应')));
});}
const pendingOwnerReads = new Map();
function readMainOwnership(control) {
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify({token:control.token});
    const req=http.request({hostname:'127.0.0.1',port:control.hookPort,path:'/api/native-ownership',method:'POST',timeout:3000,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
      let text='';
      res.on('error',reject);res.on('aborted',()=>reject(Error('原 Hub 归属核对响应中断')));
      res.on('data',chunk=>{text+=chunk;if(Buffer.byteLength(text)>1024*1024)req.destroy(Error('原 Hub 归属响应过大'));});
      res.on('end',()=>{
        try {
          if(res.statusCode!==200)throw Error('原 Hub 拒绝归属核对：'+res.statusCode);
          const value=JSON.parse(text);
          if(value.pid!==control.pid || !Array.isArray(value.sessions))throw Error('原 Hub 归属身份不匹配');
          resolve(value.sessions);
        }catch(error){reject(error);}
      });
    });
    req.on('error',reject);req.on('timeout',()=>req.destroy(Error('原 Hub 归属核对超时')));req.end(body);
  });
}
async function readOtherHubSessions(control){
  // Share only concurrent requests. Never cache an "unowned" answer across
  // time: the other Hub may start a writer immediately after replying.
  const key=JSON.stringify([control.pid,control.startedAt,control.hookPort,control.cdpPort,control.token]);
  if(pendingOwnerReads.has(key))return pendingOwnerReads.get(key);
  const task=control.nativeOwnershipVersion===1 ? readMainOwnership(control) : readLegacyHubSessions(control);
  pendingOwnerReads.set(key,task);
  try{return await task;}finally{if(pendingOwnerReads.get(key)===task)pendingOwnerReads.delete(key);}
}
async function readLegacyHubSessions(control){
  if(!control.cdpPort)throw new Error('旧 Hub 未开放状态核对入口');
  const version=await getJson(control.cdpPort,'/json/version');
  const browserUrl=new URL(version.webSocketDebuggerUrl);
  if(!['127.0.0.1','localhost','[::1]'].includes(browserUrl.hostname)||Number(browserUrl.port)!==Number(control.cdpPort))throw new Error('旧 Hub 浏览器核对地址无效');
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket(browserUrl.href);let done=false;
    const finish=error=>{if(done)return;done=true;clearTimeout(timer);ws.close();error?reject(error):resolve();};
    const timer=setTimeout(()=>finish(new Error('旧 Hub 进程核对超时')),3000);
    ws.on('error',finish);ws.on('close',()=>{if(!done)finish(new Error('旧 Hub 进程核对已断开'));});
    ws.on('open',()=>ws.send(JSON.stringify({id:1,method:'SystemInfo.getProcessInfo'})));
    ws.on('message',bytes=>{let m;try{m=JSON.parse(bytes);}catch(e){finish(e);return;}if(m.id!==1)return;
      const browser=m.result?.processInfo?.find(p=>p.type==='browser');
      finish(Number(browser?.id)===control.pid?null:new Error('旧 Hub 端口与进程身份不匹配'));
    });
  });
  const targets=await getJson(control.cdpPort,'/json/list');
  const target=targets.find(t=>t.type==='page' && /^file:/.test(t.url) && /\/renderer\/index\.html$/.test(t.url));
  if(!target || !target.webSocketDebuggerUrl)throw new Error('旧 Hub 状态窗口不可达');
  const u=new URL(target.webSocketDebuggerUrl);if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||Number(u.port)!==Number(control.cdpPort))throw new Error('旧 Hub 核对地址无效');
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(u.href);let done=false;
    const finish=(err,result)=>{if(done)return;done=true;clearTimeout(timer);ws.close();err?reject(err):resolve(result);};
    const timer=setTimeout(()=>finish(new Error('旧 Hub 状态核对超时')),3000);
    ws.on('error',e=>finish(e));ws.on('close',()=>{if(!done)finish(new Error('旧 Hub 状态连接已关闭'));});
    ws.on('open',()=>ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{awaitPromise:true,returnByValue:true,
      expression:'require("electron").ipcRenderer.invoke("get-sessions").then(rows=>({sessions:rows.map(s=>({id:s.id,kind:s.kind,codexSid:s.codexSid,ccSessionId:s.ccSessionId,runtimeBackend:s.runtimeBackend,draft:typeof floatingInputDrafts!=="undefined"?floatingInputDrafts.get(s.id)||"":""}))}))'
    }})));
    ws.on('message',bytes=>{let m;try{m=JSON.parse(bytes);}catch(e){finish(e);return;}if(m.id!==1)return;
      if(m.error||m.result?.exceptionDetails)return finish(new Error('旧 Hub 无法返回会话归属'));
      const value=m.result?.result?.value;if(!Array.isArray(value?.sessions))return finish(new Error('旧 Hub 返回的会话列表无效'));
      finish(null,value.sessions);
    });
  });
}
async function assertNoOtherHubOwner(options,threadId,readSessions=readOtherHubSessions){
  const checkedPids=[];
  const data=options.env?.CLAUDE_HUB_DATA_DIR || path.join(os.homedir(),'.ai-hub-community');
  const dir=path.join(data,'control');let files;
  try{files=fs.readdirSync(dir);}catch(e){if(e.code==='ENOENT')return {checkedPids};throw e;}
  for(const name of files.filter(n=>/^\d+\.json$/.test(n))){
    const pid=Number(name.slice(0,-5));if(pid===process.pid || !alive(pid))continue;
    let control;try{control=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch(e){throw new Error('旧 Hub 接管记录不可读，暂不能恢复该会话');}
    if(control.pid!==pid)throw new Error('旧 Hub 进程身份不匹配，暂不能恢复该会话');
    // New Hubs coordinate opens atomically; only older windows need probing.
    if (options.exclusiveSession && control.sessionExclusiveVersion === 1) { checkedPids.push(pid); continue; }
    const rows=await readSessions(control);
    checkedPids.push(pid);
    const owner=rows.find(s=>!(options.sharedBroker && s.sharedRuntime===true) && (options.nativeProvider==='claude'
      ? (s.kind==='claude'||s.kind==='claude-resume'||s.runtimeBackend==='claude-stream-json') && (s.ccSessionId===threadId||s.id===options.id)
      : (s.kind==='codex'||s.kind==='codex-resume') && (s.codexSid===threadId || s.id===options.id)));
    if(owner) {
      const error=new Error('原 Hub 仍持有这个原生会话，请在原窗口结束会话后恢复；没有启动第二个任务');
      if(owner.id===options.id && typeof owner.draft==='string')error.nativeDraft=owner.draft;
      throw error;
    }
  }
  return {checkedPids};
}
module.exports={claimThread,claimThreadAsync,releaseThread,bindServerPid,assertNoOtherHubOwner,readOtherHubSessions,alive};
