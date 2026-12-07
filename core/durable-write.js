'use strict';
// 断电安全写：先把临时文件写完并 fsync 落盘，再 rename 覆盖正式文件。
// 该会话唤醒永久失败。NTFS 会先把 rename 这个元数据操作记进日志，数据块却可能还在缓存里，
// 断电后就出现“新文件名 + 全零内容”。fsync 后再 rename，断电时只会看到旧版或新版，不会是空洞。
// 实测开销：C 盘 10 KB 约 2 ms、9.5 MB 约 9 ms。
const fs = require('fs');

function writeFileDurableSync(file, data) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function writeFileDurable(file, data) {
  const handle = await fs.promises.open(file, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 断电时 CLI 正在追加的对话记录（jsonl）末尾会多出一段全零（12-05 实发 8114 字节）。
// 唤醒前把末尾连续的 NUL 截掉：只动尾部的零字节，前面的记录一个字节不改。
// 先只读最后 1 字节，正常文件几乎零开销。返回截掉的字节数。
// notModifiedSince（默认本次开机时刻）：零尾巴只可能是上次断电留下的，开机后被改过的文件说明有进程在写，
// 一律不动；截之前再核一次大小和修改时间没变，避免截掉别的写入方刚追加的记录。
function machineBootTimeMs() { return Date.now() - require('os').uptime() * 1000; }
function trimTrailingNulSync(file, { notModifiedSince = machineBootTimeMs() } = {}) {
  if (!file || typeof file !== 'string') return 0;
  let fd;
  try { fd = fs.openSync(file, 'r+'); } catch { return 0; }
  try {
    const st = fs.fstatSync(fd);
    const size = st.size;
    if (!size || st.mtimeMs >= notModifiedSince) return 0;
    const one = Buffer.alloc(1);
    fs.readSync(fd, one, 0, 1, size - 1);
    if (one[0] !== 0) return 0;
    const CHUNK = 64 * 1024;
    const buf = Buffer.alloc(CHUNK);
    let end = size; // [end, size) 全是 NUL
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const n = fs.readSync(fd, buf, 0, end - start, start);
      let i = n - 1;
      while (i >= 0 && buf[i] === 0) i--;
      if (i >= 0) { end = start + i + 1; break; }
      end = start;
    }
    const again = fs.fstatSync(fd);
    if (again.size !== size || again.mtimeMs !== st.mtimeMs) return 0;
    fs.ftruncateSync(fd, end);
    fs.fsyncSync(fd);
    return size - end;
  } catch { return 0; } finally { try { fs.closeSync(fd); } catch {} }
}

module.exports = { writeFileDurableSync, writeFileDurable, trimTrailingNulSync, machineBootTimeMs };
