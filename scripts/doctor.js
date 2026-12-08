'use strict';
// Source-install diagnostic. Exit 0 = runtime complete, 2 = something required is
// missing, 1 = the diagnostic itself failed. Never reads credentials.
function loadCommunitySetup() {
  // 源码树里跑：scripts/ 与 core/ 同级。
  try { return require('../core/community-setup'); }
  catch (error) { if (!error || error.code !== 'MODULE_NOT_FOUND') throw error; }
  // 打包态：scripts 在 extraResources（Resources/scripts），core 在 app.asar 里，
  // 只有在 Electron 的 asar 可读环境（ELECTRON_RUN_AS_NODE=1 跑本脚本）才读得到。
  try { return require('../app.asar/core/community-setup'); }
  catch (error) { if (!error || error.code !== 'MODULE_NOT_FOUND') throw error; }
  return null;
}
try {
  const setup = loadCommunitySetup();
  if (!setup) {
    console.log(JSON.stringify({ schemaVersion: 2, ready: false,
      error: '未找到 core/community-setup：请在源码目录运行 `node scripts/doctor.js`，或经打包版 Electron 用 `ELECTRON_RUN_AS_NODE=1 "<App>/Contents/MacOS/AI Hub" "<App>/Contents/Resources/scripts/doctor.js"` 运行。' }));
    process.exitCode = 1;
  } else {
    const result = setup.inspectSetup({ probePolicy: process.platform === 'win32' });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ready ? 0 : 2;
  }
} catch (error) {
  console.log(JSON.stringify({ schemaVersion: 2, ready: false, error: error.message }));
  process.exitCode = 1;
}
