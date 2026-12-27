'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { ipInCidr, isValidCidr } = require('../src/net');
const { createApp } = require('../src/server');

test('IP 网段匹配', () => {
  assert.equal(isValidCidr('192.168.1.0/24'), true);
  assert.equal(ipInCidr('::ffff:192.168.1.88', '192.168.1.0/24'), true);
  assert.equal(ipInCidr('192.168.2.1', '192.168.1.0/24'), false);
});

test('分时段进度、请假互斥、变更规则和停用成员保留历史', async (context) => {
  const client = await setupServer();
  context.after(client.close);
  const login = await client.call('admin', 'POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  assert.equal(login.status, 200);
  const admin = (path, body) => client.call('admin', body ? 'POST' : 'GET', '/api/admin/' + path, body);
  await admin('members/import', { text: '甲\n乙' });
  await admin('settings', { mode: 'auto', requireLanIp: false });
  const first = await client.call('one', 'POST', '/api/login', { memberId: 1, doCheckin: true });
  assert.equal(first.data.status, 'normal');
  await admin('leaves', { memberId: 1, date: '2026-12-25', windowKey: 'all' });
  const morning = (await admin('overview')).data;
  assert.equal(morning.stats.signedCount, 1);
  assert.equal(morning.stats.leaveCount, 0);
  client.setClock('2026-12-25T14:01:00');
  const afternoon = (await admin('overview')).data;
  assert.equal(afternoon.stats.signedCount, 0);
  assert.equal(afternoon.stats.leaveCount, 1);
  assert.deepEqual(afternoon.stats.unsignedNames, ['乙']);
  const automatic = await client.call('one', 'GET', '/api/status');
  assert.equal(automatic.data.autoSigned.already, false);
  assert.equal((await admin('overview')).data.stats.leaveCount, 0);
  client.setClock('2026-12-25T17:00:00');
  await admin('members/status', { id: 1, active: false });
  await admin('members/import', { text: '丙' });
  await admin('settings', { windows: [{ key: 'am', label: '新早签', start: '08:00', end: '08:10', grace: 0 }] });
  const history = (await admin('summary')).data;
  assert.equal(history.perMember.length, 2);
  assert.equal(history.perMember[0].normal, 2);
  assert.equal(history.perMember[1].absent, 2);
  const csv = (await admin('export.csv')).data;
  assert.match(csv, /甲,上午,正常/);
  assert.match(csv, /甲,下午,正常/);
});

test('改密重启后不恢复初始密码，管理会话及设备凭证按期撤销', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-session-'));
  let clock = new Date('2026-12-25T08:00:00');
  const options = { dbPath: path.join(dir, 'local.db'), adminPass: crypto.randomUUID(), nowFn: () => clock };
  let server = createApp(options);
  context.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = server.store.createAdminSession('admin');
  const newPass = crypto.randomUUID();
  server.store.setAdminPass('admin', newPass);
  assert.ok(!server.store.sessionAdmin(session));
  await server.close();
  server = createApp(options);
  const store = server.store;
  assert.ok(store.verifyAdminPass('admin', newPass));
  assert.ok(!store.verifyAdminPass('admin', options.adminPass));
  const second = store.createAdminSession('admin');
  const id = store.addMember('签到测试');
  const oldDevice = crypto.randomUUID();
  store.recordCheckin(id, oldDevice, '2026-12-25', 'am', '127.0.0.1');
  store.generateMissingPasses();
  assert.equal(store.getMemberByDeviceToken(oldDevice), null);
  const device = crypto.randomUUID();
  store.recordCheckin(id, device, '2026-12-25', 'am', '127.0.0.1');
  clock = new Date('2026-12-25T20:00:00');
  assert.ok(!store.sessionAdmin(second));
  assert.ok(store.getMemberByDeviceToken(device));
  clock = new Date('2027-07-01T20:00:00');
  assert.equal(store.getMemberByDeviceToken(device), null);
});

