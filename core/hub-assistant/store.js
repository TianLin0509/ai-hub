'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
class AssistantStore {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive:true });
    this.db = new DatabaseSync(path.join(dir,'assistant.sqlite'));
    this.stmts = new Map();
    this.db.exec('PRAGMA busy_timeout=3000');
    // 2026-11-18: in rollback-journal mode each small write created, synced and deleted a journal
    // poll). WAL + NORMAL makes such a write ~0.01 ms. Switching needs a moment without other
    // connections; if one is open, keep the current mode and try again on the next start.
    try { this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;'); } catch { /* stays in the old mode */ }
    this.db.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,result TEXT,updated INTEGER NOT NULL);`);
  }
  // 预编译语句缓存（2026-12-03 轻量化）：原来每次 get/set 都重新 prepare，前台一次注入要调几百次，空闲复测里约 0.2 秒耗在这里。
  // SQL 都是本文件里的常量，条数固定；关库时一并失效。
  stmt(sql) { let s=this.stmts.get(sql); if(!s){ s=this.db.prepare(sql); this.stmts.set(sql,s); } return s; }
  get(key) { const row=this.stmt('SELECT value FROM meta WHERE key=?').get(key); return row ? JSON.parse(row.value) : null; }
  set(key,value) { this.stmt('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value)); }
  has(id) {return !!this.stmt('SELECT 1 FROM actions WHERE id=?').get(id);}
  reserveAssistant(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing=this.get('sessionId');
      if(existing&&existing!==id)throw new Error('助理创建已由另一请求预留，请重新读取助理状态');
      this.set('sessionId',id);
      this.set('assistantCreation',{id,state:'reserved',createdAt:Date.now()});
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  confirmAssistant(id) {this.set('assistantCreation',{id,state:'confirmed',confirmedAt:Date.now()});}
  begin(id,payload) {
    if (typeof id!=='string'||id.length<8||id.length>160) throw new Error('请求编号无效');
    const encoded=JSON.stringify(payload), fingerprint=createHash('sha256').update(encoded).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old=this.stmt('SELECT * FROM actions WHERE id=?').get(id);
      if(old) { if(old.fingerprint!==fingerprint) throw new Error('同一请求编号不能用于不同任务'); this.db.exec('COMMIT'); return {...old,duplicate:true,result:old.result?JSON.parse(old.result):null}; }
      this.stmt('INSERT INTO actions VALUES(?,?,?,?,?,?)').run(id,fingerprint,encoded,'dispatching',null,Date.now());
      this.db.exec('COMMIT'); return {id,state:'dispatching',duplicate:false};
    } catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // 确定没发出的派发（如休眠目标恢复后仍忙）撤销账目，同一请求编号之后可以重新派发；只撤仍在 dispatching 的。
  discard(id) { this.stmt("DELETE FROM actions WHERE id=? AND state='dispatching'").run(id); }
  finish(id,state,result) { this.stmt('UPDATE actions SET state=?,result=?,updated=? WHERE id=?').run(state,JSON.stringify(result),Date.now(),id); }
  list() { return this.stmt('SELECT id,state,result,updated FROM actions ORDER BY updated DESC LIMIT 30').all().map(r=>({...r,result:r.result?JSON.parse(r.result):null})); }
  close() { this.stmts.clear(); this.db.close(); }
}
module.exports={AssistantStore};
