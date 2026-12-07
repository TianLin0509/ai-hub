'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getConfigPath, getConfig, clearConfigCache } = require('../../core/hub-config');
const { ACP_KINDS, PLAN_BASE_URL } = require('../../core/acp-profiles');
function publicSettings(config) {
  const value = config.acp || {};
  return { nodePath: value.nodePath || '', baseURL: value.baseURL || PLAN_BASE_URL,
    apiKeySet: !!value.apiKey, providers: value.providers || {} };
}
// 「查看全文」（复审 P1-2）：先读内存里已有的；没有活跃进程（休眠 / 断连 / 交接中）时只读本地历史库直接给原文，
// 不报错、不为看一段工具输出冷启 25–90 秒的进程；两处都找不到、而会话对象在，才照旧拉起会话再读。
async function readAcpToolResult(sessionManager, reference = {}) {
  const { readSavedToolResult, toolResultText } = require('../../core/acp-history-readonly');
  const session = sessionManager?.getNativeSession(reference.hubSessionId);
  const kind = session?.options?.kind;
  const allowed = !!session && (session.runtimeBackend === 'agy-acp' || !kind || ACP_KINDS.includes(kind));
  const usable = allowed && typeof session.readToolResult === 'function';
  // 只把字符串结果按 ACP 内容块解包，旧接口返回的对象原样交回。
  const shape = value => typeof value === 'string' ? toolResultText(value) : value;
  if (usable) { try { return shape(await session.readToolResult(reference)); } catch {} }
  const saved = readSavedToolResult(reference);
  if (saved != null) return saved;
  if (!usable) throw new Error('原生工具来源不可用，请重新载入会话');
  await session.start();
  return shape(await session.readToolResult(reference));
}
function registerAcpIpc(ipcMain, {sessionManager} = {}) {
  ipcMain.handle('acp:queue', (_event, {sessionId,id,action,epoch,withAttachments} = {}) => {
    const session=sessionManager?.getNativeSession(sessionId);
    if(session?.isCliProvider)throw new Error('请在 CLI 中管理待发送消息');
    if(!session?.promptQueue)throw new Error('ACP 会话不可用');
    if(epoch!==session.runtime.epoch)throw new Error('待发送消息来自旧连接');
    if(action==='read') {
      const record=session.promptQueue.records.find(r=>r.id===id);
      if(!record)throw new Error('消息已发送或移除');
      let text=record.text;
      try { text=require('../../core/synthetic-user-filter').splitHubEnvelopes(record.text).text; } catch {}
      // 撤回到输入框时才交回附件（看全文不落盘）：本地图片给路径；内嵌图片落成临时文件再给路径，和粘贴图片同一种形式。
      const attachmentPaths=[];
      if(withAttachments) (record.attachments || []).forEach((attachment,index)=>{
        if(attachment?.type==='localImage' && typeof attachment.path==='string')attachmentPaths.push(attachment.path);
        else if(attachment?.type==='image' && /^data:image\/(png|jpeg|webp|gif);base64,./.test(attachment.url || '')) {
          try {
            const [header,data]=attachment.url.split(',');
            const ext=header.slice(11,header.indexOf(';')).replace('jpeg','jpg');
            const dir=path.join(require('node:os').tmpdir(),'hub-queue-restore');fs.mkdirSync(dir,{recursive:true});
            // 文件名取提交编号的摘要：不同消息不会撞名，同一条重复撤回只覆盖自己。
            const name=require('node:crypto').createHash('sha1').update(String(id)).digest('hex').slice(0,16);
            const file=path.join(dir,`${name}-${index}.${ext}`);
            fs.writeFileSync(file,Buffer.from(data,'base64'));attachmentPaths.push(file);
          } catch { /* 落不成文件就只还文字 */ }
        }
      });
      return {ok:true,text,attachmentPaths};
    }
    return session.promptQueue.action(id,action,epoch);
  });
  ipcMain.handle('acp:tool-result', (_event, reference = {}) => readAcpToolResult(sessionManager, reference));
  ipcMain.handle('acp:settings:get', () => publicSettings(getConfig()));
  ipcMain.handle('acp:settings:save', (_event, request = {}) => {
    try {
      const configPath = getConfigPath();
      let config = {};
      try { config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error('现有配置无法读取，未覆盖'); }
      const previous = config.acp || {};
      const providers = {};
      for (const kind of ACP_KINDS) {
        const value = request.providers?.[kind] || previous.providers?.[kind] || {};
        providers[kind] = {};
        for (const key of ['entryPath','backendPath','bridgePath','cliRoot','model','mcpConfigPath']) {
          if (value[key] != null && typeof value[key] !== 'string') throw new Error('配置字段必须是文字');
          providers[kind][key] = (value[key] || '').trim();
        }
      }
      if (request.apiKey != null && typeof request.apiKey !== 'string') throw new Error('Key 格式无效');
      config.acp = { nodePath: String(request.nodePath || previous.nodePath || '').trim(),
        baseURL: PLAN_BASE_URL, providers, apiKey: request.apiKey?.trim() || previous.apiKey || '' };
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const temp = configPath + '.' + randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temp, configPath);
      clearConfigCache();
      return { ok: true, settings: publicSettings(config) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
}
module.exports = { registerAcpIpc, publicSettings, readAcpToolResult };
