'use strict';
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { saveSettings, validateWindows, toMinutes, closeMinute, hm: hhmm } = require('./settings');
const { openDb } = require('./db');
const { normalizeIp, ipInCidr, isIpAllowed, todayStr, getLocalNetworks } = require('./net');
const { issueQrToken, verifyQrToken, issueAccessPass, verifyAccessPass } = require('./token');
const { fmtTime, checkinStatus, attendance, summarizeAttendance, progress } = require('./stats');
const { classCalendar, classOverview, classWindow, saveClass } = require('./classes');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.LICENSE': 'text/plain; charset=utf-8' };
const PROTECTED_HTML_PAGES = { '/qr': 'qr.html', '/board': 'board.html' };

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch {}
  }
  return out;
}

function activeWindow(windows, now) {
  const cur = now.getHours() * 60 + now.getMinutes();
  return windows.find((w) => toMinutes(w.start) <= cur && cur < closeMinute(w)) || null;
}

function checkoutGate(settings, records, now) {
  const arrival = records.find(row => row.window_key === settings.windows[0].key);
  if (!arrival) return { code: 'NEED_CHECKIN', error: '今天没有签到记录，无法签退' };
  const earliest = new Date(Date.parse(arrival.ts) + 30 * 60000);
  if (now < earliest) return { code: 'TOO_EARLY', error: `签到满 30 分钟才能签退，最早 ${earliest.toTimeString().slice(0, 8)}` };
  return null;
}

function liveSchedule(store, settings, now) {
  const date = todayStr(now);
  const temporary = settings.temporary?.tempUntil > now.getTime() ? settings.temporary : null;
  const late = settings.windows[0].kind ? classCalendar(store, date)(date).late : new Set();
  const members = late.size ? store.listActiveMemberOptions() : [];
  const classSlots = members.some(member => late.has(member.id)) ? settings.windows.map(classWindow) : [];
  const regular = temporary || activeWindow(settings.windows, now);
  const evening = activeWindow(classSlots, now);
  const open = [];
  if (regular && (temporary || !classSlots.length || members.some(member => !late.has(member.id)))) open.push(regular);
  if (!temporary && evening) open.push({ ...evening, key: 'class:' + evening.kind });
  const windowFor = id => temporary || (late.has(id) ? evening : regular);
  const keys = open.map(win => win.key);
  const current = open.length === 2 ? {
    key: keys.join('+'), keys, mixed: true, label: open.map(win => win.label).join(' · '),
    start: regular.start > evening.start ? regular.start : evening.start,
    end: regular.end < evening.end ? regular.end : evening.end, grace: 0
  } : open[0] || null;
  return {
    current, windowFor, scope: date + '/' + (current?.key || 'closed'),
    windowsFor: id => id ? (late.has(id) ? classSlots : settings.windows)
      : settings.windows.concat(classSlots.map(win => ({ ...win, key: 'class:' + win.kind }))),
    options: () => (late.size ? members : store.listActiveMemberOptions())
      .filter(member => windowFor(member.id))
      .map(member => ({ ...member, kind: windowFor(member.id).kind }))
  };
}

function windowPhase(win, now) {
  const cur = now.getHours() * 60 + now.getMinutes();
  return cur > toMinutes(win.end) ? 'late' : 'normal';
}