test('扫码入场凭证：码过期后仍可在入场时限内签到，手动刷新全场作废', async (t) => {
  const ctx = await setupServer();
  t.after(ctx.close);
  await ctx.call('admin', 'POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  await ctx.call('admin', 'POST', '/api/admin/members/import', { text: '钱七,2468' });
  await ctx.call('admin', 'POST', '/api/admin/settings', {
    mode: 'qr', qrTtlSec: 10, passTtlSec: 300,
    allowedCidrs: ['192.168.10.0/24'],
    windows: [{ key: 'am', label: '早签', start: '08:00', end: '08:50', grace: 10 }]
  });

  const info = await ctx.call('admin', 'GET', '/api/qr-info');
  const k = new URL(info.data.url).searchParams.get('k');
  // 第 1 次带有效码打开页面拿到入场 Cookie
  const headers = { 'x-forwarded-for': '192.168.10.41' };
  const first = await ctx.call('q7', 'GET', '/api/status?k=' + encodeURIComponent(k), null, headers);
  assert.equal(first.data.qrValid, true);
  assert.equal(first.data.scanPassToken, undefined);
  assert.match(first.headers.getSetCookie()[0], /scan_pass=.*HttpOnly/);
  ctx.setClock('2026-12-25T08:20:40');
  const after = await ctx.call('q7', 'GET', '/api/status', null, headers);
  assert.equal(after.data.qrValid, true);
  assert.equal(after.data.qrFromPass, true);
  const signed = await ctx.call('q7', 'POST', '/api/login', { memberId: 1, pass: '2468', doCheckin: true }, headers);
  assert.equal(signed.status, 200);
  await ctx.call('admin', 'POST', '/api/admin/qr/refresh');
  assert.equal((await ctx.call('q7', 'GET', '/api/status', null, headers)).data.qrValid, false);
});

async function setupServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-checkin-test-'));
  let clock = new Date('2026-12-25T08:20:00');
  const app = createApp({
    dbPath: path.join(dir, 'test.db'),
    adminPass: 'admin-secret',
    trustProxy: true,
    nowFn: () => new Date(clock.getTime())
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const jars = {};

  async function call(who, method, apiPath, body, headers = {}) {
    const res = await fetch(base + apiPath, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...(jars[who] ? { cookie: jars[who] } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      const merged = {};
      for (const part of `${jars[who] || ''},${setCookies.map((c) => c.split(';')[0]).join(',')}`.split(',')) {
        const eq = part.trim().indexOf('=');
        if (eq > 0) merged[part.trim().slice(0, eq)] = part.trim().slice(eq + 1);
      }
      jars[who] = Object.entries(merged).filter(([, v]) => v !== '' && !v.endsWith('=""')).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text(), headers: res.headers };
  }

  return {
    app, base, call,
    setClock: (s) => { clock = new Date(s); },
    close: async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

test('动态二维码有效期、手动刷新作废、权限保护与扫码签到', async (t) => {
  const ctx = await setupServer();
  t.after(ctx.close);

  // 未登录拿不到二维码
  assert.equal((await ctx.call('anon', 'GET', '/api/qr-info')).status, 401);
  assert.equal((await ctx.call('anon', 'GET', '/qr')).status, 302);
  assert.equal((await ctx.call('anon', 'GET', '/api/board')).status, 401);
  assert.equal((await ctx.call('anon', 'GET', '/board')).status, 302);

  await ctx.call('admin', 'POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  await ctx.call('admin', 'POST', '/api/admin/members/import', { text: '张三,1234\n李四' });
  await ctx.call('admin', 'POST', '/api/admin/settings', {
    allowedCidrs: ['192.168.10.0/24'],
    windows: [{ key: 'am', label: '早签', start: '08:00', end: '08:30', grace: 15 }],
    qrTtlSec: 60
  });

  // 获取当前二维码 token
  let info = await ctx.call('admin', 'GET', '/api/qr-info');
  assert.equal(info.status, 200);
  const t1 = new URL(info.data.url).searchParams.get('k');
  assert.ok(t1);

  const firstLogin = { memberId: 1, pass: '1234', doCheckin: true };
  let res = await ctx.call('zs', 'POST', '/api/login', firstLogin, { 'x-forwarded-for': '192.168.10.21' });
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'NEED_QR');
  assert.equal(ctx.app.store.listMembers()[0].device_code, null);

  // 带有效二维码签到成功
  res = await ctx.call('zs', 'POST', '/api/login', { ...firstLogin, qrToken: t1 }, { 'x-forwarded-for': '192.168.10.21' });
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'normal');

  // 李四在宽限内签到记为迟到
  ctx.setClock('2026-12-25T08:40:00');
  const freshInfo = await ctx.call('admin', 'GET', '/api/qr-info');
  const tFresh = new URL(freshInfo.data.url).searchParams.get('k');
  res = await ctx.call('ls', 'POST', '/api/login', { memberId: 2, doCheckin: true, qrToken: tFresh }, { 'x-forwarded-for': '192.168.10.22' });
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'late');
  const retry = await ctx.call('zs', 'POST', '/api/checkin', { qrToken: tFresh }, { 'x-forwarded-for': '192.168.10.23' });
  assert.equal(retry.data.status, 'normal');
  assert.equal(retry.data.myCheckins[0].ip, '192.168.10.21');
  assert.equal(new Date(retry.data.myCheckins[0].ts).getMinutes(), 20);

  // 超过宽限时间（08:46 > 08:30+15）拒绝签到
  ctx.setClock('2026-12-25T08:46:00');
  res = await ctx.call('ls', 'POST', '/api/checkin', { qrToken: t1 }, { 'x-forwarded-for': '192.168.10.22' });
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'OUTSIDE_WINDOW');

  // 非签到时段拒绝
  ctx.setClock('2026-12-25T11:00:00');
  res = await ctx.call('zs', 'POST', '/api/checkin', { qrToken: t1 }, { 'x-forwarded-for': '192.168.10.21' });
  assert.equal(res.data.code, 'OUTSIDE_WINDOW');

  // 回时段内，但把有效期设为 10 秒测试到期失效
  ctx.setClock('2026-12-25T08:25:10');
  await ctx.call('admin', 'POST', '/api/admin/settings', { qrTtlSec: 10 });
  info = await ctx.call('admin', 'GET', '/api/qr-info');
  const t2 = new URL(info.data.url).searchParams.get('k');
  // 裸请求（不带入场凭证 Cookie）：第 1 秒有效，12 秒后过期
  const bareStatus = async (token) => (await fetch(`${ctx.base}/api/status?k=${encodeURIComponent(token)}`, { headers: { 'x-forwarded-for': '192.168.10.21' } })).json();
  assert.equal((await bareStatus(t2)).qrValid, true);
  ctx.setClock('2026-12-25T08:25:22');
  assert.equal((await bareStatus(t2)).qrValid, false);

  // 手动刷新立即作废当前时段旧码
  ctx.setClock('2026-12-25T08:25:03');
  info = await ctx.call('admin', 'GET', '/api/qr-info');
  const oldToken = new URL(info.data.url).searchParams.get('k');
  await ctx.call('admin', 'POST', '/api/admin/qr/refresh');
  res = await ctx.call('zs', 'GET', `/api/status?k=${encodeURIComponent(oldToken)}`);
  assert.equal(res.data.qrValid, false);
});

test('联网自动签模式、暂停开关、请假标记与出勤统计导出', async (t) => {
  const ctx = await setupServer();
  t.after(ctx.close);
  await ctx.call('admin', 'POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  await ctx.call('admin', 'POST', '/api/admin/members/import', { text: '王五\n赵六\n孙七' });
  await ctx.call('admin', 'POST', '/api/admin/settings', {
    mode: 'auto',
    allowedCidrs: ['192.168.10.0/24'],
    windows: [{ key: 'am', label: '早签', start: '08:00', end: '09:00', grace: 0 }]
  });

  // 王五绑定设备
  let res = await ctx.call('ww', 'POST', '/api/login', { memberId: 1, doCheckin: true }, { 'x-forwarded-for': '192.168.10.31' });
  const devCookie = res.headers.getSetCookie().find((c) => c.startsWith('device_token=')).split(';')[0];
  ctx.setClock('2026-12-26T08:20:00');
  // 仅设备 Cookie 在组内网打开页面自动签
  const st = await (await fetch(ctx.base + '/api/status', { headers: { cookie: devCookie, 'x-forwarded-for': '192.168.10.31' } })).json();
  assert.equal(st.autoSigned.name, '王五');
  assert.equal(st.autoSigned.already, false);
  assert.equal(ctx.app.store.listCheckins({ date: st.date })[0].device_code, st.member.device_code);
  ctx.setClock('2026-12-25T08:20:00');

  // 暂停后不再自动签也不允许手动签
  await ctx.call('admin', 'POST', '/api/admin/settings', { openEnabled: false });
  const stPaused = await (await fetch(ctx.base + '/api/status', { headers: { cookie: devCookie, 'x-forwarded-for': '192.168.10.32' } })).json();
  assert.equal(stPaused.autoSigned, null);
  res = await ctx.call('ww', 'POST', '/api/checkin', {}, { 'x-forwarded-for': '192.168.10.32' });
  assert.equal(res.data.code, 'PAUSED');

  ctx.setClock('2026-12-25T09:01:00');
  await ctx.call('admin', 'POST', '/api/admin/leaves', { memberId: 2, date: '2026-12-25', windowKey: 'all', reason: '外出调研' });
  res = await ctx.call('admin', 'GET', '/api/admin/summary?from=2026-12-25&to=2026-12-25');
  const wu = res.data.perMember.find((m) => m.name === '王五');
  const zl = res.data.perMember.find((m) => m.name === '赵六');
  const sq = res.data.perMember.find((m) => m.name === '孙七');
  assert.equal(wu.normal, 1);
  assert.equal(zl.leave, 1);
  assert.equal(zl.absent, 0);
  assert.equal(sq.absent, 1);

  res = await ctx.call('admin', 'GET', '/api/admin/export-summary.csv?from=2026-12-25&to=2026-12-25');
  assert.ok(res.data.includes('出勤率') && res.data.includes('赵六'));
  res = await ctx.call('admin', 'GET', '/api/admin/export.csv?date=2026-12-25');
  assert.ok(res.data.includes('请假') && res.data.includes('外出调研'));
});

test('跨日请假、按场撤销、待签转缺签，汇总和明细只统计已开始场次', async context => {
  const client = await setupServer();
  context.after(client.close);
  const admin = (route, body) => client.call('admin', body ? 'POST' : 'GET', '/api/admin/' + route, body);
  await admin('login', { name: 'admin', password: 'admin-secret' });
  await admin('members/import', { text: '甲\n乙' });
  await admin('settings', { mode: 'auto' });
  const date = '2026-12-25';
  const to = '2026-12-26';
  const period = `?from=${date}&to=${to}`;
  const request = { memberId: 1, date, to, windowKey: 'all', reason: '调研' };
  assert.equal((await client.call('one', 'POST', '/api/login', { memberId: 1, doCheckin: true })).status, 200);
  assert.equal((await admin('leaves', request)).data.count, 3);
  assert.equal((await admin('leaves', { ...request, date: to, to: date })).status, 400);
  assert.equal((await admin('leaves', { memberId: 1, date, windowKey: 'am' })).status, 400);
  const slot = { memberId: 1, date: to, windowKey: 'pm' };
  await admin('leaves/remove', slot);
  const tomorrow = (await admin('overview?date=' + to)).data.leaves;
  assert.deepEqual(tomorrow.map(entry => entry.window_key), ['am']);
  await admin('leaves', { memberId: 1, date, windowKey: 'pm', reason: '=1+2,"备注"' });
  client.setClock('2026-12-25T09:10:00');
  const live = (await admin('summary' + period)).data;
  assert.equal(live.overall.pending, 1);
  assert.equal(live.overall.absent, 0);
  assert.equal(live.overall.rate, '100.0%');
  assert.equal(live.cells.length, 2);
  assert.match((await admin('export.csv' + period)).data, /乙,上午,待签/);
  client.setClock('2026-12-25T16:00:00');
  const summary = (await admin('summary' + period)).data;
  assert.deepEqual(summary.overall, { normal: 1, late: 0, pending: 0, leave: 1, absent: 2, total: 3, rate: '33.3%' });
  const csv = (await admin('export-summary.csv' + period)).data.split('\r\n');
  assert.deepEqual(csv.slice(1), ['甲,1,1,0,1,0,0,100.0%', '乙,2,0,0,0,2,0,0.0%']);
  const details = (await admin('export.csv' + period)).data;
  assert.equal(details.split('\r\n').length, 5);
  assert.match(details, /甲,下午,请假,,,"'=1\+2,""备注"""/);
  assert.match(details, /乙,下午,缺签/);
  assert.ok(!details.includes(to));
  assert.equal((await admin('export.csv?date=' + date + '&window=am')).data.split('\r\n').length, 3);
  assert.equal((await admin('export.csv?date=' + to)).status, 400);
  assert.equal((await admin('export-summary.csv?from=&to=' + date)).status, 400);
  await admin('leaves', { memberId: 2, date, windowKey: 'all' });
  const allLeave = (await admin('summary')).data.perMember[1];
  assert.equal(allLeave.total, 0);
  assert.equal(allLeave.leave, 2);
  assert.equal(allLeave.rate, '—');
});

test('浏览器和成员双向锁定，只有管理员可解绑，换机保留首签设备码', async context => {
  const client = await setupServer();
  context.after(client.close);
  const store = client.app.store;
  store.importMembers('甲,1234\n乙,5678');
  store.setMeta('mode', 'auto');
  const login = (browser, memberId, pass) => client.call(browser, 'POST', '/api/login', { memberId, pass, doCheckin: true });
  assert.equal((await client.call('phone', 'POST', '/api/login', { memberId: 1, pass: '1234' })).status, 400);
  assert.equal((await login('phone', 1, 'wrong')).status, 401);
  const first = await login('phone', 1, '1234');
  assert.equal(first.status, 200);
  assert.match(first.headers.getSetCookie()[0], /device_token=.*HttpOnly/);
  const code = (await client.call('phone', 'GET', '/api/status')).data.member.device_code;
  assert.match(code, /^[A-F0-9]{12}$/);
  assert.equal((await client.call('phone', 'POST', '/api/logout')).status, 404);
  assert.equal((await login('phone', 2, '5678')).data.code, 'DEVICE_BOUND');
  assert.equal((await login('other', 1, '1234')).data.code, 'MEMBER_BOUND');
  const unbind = who => client.call(who, 'POST', '/api/admin/members/unbind', { id: 1 });
  assert.equal((await unbind('phone')).status, 401);
  await client.call('admin', 'POST', '/api/admin/login', { name: 'admin', password: 'admin-secret' });
  assert.equal((await unbind('admin')).status, 200);
  assert.equal((await client.call('phone', 'POST', '/api/checkin')).status, 401);
  assert.equal((await login('other', 1, '1234')).status, 200);
  const report = (await client.call('admin', 'GET', '/api/admin/overview')).data;
  assert.equal(report.checkins.length, 1);
  assert.equal(report.checkins[0].device_code, code);
  assert.notEqual(report.members[0].device_code, code);
  assert.equal(report.members[1].device_code, null);
});

test('独立管理员只修改自己密码，不能以签到口令进入后台', async context => {
  const client = await setupServer();
  context.after(client.close);
  const store = client.app.store;
  const password = crypto.randomUUID();
  store.addAdmin('管理甲', password);
  store.addMember('管理甲', '5678');
  const login = (name, pass) => client.call(name, 'POST', '/api/admin/login', { name, password: pass });
  assert.equal((await login('管理甲', '5678')).status, 401);
  assert.equal((await login('管理甲', password)).status, 200);
  assert.equal((await login('admin', 'admin-secret')).status, 200);
  const next = crypto.randomUUID();
  await client.call('管理甲', 'POST', '/api/admin/settings', { newAdminPass: next, adminName: 'admin' });
  assert.equal((await client.call('管理甲', 'GET', '/api/admin/overview')).status, 401);
  assert.equal((await client.call('admin', 'GET', '/api/admin/overview')).data.adminName, 'admin');
  assert.equal((await login('管理甲', password)).status, 401);
  assert.equal((await login('管理甲', next)).status, 200);
});
