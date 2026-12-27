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
      for (const part of [...(jars[who] || '').split(';'), ...setCookies.map(cookie => cookie.split(';')[0])]) {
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

test('每日一进一出：准点关闭、分场扫码、漏签可签退、重复保留首次、次日重置', async context => {
  const client = await setupServer();
  context.after(client.close);
  client.setClock('2026-12-25T18:30:00');
  const admin = (route, body) => client.call('admin', body ? 'POST' : 'GET', '/api/admin/' + route, body);
  await admin('login', { name: 'admin', password: 'admin-secret' });
  const windows = [
    { key: 'evening_in', kind: 'in', label: '签到', start: '19:00', end: '20:00', grace: 0 },
    { key: 'evening_out', kind: 'out', label: '签退', start: '21:00', end: '22:00', grace: 0 }
  ];
  assert.equal((await admin('settings', { windows: windows.slice(1) })).status, 400);
  assert.equal((await admin('settings', { windows: [...windows].reverse() })).status, 400);
  assert.equal((await admin('settings', { windows, mode: 'qr' })).status, 200);
  await admin('members/import', { text: '甲\n乙' });
  const status = async (query = '') => (await client.call('phone', 'GET', '/api/status' + query)).data;
  const submit = (qrToken, note) => client.call('phone', 'POST', '/api/checkin', { qrToken, note });
  const qr = async () => (await client.call('admin', 'GET', '/api/qr-info')).data.token;
  client.setClock('2026-12-25T18:59:59');
  assert.equal((await status()).currentWindow, null);
  client.setClock('2026-12-25T19:00:00');
  assert.equal((await status()).closesAt, Date.parse('2026-12-25T20:00:00'));
  const first = await qr();
  assert.equal((await status('?k=' + encodeURIComponent(first))).qrValid, true);
  const arrival = await client.call('phone', 'POST', '/api/login', { memberId: 1, doCheckin: true, remember: true });
  assert.equal(arrival.data.message, '签到成功');
  client.setClock('2026-12-25T19:59:59');
  assert.equal((await submit(await qr())).data.myCheckins[0].ts, arrival.data.myCheckins[0].ts);
  for (const time of ['20:00:00', '20:59:59']) {
    client.setClock('2026-12-25T' + time);
    assert.equal((await submit(first)).data.code, 'OUTSIDE_WINDOW');
    assert.equal((await status()).currentWindow, null);
  }
  client.setClock('2026-12-25T21:00:00');
  assert.equal((await submit(first)).data.code, 'NEED_QR');
  const exit = await qr();
  const departure = await client.call('other', 'POST', '/api/login', { memberId: 2, doCheckin: true, qrToken: exit });
  assert.equal(departure.data.message, '签退成功');
  assert.deepEqual(departure.data.myCheckins.map(row => row.window_key), ['evening_out']);
  assert.ok(client.app.store.listMembers()[1].device_code);
  assert.equal((await submit(exit, '第一次')).data.message, '签退成功');
  client.setClock('2026-12-25T21:59:59');
  assert.equal((await submit(await qr(), '第二次')).data.myCheckins.length, 2);
  client.setClock('2026-12-25T22:00:00');
  assert.equal((await submit(exit)).data.code, 'OUTSIDE_WINDOW');
  const report = (await admin('export.csv?date=2026-12-25')).data;
  assert.match(report, /甲,签退,正常,2026-12-25 21:00:00,.*第一次/);
  assert.match(report, /乙,签到,缺签/);
  assert.match(report, /乙,签退,正常,2026-12-25 21:00:00/);
  await admin('settings', { mode: 'auto' });
  client.setClock('2026-12-26T21:00:00');
  assert.deepEqual((await status()).myCheckins, []);
  assert.equal((await submit()).data.message, '签退成功');
  client.setClock('2026-12-27T19:00:00');
  assert.equal((await status()).myCheckins.length, 1);
  client.setClock('2026-12-27T21:00:00');
  assert.equal((await status()).myCheckins.length, 1);
  assert.equal((await submit()).data.myCheckins.length, 2);
});

async function classFixture(context) {
  const client = await setupServer();
  context.after(client.close);
  client.setClock('2026-12-25T18:30:00');
  const admin = (route, body) => client.call('admin', body ? 'POST' : 'GET', '/api/admin/' + route, body);
  const login = () => admin('login', { name: 'admin', password: 'admin-secret' });
  await login();
  await admin('settings', { mode: 'qr', windows: [
    { key: 'arrival', kind: 'in', label: '签到', start: '19:00', end: '20:00', grace: 0 },
    { key: 'departure', kind: 'out', label: '签退', start: '21:00', end: '22:00', grace: 0 }
  ] });
  await admin('members/import', { text: '甲\n乙' });
  const rule = { memberId: 2, weekOne: '2026-12-21', until: '2027-01-15',
    days: ['even', 'none', 'none', 'none', 'odd', 'all', 'none'] };
  assert.equal((await admin('classes', rule)).status, 200);
  return { client, admin, login, rule };
}

test('教学周跨年、当天加课取消与恢复、请假随班、历史不被周课表覆盖', async context => {
  const { client, admin, login, rule } = await classFixture(context);
  const date = '2026-12-25';
  const onClass = async day => (await admin('classes?date=' + day)).data.members[1].late;
  const change = late => admin('classes', { memberId: 2, date, late });
  assert.equal((await client.call('anon', 'GET', '/api/admin/classes')).status, 401);
  assert.equal((await client.call('anon', 'POST', '/api/admin/classes', rule)).status, 401);
  assert.equal((await admin('classes', { ...rule, weekOne: '2026-12-22' })).status, 400);
  assert.equal((await admin('classes', { ...rule, memberId: 999 })).status, 400);
  assert.equal((await admin('classes', { date: '2026-12-24', memberId: 2, late: true })).status, 400);
  for (const [day, expected] of Object.entries({
    '2026-12-25': true, '2026-12-26': true, '2026-12-28': true, '2027-01-01': false,
    '2027-01-04': false, '2027-01-08': true, '2027-01-16': false
  })) assert.equal(await onClass(day), expected, day);
  await change(false);
  assert.equal(await onClass(date), false);
  await admin('leaves', { memberId: 2, date, windowKey: 'all', reason: '外出' });
  await change(null);
  assert.equal(await onClass(date), true);
  await admin('classes', { memberId: 1, date, late: true });
  assert.equal((await admin('classes')).data.members[0].late, true);
  await admin('classes', { memberId: 1, date, late: null });
  client.setClock(date + 'T20:20:00');
  assert.equal((await admin('summary')).data.overall.absent, 1);
  assert.equal((await admin('summary')).data.overall.leave, 0);
  client.setClock('2026-12-26T10:00:00');
  await login();
  await admin('classes', { ...rule, days: Array(7).fill('none') });
  assert.equal(await onClass('2026-12-26'), false);
  const history = (await admin('summary?date=' + date)).data;
  assert.equal(history.overall.leave, 2);
  assert.deepEqual(history.cells.filter(cell => cell.member_id === 2).map(cell => cell.label), ['晚课签到', '晚课签退']);
  assert.equal(history.perMember[1].total, 0);
});

test('同码分流、晚课边界、签退不受签到间隔限制、打卡锁班及按班次统计导出', async context => {
  const { client, admin } = await classFixture(context);
  const time = value => client.setClock('2026-12-25T' + value);
  const qr = async () => (await client.call('admin', 'GET', '/api/qr-info')).data.token;
  const scan = (who, token) => client.call(who, 'GET', '/api/status?k=' + token);
  const submit = async who => client.call(who, 'POST', '/api/checkin', { qrToken: await qr() });
  const bind = (who, memberId, qrToken) => client.call(who, 'POST', '/api/login', { memberId, qrToken, doCheckin: true });
  time('19:00:00');
  const first = await qr();
  assert.equal((await bind('late', 2, first)).data.code, 'OUTSIDE_WINDOW');
  assert.equal((await bind('regular', 1, first)).status, 200);
  time('20:39:59');
  assert.equal((await client.call('admin', 'GET', '/api/qr-info')).data.available, false);
  time('20:40:00');
  assert.deepEqual((await scan('late', await qr())).data.memberOptions.map(person => person.id), [2]);
  assert.equal((await submit('regular')).data.code, 'OUTSIDE_WINDOW');
  time('21:10:05');
  const shared = await qr();
  const entrance = (await scan('late', shared)).data;
  assert.equal(entrance.currentWindow.mixed, true);
  assert.deepEqual(entrance.memberOptions.map(person => person.kind), ['out', 'in']);
  assert.equal((await bind('late', 2)).data.status, 'normal');
  assert.equal((await client.call('regular', 'POST', '/api/checkin', { qrToken: shared })).data.message, '签退成功');
  assert.equal((await admin('classes', { memberId: 2, date: '2026-12-25', late: false })).status, 400);
  const board = (await client.call('admin', 'GET', '/api/board')).data;
  assert.equal(board.stats.expectedCount, 2);
  assert.equal(board.stats.signedCount, 2);
  time('21:15:00');
  assert.equal((await submit('late')).data.code, 'OUTSIDE_WINDOW');
  time('21:30:00');
  assert.equal((await client.call('late', 'POST', '/api/checkin')).data.code, 'NEED_QR');
  assert.equal((await submit('late')).data.message, '签退成功');
  assert.equal((await submit('late')).data.myCheckins.length, 2);
  time('22:00:00');
  assert.equal((await submit('late')).data.code, 'OUTSIDE_WINDOW');
  const summary = (await admin('summary')).data;
  assert.equal(summary.overall.normal, 4);
  assert.equal(summary.overall.total, 4);
  assert.equal(summary.perMember[1].classCount, 2);
  assert.equal(summary.overall.rate, '100.0%');
  assert.match((await admin('export-summary.csv')).data, /乙,2,2,0,0,0,0,100\.0%,2/);
  const csv = (await admin('export.csv?window=class%3Ain')).data;
  assert.match(csv, /乙,晚课签到,正常,2026-12-25 21:10:05/);
  assert.equal(csv.split('\r\n').length, 2);
});

test('全员晚课时只开放晚课时段，联网自动签到仍须手动签退', async context => {
  const { client, admin } = await classFixture(context);
  await admin('classes', { memberId: 1, date: '2026-12-25', late: true });
  await admin('settings', { mode: 'auto' });
  const status = async () => (await client.call('phone', 'GET', '/api/status')).data;
  client.setClock('2026-12-25T19:05:00');
  assert.equal((await status()).currentWindow, null);
  assert.equal((await client.call('admin', 'GET', '/api/qr-info')).data.available, false);
  client.setClock('2026-12-25T20:40:00');
  assert.equal((await status()).currentWindow.label, '晚课签到');
  assert.equal((await client.call('phone', 'POST', '/api/login', { memberId: 1, doCheckin: true, remember: true })).status, 200);
  client.setClock('2026-12-25T21:20:00');
  assert.equal((await status()).currentWindow, null);
  client.setClock('2026-12-25T21:30:00');
  assert.equal((await status()).myCheckins.length, 1);
  assert.equal((await client.call('phone', 'POST', '/api/checkin')).data.message, '签退成功');
  client.setClock('2026-12-26T19:00:00');
  assert.equal((await status()).autoSigned.window, '签到');
});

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
  let res = await ctx.call('ww', 'POST', '/api/login', { memberId: 1, doCheckin: true, remember: true }, { 'x-forwarded-for': '192.168.10.31' });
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
  assert.deepEqual(csv.slice(1), ['甲,1,1,0,1,0,0,100.0%,0', '乙,2,0,0,0,2,0,0.0%,0']);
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

test('旧库升级保留免登录，只锁定今天已打卡的浏览器，重启后继续生效', async context => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-checkin-upgrade-'));
  const options = { dbPath: path.join(dir, 'test.db'), adminPass: crypto.randomUUID(), nowFn: () => new Date('2026-12-26T19:30:00') };
  const { openDb } = require('../src/db');
  let store = openDb(options.dbPath, options.nowFn);
  context.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  store.importMembers('甲\n乙');
  const yesterday = crypto.randomUUID();
  const today = crypto.randomUUID();
  store.recordCheckin(1, yesterday, '2026-12-25', 'pm', '127.0.0.1');
  store.recordCheckin(2, today, '2026-12-26', 'pm', '127.0.0.1');
  const before = store.listCheckins({ from: '2026-12-25', to: '2026-12-26' });
  store.db.exec('ALTER TABLE device_tokens DROP COLUMN bound_on; ALTER TABLE device_tokens DROP COLUMN remembered');
  for (let attempt = 0; attempt < 2; attempt++) {
    store.close();
    store = openDb(options.dbPath, options.nowFn);
    assert.equal(store.getMemberByDeviceToken(yesterday).device_date, null);
    assert.equal(store.getMemberByDeviceToken(today).device_date, '2026-12-26');
    assert.equal(store.recordCheckin(2, crypto.randomUUID(), '2026-12-26', 'pm', '127.0.0.1'), null);
    assert.deepEqual(store.listCheckins({ from: '2026-12-25', to: '2026-12-26' }), before);
  }
  assert.equal(store.recordCheckin(1, crypto.randomUUID(), '2026-12-26', 'pm', '127.0.0.1'), true);
  assert.equal(store.getMemberByDeviceToken(yesterday), null);
});

