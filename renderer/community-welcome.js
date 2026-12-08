'use strict';
// Community edition first-run panel on the home page: shows which AI CLIs are
// installed and routes to the account center for official sign-in.
(() => {
  if (!require('../core/distribution').community) return;
  const { ipcRenderer, shell, clipboard } = require('electron');
  const IS_DARWIN = process.platform === 'darwin';
  const GUIDE = 'https://code.claude.com/docs/en/setup';
  // 打包态 renderer 在 app.asar 里；源码态 __dirname 是仓库 renderer/。
  const IS_PACKAGED = /app\.asar([\\/]|$)/.test(__dirname);
  const SOURCE_INSTALL_CMD = './scripts/install-provider.sh claude';

  // macOS 没有 Git for Windows / PowerShell 那一套。安装说明直接给本仓库的
  // install-provider.sh 用法，并保留官方文档入口；不复用 Windows 文案。
  function showMacGuide() {
    document.getElementById('community-mac-guide')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'community-mac-guide';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'macOS 安装说明');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.38);padding:24px;';
    const card = document.createElement('div');
    card.style.cssText = 'width:min(520px,92vw);background:var(--surface-overlay,#fff);color:var(--fg-strong,#1f2328);border:1px solid var(--border-mid,#d8dee4);border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.3);padding:20px 22px;font-size:13.5px;line-height:1.7;';
    // 打包态安装脚本随 App 在 Resources/scripts/；源码态在仓库根 scripts/。不假定用户在源码根目录。
    const installCmd = IS_PACKAGED
      ? `"${process.resourcesPath}/scripts/install-provider.sh" claude`
      : SOURCE_INSTALL_CMD;
    const installHint = IS_PACKAGED
      ? 'Hub 会复用这台 Mac 上已经装好的官方 CLI。没有装时，打开「终端」，运行下面的命令（安装脚本随 App 附带）：'
      : 'Hub 会复用这台 Mac 上已经装好的官方 CLI。没有装时，在 Hub 源码目录打开「终端」，运行：';
    card.innerHTML = '<h3 style="margin:0 0 8px;font-size:15px;">macOS 安装说明</h3>'
      + `<p style="margin:0 0 10px;">${installHint}</p>`
      + '<pre id="community-mac-cmd" style="margin:0 0 10px;padding:10px 12px;border-radius:8px;background:rgba(128,128,128,.12);font-family:ui-monospace,Menlo,monospace;font-size:12.5px;overflow:auto;"></pre>'
      + '<p style="margin:0 0 6px;">把 <code>claude</code> 换成 <code>codex</code> 或 <code>gemini</code> 可装另外两家。装完回到首页点「重新检测」，再到账号中心完成官方登录。</p>'
      + '<p style="margin:0 0 14px;color:var(--fg-muted,#656d76);">安装过程会联网下载官方安装脚本；不需要 Git Bash，也不需要 PowerShell。</p>'
      + '<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">'
      + '<button type="button" id="community-mac-copy" style="padding:6px 12px;border-radius:7px;border:1px solid var(--border-mid,#d8dee4);background:transparent;color:inherit;cursor:pointer;">复制命令</button>'
      + '<button type="button" id="community-mac-docs" style="padding:6px 12px;border-radius:7px;border:1px solid var(--border-mid,#d8dee4);background:transparent;color:inherit;cursor:pointer;">官方安装文档</button>'
      + '<button type="button" id="community-mac-close" style="padding:6px 14px;border-radius:7px;border:0;background:var(--brand,#3478f6);color:#fff;cursor:pointer;">知道了</button>'
      + '</div>';
    card.querySelector('#community-mac-cmd').textContent = installCmd;
    overlay.append(card);
    overlay.addEventListener('click', event => { if (event.target === overlay) overlay.remove(); });
    card.querySelector('#community-mac-close').onclick = () => overlay.remove();
    card.querySelector('#community-mac-copy').onclick = () => {
      clipboard.writeText(installCmd);
      card.querySelector('#community-mac-copy').textContent = '已复制';
    };
    card.querySelector('#community-mac-docs').onclick = () => shell.openExternal(GUIDE);
    document.body.append(overlay);
  }

  function openGuide() {
    if (IS_DARWIN) {
      const path = require('path'), fs = require('fs');
      const candidates = [path.join(__dirname, '..', 'docs', 'MACOS.md')];
      // 打包态 docs 被平铺映射为 extraResources 的 guides/（没有 guides/docs/ 这一层）。
      if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'guides', 'MACOS.md'));
      const guide = candidates.find(p => fs.existsSync(p));
      if (guide) { void shell.openPath(guide); return; }
      showMacGuide();
      return;
    }
    shell.openExternal(GUIDE);
  }

  function init() {
    // Own stylesheet goes before the controls layer, which must stay last.
    if (!document.getElementById('community-style')) {
      const link = Object.assign(document.createElement('link'), { id: 'community-style', rel: 'stylesheet', href: 'community.css' });
      const controls = document.getElementById('controls-layer');
      if (controls) controls.before(link); else document.head.append(link);
    }
    // Sits under the two "new session / new group" cards on the home page.
    // tests/unit-community-export.test.js checks this anchor exists in the exported page.
    const host = document.querySelector('.home-welcome-body');
    if (!host || document.getElementById('community-setup')) return;
    const section = document.createElement('section');
    section.id = 'community-setup';
    section.setAttribute('aria-label', '快速开始');
    section.innerHTML = '<div class="community-setup-text"><h2>连接你的 AI</h2>'
      + '<p>使用这台电脑上你自己的账号，已有的 CLI 登录可直接复用。</p></div>'
      + '<div id="community-providers" role="status">正在检查安装情况…</div>'
      + '<div class="community-setup-actions"><button id="community-accounts" type="button">登录 / 检查账号</button>'
      + '<button id="community-refresh" type="button">重新检测</button>'
      + `<button id="community-guide" type="button">${IS_DARWIN ? 'macOS 安装说明' : '安装说明'}</button></div>`
      + '<p id="community-advisory" class="community-setup-note" hidden></p>';
    host.append(section);
    section.querySelector('#community-accounts').onclick = () => document.getElementById('btn-rail-accounts')?.click();
    // 没有账号页的发行版（公司纯净版）不显示这个按钮。
    if (!require('../core/distribution').featureEnabled('accounts')) section.querySelector('#community-accounts').remove();
    section.querySelector('#community-guide').onclick = openGuide;
    async function refresh() {
      const target = section.querySelector('#community-providers');
      const advisory = section.querySelector('#community-advisory');
      const button = section.querySelector('#community-refresh');
      button.disabled = true;
      try {
        const result = await ipcRenderer.invoke('community:setup');
        target.replaceChildren();
        for (const provider of result.providers) {
          const item = document.createElement('span');
          item.className = 'community-provider';
          item.dataset.provider = provider.id;
          item.dataset.installed = provider.installed ? '1' : '0';
          item.textContent = provider.name + (provider.installed ? ' · 已安装' : ' · 未安装');
          if (!provider.installed) {
            const install = document.createElement('button');
            install.type = 'button';
            install.textContent = '安装';
            install.setAttribute('aria-label', '安装 ' + provider.name);
            install.onclick = () => shell.openExternal(provider.docs);
            item.append(' ', install);
          }
          target.append(item);
        }
        // 主进程的检查在 Windows 上才会给出 Git Bash / PowerShell 策略提示；
        // macOS 再挡一层，避免旧版本或公司版把 Windows 文案带到 Mac 上。
        const notes = (Array.isArray(result.advisories) ? result.advisories : [])
          .filter(note => !IS_DARWIN || !/Git for Windows|Git Bash|PowerShell 策略/.test(note));
        advisory.textContent = notes.join(' ');
        advisory.hidden = !notes.length;
      } catch (error) { target.textContent = '检测失败：' + error.message; }
      finally { button.disabled = false; }
    }
    section.querySelector('#community-refresh').onclick = refresh;
    void refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
