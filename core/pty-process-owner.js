'use strict';

// Record immediately after native spawn, before yielding to any exit callback.
// A shutdown-time observation is too late: the PID may already be recycled.
const owners = new WeakMap();
function recordPtySpawn(pty) {
  const pid = Number(pty?.pid);
  if (Number.isSafeInteger(pid) && pid > 0 && !owners.has(pty)) {
    owners.set(pty, Object.freeze({ pty, pid, observedAt: Date.now() }));
  }
  return pty;
}
function ptyProcessOwner(pty) {
  // 直接起 agy 的终端（core/agy-pty-launch）会重开子进程：归属按当前子进程查。
  return owners.get(pty?.isCliProvider ? pty.pty : (pty?.hubLaunchInner || pty));
}
module.exports = { recordPtySpawn, ptyProcessOwner };
