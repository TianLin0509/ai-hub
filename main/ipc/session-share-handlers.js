'use strict';

// 聊天记录与进展卡沿用「引用会话」的解析（resolveReference）；生成逻辑见 core/session-share.js。

const fs = require('node:fs');

// CLI 失败时 stderr 常是多行英文（备份提示、hook 报错），弹窗里每个号只留一行、最多 120 字。
function briefError(error) {
  const text = String((error && error.message) || error || '').replace(/\s+/g, ' ').trim();
  return text.length > 120 ? text.slice(0, 120) + '…' : text;
}

function registerSessionShareIpc(ipcMain, deps = {}) {
  const resolveReference = deps.resolveReference;
  const share = deps.share || require('../../core/session-share.js');
  // 模型走号池：按额度推荐顺序最多试 3 个号，额度满、登录过期就换下一个（近 10 天撞额度上限 52 次）。
  // 账号环境由 main.js 给（claudeEnvCandidates：账号目录 + 该号的网络出口）；没有号池时退回 Hub 自身环境。
  // 测试夹具：只在隔离测试实例（tests/helpers/hub-launcher.js 必设 CLAUDE_HUB_E2E_WINDOW_MODE）里认 HUB_SESSION_SHARE_FIXTURE。
  const fixturePath = process.env.CLAUDE_HUB_E2E_WINDOW_MODE ? process.env.HUB_SESSION_SHARE_FIXTURE : '';
  const runModel = deps.runModel || (fixturePath ? async () => fs.promises.readFile(fixturePath, 'utf8') : null) || (async prompt => {
    // 取号报错就停（不退到未核验出口，Codex 复审）；号池为空（新装用户只有默认登录）才用 Hub 默认环境。
    let candidates = [];
    try { candidates = (deps.claudeEnvCandidates ? deps.claudeEnvCandidates() : []) || []; }
    catch (error) { throw new Error('没能确认可用的 Claude 账号，已停止：' + briefError(error)); }
    // 默认环境也要带上 Hub「设置 → HTTP 代理」（会话按它走；只在设置里填代理的新用户，没它分享包连不出去，2026-12-07 验收）。
    if (!candidates.length) candidates = [{ label: 'Hub 默认账号', env: require('../../core/system-proxy-fallback').fillHubProxy({ ...process.env }, require('../../core/hub-config').getConfig().proxy) }];
    const errors = [];
    for (const candidate of candidates.slice(0, 3)) {
      try { return await share.claudeRunner({ env: candidate.env || undefined })(prompt); }
      catch (error) { errors.push(`${candidate.label}：${briefError(error)}`); }
    }
    throw new Error(`Claude 没能生成（试了 ${errors.length} 个账号）。\n` + errors.join('\n'));
  });
  const getOutDir = typeof deps.getOutDir === 'function'
    ? deps.getOutDir
    : () => require('../../core/storage-roots.js').artifactsRoot();
  const isCompany = typeof deps.isCompany === 'function'
    ? deps.isCompany
    : () => require('../../core/company-ai-policy').companyOnly();
  const logger = deps.logger || console;
  const inFlight = new Set();

  async function generate({ sessionId = '', meetingId = '' } = {}) {
    if (isCompany()) return { ok: false, error: 'unsupported', message: '公司版暂不支持分享给同事' };
    if (typeof resolveReference !== 'function') return { ok: false, error: 'unavailable', message: '会话解析不可用' };
    const key = String(meetingId || sessionId || '');
    if (!key) return { ok: false, error: 'missing-session', message: '没有指定要分享的会话' };
    if (inFlight.has(key)) return { ok: false, error: 'busy', message: '这个会话的分享包正在生成，请等它完成' };
    inFlight.add(key);
    try {
      const ref = await resolveReference(meetingId ? { meetingId } : { sessionId });
      if (!ref || !ref.ok || !ref.path) return { ok: false, error: ref?.error || 'transcript-missing', message: ref?.message || '没有可读取的聊天记录' };
      const mdText = await fs.promises.readFile(ref.path, 'utf8');
      let cardText = '';
      if (ref.cardPath) { try { cardText = await fs.promises.readFile(ref.cardPath, 'utf8'); } catch {} }
      const result = await share.createSharePackage({ title: ref.title, mdText, cardText, outDir: getOutDir(), runModel });
      return { ok: true, ...result, fresh: ref.fresh !== false, hadCard: !!cardText };
    } catch (error) {
      logger.warn('[session-share] failed:', error && error.message);
      return { ok: false, error: 'generate-failed', message: (error && error.message) || String(error) };
    } finally {
      inFlight.delete(key);
    }
  }

  ipcMain.handle('session-share:generate', (_e, args = {}) => generate(args || {}));
  return { generate };
}

module.exports = { registerSessionShareIpc };
