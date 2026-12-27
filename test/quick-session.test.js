'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createApp } = require('../src/server');

test('一键临时开放时段、目标 Wi-Fi 名提示与批量生成口令', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-checkin-temp-'));
  let clock = new Date('2026-12-25T22:30:00');
  const app = createApp({
    dbPath: path.join(dir, 'test.db'),
    adminPass: 'admin-secret',
    trustProxy: true,
    nowFn: () => new Date(clock.getTime())
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${addr.port}`;
  let cookie = '';

  async function call(method, p, body, ck = '', ip = '203.0.113.50') {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(ck ? { cookie: ck } : {}), 'x-forwarded-for': ip },
      body: body ? JSON.stringify(body) : undefined
    });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    return { status: res.status, sc, data: await res.json() };
  }

  const login = await call('POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  cookie = login.sc[0].split(';')[0];
  await call('POST', '/api/admin/members/import', { text: '张三\n李四,8899' }, cookie);

  const assigned = await call('POST', '/api/admin/members/gen-pass', {}, cookie);
  assert.equal(assigned.data.assigned.length, 1);
  assert.match(assigned.data.assigned[0].pass, /^\d{4}$/);

  await call('POST', '/api/admin/settings', { requireLanIp: false, requirePersonalPass: true }, cookie);

  const info0 = await call('GET', '/api/qr-info', null, cookie);
  const k0 = new URL(info0.data.url).searchParams.get('k');
  const noTime = await call('POST', '/api/login', { name: '李四', pass: '8899', doCheckin: true, qrToken: k0 });
  assert.equal(noTime.data.code, 'OUTSIDE_WINDOW');

  await call('POST', '/api/admin/settings', { tempSessionMin: 15, targetWifiSsid: 'Lab-WiFi_5G' }, cookie);
  const info = await call('GET', '/api/qr-info', null, cookie);
  const k = new URL(info.data.url).searchParams.get('k');
  const st = await call('GET', `/api/status?k=${encodeURIComponent(k)}`);
  assert.match(st.data.currentWindow.key, /^temp-/);
  assert.equal(st.data.targetWifiSsid, 'Lab-WiFi_5G');

  const okRes = await call('POST', '/api/login', { name: '张三', pass: assigned.data.assigned[0].pass, doCheckin: true, qrToken: k });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.data));

  clock = new Date('2026-12-25T22:46:00');
  const info2 = await call('GET', '/api/qr-info', null, cookie);
  const k2 = new URL(info2.data.url).searchParams.get('k');
  const after = await call('POST', '/api/login', { name: '李四', pass: '8899', doCheckin: true, qrToken: k2 });
  assert.equal(after.data.code, 'OUTSIDE_WINDOW');

  const sum = await call('GET', '/api/admin/summary?from=2026-12-25&to=2026-12-25', null, cookie);
  assert.equal(sum.status, 200);
  assert.equal(sum.data.perMember[0].normal, 1);
  const oldPass = st.sc[0].split(';')[0];
  await call('POST', '/api/admin/settings', { tempSessionMin: 15, tempLabel: '复盘会' }, cookie);
  const second = await call('GET', '/api/status', null, oldPass);
  assert.notEqual(second.data.currentWindow.key, st.data.currentWindow.key);
  assert.equal(second.data.qrValid, false);
  const info3 = await call('GET', '/api/qr-info', null, cookie);
  const device = okRes.sc.find(value => value.startsWith('device_token=')).split(';')[0];
  const again = await call('POST', '/api/checkin', { qrToken: info3.data.token }, device);
  assert.equal(again.status, 200);
  assert.equal(again.data.myCheckins.length, 2);
  clock = new Date('2026-12-26T09:00:00');
  const report = await call('GET', '/api/admin/summary?from=2026-12-25&to=2026-12-26', null, cookie);
  const temp = report.data.cells.filter(cell => cell.window_key.startsWith('temp-'));
  assert.equal(temp.length, 4);
  assert.equal(temp.filter(cell => cell.status === 'normal').length, 2);
  assert.ok(temp.every(cell => cell.date === '2026-12-25'));
});
