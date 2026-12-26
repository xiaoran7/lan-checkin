'use strict';
const crypto = require('node:crypto');

function signPayload(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('hex').slice(0, 24);
}

function issueQrToken(store, nowMs, ttlSec, scope) {
  const epoch = Math.floor(nowMs / 1000 / ttlSec);
  const expiresAt = (epoch + 1) * ttlSec * 1000;
  const gen = Number(store.getMeta('qr_gen') || 0);
  const sig = signPayload(store.getQrSecret(), `qr:${scope}:${epoch}:${gen}`);
  return { token: `${epoch}.${gen}.${sig}`, expiresAt, remainingSec: Math.max(0, Math.ceil((expiresAt - nowMs) / 1000)) };
}

function verifyQrToken(store, token, nowMs, ttlSec, scope) {
  if (!token || typeof token !== 'string') return { ok: false, reason: '缺少二维码令牌，请扫现场最新二维码' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: '二维码格式不正确' };
  const [epochStr, genStr, sig] = parts;
  const epoch = Number(epochStr);
  const gen = Number(genStr);
  if (!Number.isInteger(epoch) || !Number.isInteger(gen)) return { ok: false, reason: '二维码格式不正确' };
  const curGen = Number(store.getMeta('qr_gen') || 0);
  const expected = signPayload(store.getQrSecret(), `qr:${scope}:${epoch}:${gen}`);
  if (!/^[0-9a-f]{24}$/.test(sig) || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { ok: false, reason: '二维码无效，请扫现场最新二维码' };
  }
  const issuedAt = epoch * ttlSec * 1000;
  const expiresAt = issuedAt + ttlSec * 1000;
  if (gen !== curGen || nowMs < issuedAt - 5000 || nowMs >= expiresAt) {
    return { ok: false, reason: '二维码已过期或被刷新，请扫现场最新二维码' };
  }
  return { ok: true, expiresAt };
}


function issueAccessPass(store, nowMs, passTtlSec, scope) {
  const expiresAt = nowMs + passTtlSec * 1000;
  const expSec = String(Math.floor(expiresAt / 1000));
  const gen = String(Number(store.getMeta('qr_gen') || 0));
  const sig = signPayload(store.getQrSecret(), 'pass:' + scope + ':' + expSec + ':' + gen);
  return { token: expSec + '.' + gen + '.' + sig, expiresAt };
}

function verifyAccessPass(store, token, nowMs, scope) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, genStr, sig] = parts;
  const exp = Number(expStr) * 1000;
  if (!/^\d+$/.test(expStr) || !/^\d+$/.test(genStr) || !Number.isFinite(exp) || nowMs >= exp) return false;
  const curGen = Number(store.getMeta('qr_gen') || 0);
  if (Number(genStr) !== curGen) return false;
  const expected = signPayload(store.getQrSecret(), 'pass:' + scope + ':' + expStr + ':' + genStr);
  return /^[0-9a-f]{24}$/.test(sig) && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

module.exports = { issueQrToken, verifyQrToken, issueAccessPass, verifyAccessPass };
