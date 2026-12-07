'use strict';

function createCodexCommandFeedback(doc, host) {
  const panel = doc.createElement('section');
  panel.className = 'codex-command-feedback'; panel.hidden = true;
  panel.setAttribute('role', 'status');
  const header = doc.createElement('div'), title = doc.createElement('strong'), close = doc.createElement('button');
  const body = doc.createElement('pre');
  close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', '收起命令结果');
  close.addEventListener('click', () => { panel.hidden = true; });
  // 失败时可带一个「重试」按钮（/compact 压缩失败等）；按钮就在原因旁边，点了收起面板并重发同一条命令。
  const retry = doc.createElement('button');
  retry.type = 'button'; retry.className = 'codex-command-feedback-retry'; retry.textContent = '重试'; retry.hidden = true;
  let onRetry = null;
  retry.addEventListener('click', () => { const run = onRetry; onRetry = null; retry.hidden = true; panel.hidden = true; if (run) run(); });
  header.append(title, retry, close); panel.append(header, body); host.append(panel);
  return { show(command, text, failed = false, { title: heading = null, retry: retryRun = null } = {}) {
    title.textContent = command.split(/\s/)[0] + ' · ' + (heading || (failed ? '未执行' : '命令结果'));
    body.textContent = text;
    onRetry = typeof retryRun === 'function' ? retryRun : null; retry.hidden = !onRetry;
    panel.classList.toggle('failed', failed); panel.hidden = false;
  }, clear() { panel.hidden = true; onRetry = null; retry.hidden = true; } };
}

module.exports = { createCodexCommandFeedback };