test('按天锁定：次日换机后旧凭证失效，新浏览器签退，公共电脑零点释放', async context => {
  const { client, admin } = await classFixture(context);
  await admin('settings', { mode: 'auto' });
  const status = async who => (await client.call(who, 'GET', '/api/status')).data;
  const login = (who, memberId, remember = false) => client.call(who, 'POST', '/api/login', { memberId, remember, doCheckin: true });
  const submit = who => client.call(who, 'POST', '/api/checkin');
  client.setClock('2026-12-25T19:00:00');
  assert.equal((await login('phone', 1, true)).status, 200);
  const first = (await status('phone')).member;
  assert.equal(first.device_date, '2026-12-25');
  assert.equal((await login('computer', 1)).data.code, 'MEMBER_BOUND');
  assert.equal((await login('phone', 2)).data.code, 'DEVICE_BOUND');
  client.setClock('2026-12-25T21:00:00');
  assert.equal((await login('computer', 1)).data.code, 'MEMBER_BOUND');
  assert.equal((await submit('phone')).data.message, '签退成功');
  client.setClock('2026-12-26T00:00:00');
  assert.equal((await status('phone')).member.device_date, '2026-12-25');
  assert.equal((await login('computer', 1)).data.code, 'OUTSIDE_WINDOW');
  assert.equal((await status('phone')).member.device_code, first.device_code);
  client.setClock('2026-12-26T19:00:00');
  const second = await login('computer', 1);
  assert.equal(second.status, 200);
  assert.match(second.headers.getSetCookie()[0], /Max-Age=18000/);
  assert.equal((await status('phone')).member, null);
  assert.equal((await submit('phone')).status, 401);
  assert.notEqual((await status('computer')).member.device_code, first.device_code);
  client.setClock('2026-12-26T21:00:00');
  assert.equal((await login('phone', 1)).data.code, 'MEMBER_BOUND');
  assert.equal((await submit('computer')).data.message, '签退成功');
  assert.equal((await submit('computer')).data.myCheckins.length, 2);
  client.setClock('2026-12-26T23:59:59');
  assert.equal((await status('computer')).member.id, 1);
  client.setClock('2026-12-27T00:00:00');
  assert.equal((await status('computer')).member, null);
  client.setClock('2026-12-27T19:00:00');
  assert.equal((await login('computer', 2)).status, 200);
  assert.equal((await login('phone', 1)).status, 200);
  const past = client.app.store.listCheckins({ date: '2026-12-25' });
  assert.equal(past.length, 2);
  assert.ok(past.every(row => row.device_code === first.device_code));
});

