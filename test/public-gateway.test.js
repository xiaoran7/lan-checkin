'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createApp } = require('../src/server');

test('服务器在公网：二维码用公网地址，目标 Wi-Fi 公网出口 IP 白名单决定能否签到', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-checkin-gw-'));
  const app = createApp({
    dbPath: path.join(dir, 'test.db'),
    adminPass: 'admin-secret',
    trustProxy: true,
    nowFn: () => new Date('2026-12-25T08:20:00')
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${addr.port}`;
  let adminCookie = '';

  async function call(method, p, body, cookie = '', ip = '127.0.0.1') {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), 'x-forwarded-for': ip },
      body: body ? JSON.stringify(body) : undefined
    });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    return { status: res.status, sc, data: await res.json() };
  }

  const login = await call('POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  adminCookie = login.sc[0].split(';')[0];
  await call('POST', '/api/admin/members/import', { text: '甲,111\n乙,222' }, adminCookie);
  await call('POST', '/api/admin/settings', {
    windows: [{ key: 'am', label: '早签', start: '08:00', end: '09:00', grace: 0 }]
  }, adminCookie);

  const badUrl = await call('POST', '/api/admin/settings', { allowedCidrs: ['192.0.2.1/32'], publicBaseUrl: 'https://check.example.com/subpath' }, adminCookie);
  assert.equal(badUrl.status, 400);
  assert.ok(!app.store.getSettings().allowedCidrs.includes('192.0.2.1/32'));

  const okSet = await call('POST', '/api/admin/settings', {
    publicBaseUrl: 'https://check.example.com/',
    allowedCidrs: ['203.0.113.45/32'],
    requireLanIp: true,
    requirePersonalPass: true
  }, adminCookie);
  assert.equal(okSet.status, 200);

  const qr = await call('GET', '/api/qr-info', null, adminCookie);
  assert.ok(qr.data.url.startsWith('https://check.example.com/?k='), qr.data.url);
  const k = new URL(qr.data.url).searchParams.get('k');

  const targetStatus = await call('GET', '/api/status', null, '', '203.0.113.45');
  assert.equal(targetStatus.data.networkOk, true);
  const ov = await call('GET', '/api/admin/overview', null, adminCookie);
  assert.ok(ov.data.recentClientIps.some((r) => r.ip === '203.0.113.45'));

  const good = await call('POST', '/api/login', { name: '甲', pass: '111', doCheckin: true, qrToken: k }, '', '203.0.113.45');
  assert.equal(good.status, 200, JSON.stringify(good.data));

  const wrongNet = await call('POST', '/api/login', { name: '乙', pass: '222', doCheckin: true, qrToken: k }, '', '198.51.100.9');
  assert.equal(wrongNet.status, 403);
  assert.equal(wrongNet.data.code, 'OUTSIDE_NETWORK');

  const bindRes = await call('POST', '/api/login', { name: '乙', pass: '222', doCheckin: false }, '', '198.51.100.9');
  assert.equal(bindRes.status, 403);
  assert.equal(bindRes.sc.length, 0);
  const outside = await call('GET', '/api/status?k=' + k, null, '', '198.51.100.9');
  assert.equal(outside.sc.length, 0);
  assert.equal(outside.data.qrValid, false);
  assert.deepEqual(outside.data.memberOptions, []);
  assert.equal(outside.data.allowedCidrs, undefined);
  const inside = await call('GET', '/api/status?k=' + k, null, '', '203.0.113.45');
  assert.equal(inside.data.memberOptions.length, 2);
  const board = await call('GET', '/api/board', null, adminCookie);
  assert.deepEqual(board.data.signedNames, ['甲']);
  assert.equal(board.data.checkins, undefined);
  assert.equal(board.data.settings.allowedCidrs, undefined);
  assert.equal(board.data.recentClientIps, undefined);
});
