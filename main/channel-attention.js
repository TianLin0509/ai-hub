'use strict';
//
// 控制器每次推 channel-state，这里把需要用户处理的那一项挂到会话 info.channelState 上：
//   - 侧栏「等你」、桌宠、手机端都按 sessionNeedsUserInput 判（core/session-attention-state.js 认 channelState）；
//   - 新出现一张卡时弹一次桌面通知；
// 同一张卡只通知一次；卡消失后再出现算新的一次。
const { attentionFromChannelState, attentionKey } = require('../core/channel-collab');

const STATE_FIELDS = ['channel', 'phase', 'unknownTool', 'needsTerminal', 'undelivered', 'outboxPending', 'manual', 'reason'];

function pickState(payload) {
  const out = {};
  for (const k of STATE_FIELDS) if (payload[k] !== undefined) out[k] = payload[k];
  return out;
}

function createChannelAttention({ sessionManager, showDesktop = null, getTeamService = () => null, logger = console } = {}) {
  const lastKey = new Map();
  let subscribed = null;

  function leadNotice(sessionId, info, att) {
    const team = getTeamService();
    if (!team || typeof team.teamOfMember !== 'function') return false;
    const found = team.teamOfMember(sessionId);
    if (!found || !found.member || found.member.memberId === 'lead') return false;
    const who = `${found.member.memberId}${info.title ? `（${String(info.title).slice(0, 40)}）` : ''}`;
    const how = att.kind === 'unknown-tool'
      ? `核对该成员会话里这一步的实际结果后处置：hub session resolve --id ${sessionId}${att.unknownId ? ` --card ${att.unknownId}` : ''} --action continue（已核对，继续）或 --action discard（放弃这一步）`
      : att.kind === 'needs-terminal'
        ? '这一步需要终端按键，程序不会自动切通道；能改做法就让成员换个做法，否则请用户在状态行点「用终端打开」'
        : `用 hub session read --id ${sessionId} 核对最后几条是否已送达，没到就让成员重发`;
    const text = `【成员需要处置 · ${who}】${att.text}。${how}。你能定就直接定，定不了再问用户。`;
    try { return team.notifyLead(found.team.leadSid, text)?.ok === true; }
    catch (error) { logger.warn?.('[channel-attention] lead notice failed:', error.message); return false; }
  }

  function onState(payload) {
    const sessionId = payload && payload.sessionId;
    const entry = sessionId && sessionManager.sessions?.get?.(sessionId);
    if (!entry || !entry.info) return;
    const info = entry.info;
    const channelState = pickState(payload);
    const att = attentionFromChannelState(channelState);
    const key = attentionKey(att);
    const prev = lastKey.get(sessionId) || '';
    info.channelState = channelState;
    if (key === prev) return;
    if (key) lastKey.set(sessionId, key); else lastKey.delete(sessionId);
    try { sessionManager.emit('session-updated', { ...sessionManager._toPublic(info), channelState }); }
    catch (error) { logger.warn?.('[channel-attention] session update failed:', error.message); }
    if (!att) return;
    if (typeof showDesktop === 'function') {
      try { void showDesktop({ sessionId, title: `需要你处理：${String(info.title || 'AI 会话').slice(0, 60)}`, body: att.text, kind: 'channel', tone: 'bad' }); }
      catch (error) { logger.warn?.('[channel-attention] desktop notice failed:', error.message); }
    }
    leadNotice(sessionId, info, att);
  }

  function wire(controller) {
    if (!controller || subscribed === controller || typeof controller.on !== 'function') return false;
    subscribed = controller;
    controller.on('channel-state', payload => {
      try { onState(payload); } catch (error) { logger.warn?.('[channel-attention] state handler failed:', error.message); }
    });
    return true;
  }

  function forget(sessionId) { lastKey.delete(sessionId); }

  return { wire, onState, forget };
}

module.exports = { createChannelAttention, pickState };
