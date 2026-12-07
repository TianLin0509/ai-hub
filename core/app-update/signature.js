'use strict';
// 版本清单签名（2026-11-28 队员版，Codex 审查要求）：latest.json 带 Ed25519 签名，公钥随发行标记（update.signingKey）打进程序。
// 清单里有每个包的大小和 sha256，签住清单就签住了所有包；服务器被人改了清单或换了包，客户端拒绝更新。
// 只有发行标记写了 signingKey 的版本才校验（队员版）；满血版、公司版没有这个字段，行为不变。
//
// 签名对象 = 去掉 signature 字段后、键名排序的 JSON（canonical），避免缩进、键序不同导致误判。
// { ..., "signature": { "alg": "ed25519", "keyId": "<公钥 SPKI 的 sha256 前 16 位>", "value": "<base64>" } }
const crypto = require('crypto');

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}

function signedBytes(manifest) {
  const { signature, ...rest } = manifest || {};
  return Buffer.from(canonical(rest), 'utf8');
}

function publicKeyObject(publicKeyB64) {
  const key = crypto.createPublicKey({ key: Buffer.from(String(publicKeyB64 || ''), 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('签名公钥不是 Ed25519');
  return key;
}

function keyIdOf(publicKeyB64) {
  return crypto.createHash('sha256').update(Buffer.from(String(publicKeyB64 || ''), 'base64')).digest('hex').slice(0, 16);
}

function signManifest(manifest, privateKey) {
  const key = typeof privateKey === 'string' || Buffer.isBuffer(privateKey) ? crypto.createPrivateKey(privateKey) : privateKey;
  const pub = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  const { signature, ...rest } = manifest;
  return { ...rest, signature: { alg: 'ed25519', keyId: keyIdOf(pub), value: crypto.sign(null, signedBytes(rest), key).toString('base64') } };
}

// 不通过就抛错（文字给界面显示）；通过返回 true。
function verifyManifestSignature(manifest, publicKeyB64) {
  const sig = manifest && manifest.signature;
  if (!sig || typeof sig !== 'object' || typeof sig.value !== 'string') throw new Error('签名校验失败：清单没有签名');
  if (sig.alg !== 'ed25519') throw new Error('签名校验失败：签名算法不对');
  if (sig.keyId !== keyIdOf(publicKeyB64)) throw new Error('签名校验失败：签名用的不是本版本认可的密钥');
  let ok = false;
  try { ok = crypto.verify(null, signedBytes(manifest), publicKeyObject(publicKeyB64), Buffer.from(sig.value, 'base64')); } catch (_) { ok = false; }
  if (!ok) throw new Error('签名校验失败：清单内容和签名对不上，可能被改动过');
  return true;
}

module.exports = { canonical, signedBytes, signManifest, verifyManifestSignature, keyIdOf, publicKeyObject };