test('取消记住不能当天换人，管理员可准许换机签退且保留原签到设备码', async context => {
  const { client, admin } = await classFixture(context);
  await admin('settings', { mode: 'auto' });
  const login = (who, memberId) => client.call(who, 'POST', '/api/login', { memberId, doCheckin: true, remember: true });
  client.setClock('2026-12-25T19:00:00');
  await login('phone', 1);
  assert.equal((await client.call('phone', 'POST', '/api/forget')).data.bound, true);
  assert.equal((await login('phone', 2)).data.code, 'DEVICE_BOUND');
  assert.equal((await login('computer', 1)).data.code, 'MEMBER_BOUND');
  assert.equal((await client.call('phone', 'GET', '/api/status')).data.member.remembered, 0);
  client.setClock('2026-12-25T21:00:00');
  await admin('members/unbind', { id: 1 });
  assert.equal((await login('computer', 1)).data.message, '签退成功');
  const rows = (await admin('overview')).data.checkins;
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].device_code, rows[1].device_code);
  client.setClock('2026-12-26T00:00:00');
  assert.equal((await client.call('computer', 'POST', '/api/forget')).data.bound, false);
  assert.equal((await client.call('computer', 'GET', '/api/status')).data.member, null);
});

test('联网口令：只开放指定网络，不列名单，记住身份仍须每次验证，切回扫码不沿用口令授权', async context => {
  const { client, admin } = await classFixture(context);
  const store = client.app.store;
  store.setMemberPass(1, '2468');
  const inside = { 'x-forwarded-for': '192.0.2.25' };
  const outside = { 'x-forwarded-for': '198.51.100.25' };
  const status = async () => (await client.call('phone', 'GET', '/api/status', null, inside)).data;
  const credentials = { name: '甲', pass: '2468', remember: true, doCheckin: true };
  const login = (body, headers = inside) => client.call('phone', 'POST', '/api/login', body, headers);
  const submit = (pass, headers = inside) => client.call('phone', 'POST', '/api/checkin', { pass }, headers);
  await admin('settings', { requireLanIp: false, requirePersonalPass: false, allowedCidrs: ['192.0.2.0/24'] });
  assert.equal((await admin('settings', { mode: 'pass' })).status, 200);
  assert.equal((await admin('settings', { requireLanIp: false })).status, 400);
  assert.equal((await admin('settings', { requirePersonalPass: false })).status, 400);
  client.setClock('2026-12-25T19:00:00');
  const initial = await status();
  assert.equal(initial.mode, 'pass');
  assert.ok(initial.networkOk && initial.requireLanIp && initial.requirePersonalPass);
  assert.equal(initial.qrValid, false);
  assert.deepEqual(initial.memberOptions, []);
  assert.equal((await login(credentials, outside)).data.code, 'OUTSIDE_NETWORK');
  for (const input of [{ name: '未知' }, { name: '乙' }, { pass: '' }, { pass: 'wrong' }, { name: '', memberId: 1 }]) {
    assert.equal((await login({ ...credentials, ...input })).data.code, 'INVALID_IDENTITY');
  }
  assert.equal(store.listMembers()[0].device_code, null);
  assert.equal((await login(credentials)).data.message, '签到成功');
  assert.equal((await client.call('desktop', 'POST', '/api/login', credentials, inside)).data.code, 'MEMBER_BOUND');
  client.setClock('2026-12-25T21:00:00');
  assert.equal((await submit('2468', outside)).data.code, 'OUTSIDE_NETWORK');
  assert.equal((await submit()).status, 401);
  assert.equal((await submit('incorrect')).status, 401);
  assert.equal((await status()).myCheckins.length, 1);
  assert.equal((await submit('2468')).data.message, '签退成功');
  store.setMemberPass(2, '5678');
  const lateCheckout = () => client.call('late', 'POST', '/api/login', { name: '乙', pass: '5678', doCheckin: true }, inside);
  client.setClock('2026-12-25T21:29:59');
  assert.equal((await lateCheckout()).data.code, 'OUTSIDE_WINDOW');
  client.setClock('2026-12-25T21:30:00');
  assert.equal((await client.call('late', 'GET', '/api/status', null, inside)).data.currentWindow.kind, 'out');
  const departure = await lateCheckout();
  assert.equal(departure.data.message, '签退成功');
  assert.deepEqual(departure.data.myCheckins.map(row => row.window_key), ['departure']);
  client.setClock('2026-12-26T19:00:00');
  const next = await status();
  assert.equal(next.member.name, '甲');
  assert.equal(next.autoSigned, null);
  assert.deepEqual(next.myCheckins, []);
  assert.equal((await submit()).status, 401);
  assert.equal((await submit('2468')).data.message, '签到成功');
  client.setClock('2026-12-26T21:00:00');
  await admin('login', { name: 'admin', password: 'admin-secret' });
  await admin('settings', { mode: 'qr' });
  assert.equal((await submit('2468')).data.code, 'NEED_QR');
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
  const change = confirmAdminPass => client.call('管理甲', 'POST', '/api/admin/settings', {
    newAdminPass: next, confirmAdminPass, adminName: 'admin'
  });
  assert.equal((await change()).status, 400);
  assert.equal((await change(next + 'x')).status, 400);
  assert.equal((await client.call('管理甲', 'GET', '/api/admin/overview')).status, 200);
  assert.ok(store.verifyAdminPass('管理甲', password));
  assert.equal((await change(next)).status, 200);
  assert.equal((await client.call('管理甲', 'GET', '/api/admin/overview')).status, 401);
  assert.equal((await client.call('admin', 'GET', '/api/admin/overview')).data.adminName, 'admin');
  assert.equal((await login('管理甲', password)).status, 401);
  assert.equal((await login('管理甲', next)).status, 200);
});
