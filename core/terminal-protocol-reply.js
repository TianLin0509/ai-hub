'use strict';
// xterm 经 onData 回给 PTY 的协议应答（DA1/DA2 设备属性、DSR 光标位置、OSC 10/11/12 颜色、焦点进出）。
// 它们是 PTY 里的程序（ConPTY、PSReadLine、CLI）自己发问后等的回答，不是用户按键：
// 交接闸门挡掉它们，新开的 PowerShell 会卡在 ESC[c / ESC[6n 上不出提示符、或把启动命令搅乱（m27 r1/r6，负责人 #1451）。
function isTerminalProtocolReply(data) {
  return typeof data === 'string' && /^(?:\x1b\](?:10|11|12);rgb:[0-9a-f/]+(?:\x07|\x1b\\)|\x1b\[[?>]?[\d;]*c|\x1b\[\d+;\d+R|\x1b\[[IO])+$/.test(data);
}
module.exports = { isTerminalProtocolReply };
