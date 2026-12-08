'use strict';
// Where Chrome keeps a profile's files differs by platform (2026-10-31, Mac): Windows moved
// the cookie database to <profile>/Network/Cookies, macOS and Linux keep it at <profile>/Cookies.
// Reading only the Windows path made every cookie login check on the Mac answer "signed out"
// and left "copy my logins to the AI browser" copying nothing.
const fs = require('fs');
const path = require('path');

const COOKIE_PATHS = [['Network', 'Cookies'], ['Cookies']];

// The profile's cookie database: whichever exists, else where this platform's Chrome writes it.
function cookieDb(profileDir) {
  if (process.platform === 'win32') return path.join(profileDir, 'Network', 'Cookies');
  for (const parts of COOKIE_PATHS) {
    const file = path.join(profileDir, ...parts);
    if (fs.existsSync(file)) return file;
  }
  return process.platform === 'win32' ? path.join(profileDir, 'Network', 'Cookies') : path.join(profileDir, 'Cookies');
}

// Whether a Chrome runs on this user-data-dir. Windows: Chrome holds <root>/lockfile exclusively,
// so only a write open reveals the hold. macOS / Linux: no exclusive lockfile; a running Chrome
// leaves the SingletonLock symlink "<host>-<pid>", held while that process is alive.
function profileHeld(root) {
  if (process.platform !== 'win32') {
    let target;
    try { target = fs.readlinkSync(path.join(root, 'SingletonLock')); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'EINVAL') return false; throw e; }
    const pid = Number(String(target).split('-').pop());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }
  try { fs.closeSync(fs.openSync(path.join(root, 'lockfile'), 'r+')); return false; }
  catch (e) {
    if (e.code === 'ENOENT') return false;
    if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') return true;
    throw e;
  }
}

module.exports = { cookieDb, profileHeld, COOKIE_PATHS };
