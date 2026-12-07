'use strict';
// Native lifecycle evidence only. No credentials, network calls or model content.
const fs = require('fs');
function resolveHookTarget(env = process.env) {
  const identityFile = typeof env?.AI_HUB_SESSION_IDENTITY_FILE === 'string' ? env.AI_HUB_SESSION_IDENTITY_FILE.trim() : '';
  if (identityFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(identityFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { file: '', hubSessionId: '' };
      return {
        file: typeof parsed.antigravityEventsFile === 'string' ? parsed.antigravityEventsFile : '',
        hubSessionId: typeof parsed.antigravitySessionId === 'string' ? parsed.antigravitySessionId : '',
      };
    } catch {
      return { file: '', hubSessionId: '' };
    }
  }
  return {
    file: env.AI_HUB_ANTIGRAVITY_EVENTS_FILE || '',
    hubSessionId: env.AI_HUB_ANTIGRAVITY_SESSION_ID || '',
  };
}
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const { file, hubSessionId } = resolveHookTarget(process.env);
    if (file && hubSessionId) {
      const v = JSON.parse(raw);
      const event = {event:process.argv[2], hubSessionId, observedAt:Date.now(),
        conversationId:v.conversationId, transcriptPath:v.transcriptPath, workspacePaths:v.workspacePaths,
        modelName:v.modelName, invocationNum:v.invocationNum, executionNum:v.executionNum,
        fullyIdle:v.fullyIdle, terminationReason:v.terminationReason, error:v.error};
      fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf8');
    }
    process.stdout.write('{}');
  } catch (error) {
    process.stderr.write('AI Hub lifecycle capture failed: ' + error.message + '\n');
    process.stdout.write('{}');
    process.exitCode = 1;
  }
});