function csvEscape(val) {
  const text = String(val ?? '');
  const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function createApp(options = {}) {
  const dbPath = options.dbPath || process.env.CHECKIN_DB || path.join(__dirname, '..', 'data', 'checkin.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const nowFn = options.nowFn || (() => new Date());
  const store = openDb(dbPath, nowFn);
  store.initAdmin(options.adminPass || process.env.ADMIN_PASSWORD);
  store.getQrSecret();

  const trustProxy = options.trustProxy !== undefined ? options.trustProxy : process.env.TRUST_PROXY === '1';
  const secureCookie = process.env.CHECKIN_SECURE_COOKIE === '1';
  const attempts = new Map();
  const recentIps = new Map();

  function noteClientIp(ip) {
    const now = Date.now();
    const entry = recentIps.get(ip) || { ip, count: 0 };
    entry.count += 1;
    entry.lastSeen = new Date(now).toISOString();
    recentIps.set(ip, entry);
    for (const [k, v] of recentIps) if (now - new Date(v.lastSeen).getTime() > 30 * 60_000) recentIps.delete(k);
    if (recentIps.size > 50) recentIps.delete(recentIps.keys().next().value);
  }

  function listRecentIps() {
    const now = Date.now();
    return [...recentIps.values()]
      .filter((v) => now - new Date(v.lastSeen).getTime() <= 30 * 60_000)
      .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }

  function isRateLimited(key) {
    const now = Date.now();
    if (attempts.size >= 256) {
      for (const [entry, times] of attempts) if (now - times.at(-1) >= 60000) attempts.delete(entry);
    }
    const list = (attempts.get(key) || []).filter((t) => now - t < 60_000);
    attempts.set(key, list);
    if (list.length >= (key.startsWith('sign:') ? 60 : 10)) return true;
    list.push(now);
    return false;
  }

  function clientIp(req) {
    if (trustProxy && req.headers['x-forwarded-for']) return normalizeIp(String(req.headers['x-forwarded-for']).split(',')[0]);
    return normalizeIp(req.socket.remoteAddress);
  }

  function send(res, status, data, headers = {}) {
    const body = data === null ? '' : (typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
    const type = typeof data === 'object' && data !== null && !Buffer.isBuffer(data) ? 'application/json; charset=utf-8' : undefined;
    res.writeHead(status, { ...(type ? { 'Content-Type': type } : {}), 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 256 * 1024) { reject(new Error('请求内容过大')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch { reject(new Error('JSON 格式错误')); }
      });
      req.on('error', reject);
    });
  }

  function cookie(name, value, maxAge) {
    const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
    if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
    if (secureCookie || String(store.getMeta('public_base_url') || '').startsWith('https://')) parts.push('Secure');
    return parts.join('; ');
  }

  function checkOrigin(req) {
    if (!req.headers.origin) return true;
    try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
  }

  function buildQrInfo(settings, now = nowFn(), live = liveSchedule(store, settings, now)) {
    const publicBase = String(settings.publicBaseUrl || '').replace(/\/+$/, '');
    const qr = issueQrToken(store, now.getTime(), settings.qrTtlSec, live.scope);
    if (publicBase) {
      const url = `${publicBase}/?k=${encodeURIComponent(qr.token)}`;
      return { url, baseUrl: `${publicBase}/`, address: new URL(publicBase).host, port: Number(process.env.PORT || 8080), token: qr.token, expiresAt: qr.expiresAt, remainingSec: qr.remainingSec, ttlSec: settings.qrTtlSec };
    }
    const nets = getLocalNetworks().filter((n) => !/vEthernet|WSL|Tailscale/i.test(n.name));
    const usableCidrs = settings.allowedCidrs.filter((c) => c !== '127.0.0.1/32' && c !== '0.0.0.0/0');
    const matched = nets.filter((n) => usableCidrs.some((c) => ipInCidr(n.address, c)));
    const candidates = matched.length ? matched : nets;
    const address = candidates[0] ? candidates[0].address : '127.0.0.1';
    const port = Number(process.env.PORT || 8080);
    const url = `http://${address}:${port}/?k=${encodeURIComponent(qr.token)}`;
    return { url, baseUrl: `http://${address}:${port}/`, address, port, token: qr.token, expiresAt: qr.expiresAt, remainingSec: qr.remainingSec, ttlSec: settings.qrTtlSec };
  }

  function performCheckin(res, member, ip, body, cookies, settings, bind = false) {
    const now = nowFn();
    if (!settings.openEnabled) return send(res, 403, { ok: false, error: '签到已暂停', code: 'PAUSED' });
    if (bind || settings.mode === 'pass') {
      const account = bind ? member : store.getMemberById(member.id);
      if (isRateLimited('login:' + ip + ':' + account.id)) return send(res, 429, { ok: false, error: '尝试太频繁，请稍后再试' });
      if ((settings.requirePersonalPass || account.pass_hash) && !store.verifySecret(String(body.pass || ''), account.pass_hash)) {
        return invalidIdentity(res);
      }
    }
    const live = liveSchedule(store, settings, now);
    const win = live.windowFor(member.id);
    const scope = live.scope;
    if (!win) return send(res, 400, { ok: false, error: '当前不在签到时段内', code: 'OUTSIDE_WINDOW' });
    if (settings.mode === 'qr' && !verifyAccessPass(store, cookies.scan_pass, now.getTime(), scope)
      && !verifyQrToken(store, body.qrToken, now.getTime(), settings.qrTtlSec, scope).ok) {
      return send(res, 400, { ok: false, error: '请扫描现场最新二维码', code: 'NEED_QR' });
    }
    const date = todayStr(now);
    if (win.kind === 'out') {
      const gate = checkoutGate(settings, store.getMemberCheckinsForDate(member.id, date), now);
      if (gate) return send(res, 409, { ok: false, ...gate });
    }
    const token = bind ? randomBytes(24).toString('hex') : cookies.device_token;
    const remember = bind && body.remember === true;
    const inserted = store.recordCheckin(member.id, token, date, win.key, ip, body.note, remember);
    if (inserted === null) return send(res, 409, { ok: false, code: 'MEMBER_BOUND', error: '今天已在其他浏览器打卡，请用原浏览器或联系管理员解绑' });
    const myCheckins = store.getMemberCheckinsForDate(member.id, date);
    const first = myCheckins.find(entry => entry.window_key === win.key);
    const status = checkinStatus(first.ts, win.eveningClass ? win : { end: first.deadline || win.end });
    const action = win.kind === 'out' ? '签退' : '签到';
    const message = inserted ? (status === 'late' ? '迟到' : '') + action + '成功' : `本场已${action}，保留首次记录`;
    const headers = {};
    if (bind) {
      const expires = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (remember ? 180 : 1));
      headers['Set-Cookie'] = cookie('device_token', token, Math.ceil((expires - now) / 1000));
    }
    return send(res, 200, { ok: true, message, status, window: win, myCheckins }, headers);
  }

  function outsideNetwork(res) {
    return send(res, 403, { ok: false, error: '请先连接目标 Wi-Fi 后重试', code: 'OUTSIDE_NETWORK' });
  }

  function invalidIdentity(res) {
    return send(res, 401, { ok: false, error: '姓名或个人口令错误', code: 'INVALID_IDENTITY' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      const ip = clientIp(req);
      const cookies = parseCookies(req.headers.cookie);

      if (!['GET', 'HEAD'].includes(req.method) && !checkOrigin(req)) return send(res, 403, { ok: false, error: '非法的请求来源' });

      if (pathname === '/') return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')), { 'Content-Type': MIME['.html'] });
      if (pathname === '/admin') return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html')), { 'Content-Type': MIME['.html'] });
      if (PROTECTED_HTML_PAGES[pathname]) {
        if (!store.sessionAdmin(cookies.admin_session)) {
          return send(res, 302, null, { Location: `/admin?next=${encodeURIComponent(pathname)}` });
        }
        return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, PROTECTED_HTML_PAGES[pathname])), { 'Content-Type': MIME['.html'] });
      }
      if (pathname.startsWith('/assets/')) {
        const file = path.join(PUBLIC_DIR, path.basename(pathname));
        if (path.extname(file) === '.html' || !fs.existsSync(file) || !MIME[path.extname(file)]) return send(res, 404, 'Not Found');
        return send(res, 200, fs.readFileSync(file), { 'Content-Type': MIME[path.extname(file)] });
      }

      const body = req.method === 'POST' ? await readJson(req) : {};
      const settings = store.getSettings();
      const networkOk = !settings.requireLanIp || isIpAllowed(ip, settings.allowedCidrs);
      const member = store.getMemberByDeviceToken(cookies.device_token);

      if (req.method === 'GET' && pathname === '/api/status') {
        noteClientIp(ip);
        const now = nowFn();
        const eff = liveSchedule(store, settings, now);
        const windows = eff.windowsFor(member?.id).slice();
        const currentWindow = member ? eff.windowFor(member.id) : eff.current;
        const closesAt = currentWindow && (currentWindow.tempUntil ||
          new Date(todayStr(now) + 'T00:00:00').getTime() + closeMinute(currentWindow) * 60000);
        const nowMs = now.getTime();
        const kToken = url.searchParams.get('k');
        const eligible = networkOk && settings.openEnabled && currentWindow;
        const qrResult = eligible && settings.mode === 'qr'
          ? verifyQrToken(store, kToken, nowMs, settings.qrTtlSec, eff.scope) : { ok: false };
        const passValid = eligible && settings.mode === 'qr' && verifyAccessPass(store, cookies.scan_pass, nowMs, eff.scope);
        const granted = Boolean(eligible && (settings.mode === 'auto' || qrResult.ok || passValid));
        const headers = {};
        let passExpiresAt = passValid ? Number(cookies.scan_pass.split('.')[0]) * 1000 : null;
        if (qrResult.ok) {
          const pass = issueAccessPass(store, nowMs, settings.passTtlSec, eff.scope);
          passExpiresAt = pass.expiresAt;
          headers['Set-Cookie'] = cookie('scan_pass', pass.token, settings.passTtlSec);
        }
        let autoSigned = null;
        if (settings.mode === 'auto' && member && eligible && currentWindow.kind !== 'out') {
          const already = store.getMemberCheckinsForDate(member.id, todayStr(now)).some(entry => entry.window_key === currentWindow.key);
          if (!already) {
            store.recordCheckin(member.id, cookies.device_token, todayStr(now), currentWindow.key, ip);
            member.device_date = todayStr(now);
          }
          autoSigned = { name: member.name, window: currentWindow.label, already };
        }
        const myCheckins = member ? store.getMemberCheckinsForDate(member.id, todayStr(now)) : [];
        const gate = member && currentWindow?.kind === 'out' ? checkoutGate(settings, myCheckins, now) : null;
        if (member) {
          for (const activity of store.dayActivities(todayStr(now))) {
            if (activity.key !== currentWindow?.key && !windows.some(win => win.key === activity.key) &&
                myCheckins.some(row => row.window_key === activity.key)) windows.push(activity);
          }
        }
        const leaveWindows = member ? store.listLeaves({ date: todayStr(now) }).filter((l) => l.member_id === member.id).map((l) => l.window_key) : [];
        return send(res, 200, {
          ok: true, ip, networkOk, requireLanIp: settings.requireLanIp,
          siteTitle: settings.siteTitle, mode: settings.mode, openEnabled: settings.openEnabled,
          qrTtlSec: settings.qrTtlSec,
          serverTime: `${todayStr(now)} ${hhmm(now)}`, nowMs: now.getTime(), date: todayStr(now),
          windows: currentWindow?.tempUntil ? [currentWindow, ...windows] : windows,
          currentWindow, currentPhase: currentWindow ? windowPhase(currentWindow, now) : null, closesAt,
          member, autoSigned, needsCheckin: gate?.code === 'NEED_CHECKIN', checkoutBlock: gate?.error,
          targetWifiSsid: settings.targetWifiSsid,
          passExpiresAt, qrFromPass: Boolean(passValid && !qrResult.ok), qrValid: granted, qrError: granted ? null : qrResult.reason,
          memberOptions: granted && !member ? eff.options() : [],
          requirePersonalPass: settings.requirePersonalPass,
          myCheckins, leaveWindows
        }, headers);
      }

      const protectedApi = pathname === '/api/board' || pathname === '/api/qr-info' ||
        (pathname.startsWith('/api/admin/') && pathname !== '/api/admin/login');
      const adminName = protectedApi && store.sessionAdmin(cookies.admin_session);
      if (protectedApi && !adminName) {
        return send(res, 401, { ok: false, error: '请先登录管理后台' });
      }

      if (req.method === 'GET' && pathname === '/api/qr-info') {
        const now = nowFn();
        const schedule = liveSchedule(store, settings, now);
        const currentWindow = schedule.current;
        return send(res, 200, { ok: true, targetWifiSsid: settings.targetWifiSsid, siteTitle: settings.siteTitle, mode: settings.mode,
          available: Boolean(settings.openEnabled && currentWindow), currentWindow, ...buildQrInfo(settings, now, schedule) });
      }

      if (req.method === 'POST' && pathname === '/api/admin/qr/refresh') {
        store.bumpQrGen();
        return send(res, 200, { ok: true, ...buildQrInfo(settings) });
      }

      if (req.method === 'POST' && pathname === '/api/forget') {
        if (member) store.forgetDevice(cookies.device_token);
        const bound = member?.device_date === todayStr(nowFn());
        return send(res, 200, { ok: true, bound }, bound ? {} : { 'Set-Cookie': cookie('device_token', '', 0) });
      }

      if (req.method === 'POST' && pathname === '/api/login') {
        if (!networkOk) return outsideNetwork(res);
        if (member) return send(res, 409, { ok: false, code: 'DEVICE_BOUND', error: member.device_date === todayStr(nowFn())
          ? '本浏览器今天已绑定账号，换人请联系管理员解绑' : '请先取消记住原账号，再选择姓名' });
        if (body.doCheckin !== true) return send(res, 400, { ok: false, error: '请在首次签到时绑定设备' });
        const m = settings.mode !== 'pass' && body.memberId ? store.getMemberById(Number(body.memberId)) : store.findMemberByName(body.name || '');
        if (!m || !m.active) {
          if (settings.mode === 'pass') return invalidIdentity(res);
          return send(res, 404, { ok: false, error: '名单中没有这个姓名或未启用' });
        }
        return performCheckin(res, m, ip, body, cookies, settings, true);
      }

      if (req.method === 'POST' && pathname === '/api/checkin') {
        if (!networkOk) return outsideNetwork(res);
        if (isRateLimited('sign:' + ip + ':' + member?.id)) return send(res, 429, { ok: false, error: '操作太频繁，请稍后再试' });
        if (!member) return send(res, 401, { ok: false, error: '请先选择姓名绑定身份', code: 'NEED_LOGIN' });
        return performCheckin(res, member, ip, body, cookies, settings);
      }

      if (req.method === 'POST' && pathname === '/api/admin/login') {
        if (isRateLimited('admin:' + ip)) return send(res, 429, { ok: false, error: '尝试太频繁，请稍后再试' });
        const name = String(body.name || '').trim();
        if (!store.verifyAdminPass(name, String(body.password || ''))) return send(res, 401, { ok: false, error: '管理员账号或密码错误' });
        const token = store.createAdminSession(name);
        return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('admin_session', token, 12 * 3600) });
      }

      if (req.method === 'POST' && pathname === '/api/admin/logout') {
        store.deleteAdminSession(cookies.admin_session);
        return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('admin_session', '', 0) });
      }

      if (req.method === 'GET' && (pathname === '/api/admin/overview' || pathname === '/api/board')) {
        const now = nowFn();
        const today = todayStr(now);
        const board = pathname === '/api/board';
        const date = board ? today : url.searchParams.get('date') || today;
        const schedule = liveSchedule(store, settings, now);
        const currentWindow = schedule.current;
        const report = attendance(store, date, date, now);
        const windows = report.windows.map(({ roster, ...win }) => win).sort((first, second) => first.start.localeCompare(second.start));
        const selected = !board && windows.find(win => win.key === url.searchParams.get('window'));
        const focus = selected || (date === today && currentWindow) || (!board && windows.at(-1)) || null;
        const { stats, signedNames } = progress(report, focus?.keys || focus?.key);
        const live = {
          ok: true, date, siteTitle: settings.siteTitle, currentWindow, stats,
          qr: buildQrInfo(settings, now, schedule), serverNow: today + ' ' + hhmm(now)
        };
        if (board) {
          const { mode, openEnabled, targetWifiSsid } = settings;
          const { url, baseUrl, remainingSec, ttlSec } = live.qr;
          return send(res, 200, { ...live, qr: { url, baseUrl, remainingSec, ttlSec },
            settings: { mode, openEnabled, targetWifiSsid }, signedNames });
        }
        return send(res, 200, {
          ...live, adminName, settings, windows, focus, members: report.members, checkins: report.checkins, leaves: report.leaves,
          leaveOptions: report.slots.map(({ key, originalKey, label, start, roster }) => ({ key: originalKey || key, label, start, ids: [...roster] })),
          recentClientIps: listRecentIps()
        });
      }

      if (pathname === '/api/admin/classes' && ['GET', 'POST'].includes(req.method)) {
        const now = nowFn();
        const date = url.searchParams.get('date') ?? todayStr(now);
        if (req.method === 'POST') {
          saveClass(store, body, now);
          return send(res, 200, { ok: true });
        }
        return send(res, 200, { ok: true, ...classOverview(store, date, now) });
      }

      if (req.method === 'POST' && pathname === '/api/admin/members/import') {
        return send(res, 200, { ok: true, ...store.importMembers(body.text || '') });
      }
      if (req.method === 'POST' && pathname === '/api/admin/members/unbind') {
        const id = Number(body.id);
        if (!store.getMemberById(id)) return send(res, 404, { ok: false, error: '成员不存在' });
        store.unbindDevice(id);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/admin/members/status') {
        store.setMemberActive(Number(body.id), Boolean(body.active));
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/admin/members/pass') {
        store.setMemberPass(Number(body.id), body.pass ? String(body.pass) : '');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/admin/members/gen-pass') {
        return send(res, 200, { ok: true, assigned: store.generateMissingPasses() });
      }
      if (req.method === 'POST' && pathname === '/api/admin/leaves') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) return send(res, 400, { ok: false, error: '日期格式错误' });
        const memberId = Number(body.memberId);
        const to = body.to ?? body.date;
        const report = attendance(store, body.date, to, nowFn());
        const single = to === body.date && body.windowKey && body.windowKey !== 'all';
        const slots = [...report.activities.values()].filter(win => {
          if (!win.roster.has(memberId) || (body.windowKey && body.windowKey !== 'all' && win.key !== body.windowKey)) return false;
          const record = report.records.get([win.date, win.key, memberId].join('/'));
          return !record || (single && record.status === 'leave');
        });
        store.setLeave(memberId, slots, body.reason || '');
        return send(res, 200, { ok: true, count: slots.length });
      }
      if (req.method === 'POST' && pathname === '/api/admin/leaves/remove') {
        store.removeLeave(Number(body.memberId), body.date, body.windowKey || 'all');
        return send(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/settings') {
        saveSettings(store, body, nowFn(), adminName);
        if (body.newAdminPass) return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('admin_session', '', 0) });
        return send(res, 200, { ok: true });
      }

      if (req.method === 'GET' && ['/api/admin/summary', '/api/admin/export.csv', '/api/admin/export-summary.csv'].includes(pathname)) {
        const now = nowFn();
        const from = url.searchParams.get('from') ?? url.searchParams.get('date') ?? todayStr(now);
        const to = url.searchParams.get('to') ?? from;
        const summary = summarizeAttendance(attendance(store, from, to, now), url.searchParams.get('window'));
        if (pathname.endsWith('/summary')) return send(res, 200, { ok: true, from, to, ...summary });
        if (!summary.cells.length) throw new Error('该区间没有已开始的应考勤场次，暂无可导出的记录');
        let lines, filename;
        if (pathname.endsWith('export-summary.csv')) {
          lines = ['\uFEFF姓名,应签次数,正常,迟到,请假,缺签,待签,出勤率,晚课排班人次'];
          for (const m of summary.perMember) {
            lines.push([m.name, m.total, m.normal, m.late, m.leave, m.absent, m.pending, m.rate, m.classCount || 0].map(csvEscape).join(','));
          }
          filename = `summary-${from}-${to}.csv`;
        } else {
          const labels = { normal: '正常', late: '迟到', leave: '请假', absent: '缺签', pending: '待签' };
          lines = ['\uFEFF日期,姓名,时段,状态,打卡时间,IP,备注/原因,设备码,场次开始'];
          for (const row of summary.cells) {
            lines.push([row.date, row.name, row.label, labels[row.status], row.ts ? `${row.date} ${fmtTime(row.ts)}` : '',
              row.ip, row.note ?? row.reason, row.device_code, row.start].map(csvEscape).join(','));
          }
          filename = `checkin-${from}-${to}.csv`;
        }
        return send(res, 200, lines.join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
      }

      send(res, 404, { ok: false, error: '接口不存在' });
    } catch (err) {
      send(res, 400, { ok: false, error: err.message || '请求失败' });
    }
  });

  return {
    server,
    store,
    listen(port = Number(process.env.PORT || 8080), host = process.env.HOST || '0.0.0.0') {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    }
  };
}
module.exports = { createApp, activeWindow, validateWindows, windowPhase };
