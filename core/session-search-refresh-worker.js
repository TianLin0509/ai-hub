'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {SessionSearchEngine}=require('./session-search-engine');
const engine=new SessionSearchEngine({...workerData,backgroundWriter:false,prewarmOnOpen:false,sqliteCacheMb:32},status=>parentPort.postMessage({type:'status',status}));
parentPort.on('message',async message=>{
  try {
    if(message.type==='close') {
      await engine.refreshPromise;
      await engine.close();
      parentPort.postMessage({type:'closed'});parentPort.close();return;
    }
    const status=await engine.refresh(message.snapshot,message.options);
    parentPort.postMessage({id:message.id,result:status});
    // 先回结果，再整理：整理可能要几分钟，不能算在这次刷新请求里。
    const plan=engine.pendingMaintenance;engine.pendingMaintenance=null;
    if(plan) await new Promise(resolve=>setImmediate(()=>{engine.runMaintenance(plan);resolve();}));
  } catch(error) {parentPort.postMessage({id:message.id,error:error.message});}
});
