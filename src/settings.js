'use strict';
const { randomUUID } = require('node:crypto');
const { isValidCidr, todayStr } = require('./net');

function toMinutes(hm) {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + m;
}

function closeMinute(win) {
  return toMinutes(win.end) + Number(win.grace || 0) + (win.kind ? 0 : 1);
}

function validateWindows(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 12) return '签到时段数量须为 1–12 个';
  if (list.some(win => win.kind) && (list.length !== 2 || list[0].kind !== 'in' || list[1].kind !== 'out' || list[0].start >= list[1].start)) {
    return '请设置两个时段：第一行是签到时段，第二行是签退时段';
  }
  const keys = new Set();
  const re = /^([01]\d|2[0-3]):[0-5]\d$/;
  for (const w of list) {
    if (!/^[a-z0-9_-]{1,20}$/.test(w.key || '') || keys.has(w.key) || w.key === 'temp' || w.key.startsWith('temp-')) return '时段标识须为唯一的小写字母/数字';
    keys.add(w.key);
    if (!String(w.label || '').trim() || String(w.label).trim().length > 12) return '时段名称须为 1–12 字';
    if (!re.test(w.start) || !re.test(w.end) || toMinutes(w.start) > toMinutes(w.end)) return `时段「${w.label}」的起止时间无效`;
    const grace = Number(w.grace || 0);
    if (w.kind && (w.start === w.end || grace !== 0)) return '签到签退时段须有时长且不设宽限';
    if (!Number.isInteger(grace) || grace < 0 || grace > 180) return `时段「${w.label}」的迟到宽限须为 0–180 分钟整数`;
    if (toMinutes(w.end) + grace > 1439) return `时段「${w.label}」加上宽限后不能超过 23:59`;
  }
  const sorted = [...list].sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  for (let i = 1; i < sorted.length; i++) {
    if (toMinutes(sorted[i].start) < closeMinute(sorted[i - 1])) return `时段「${sorted[i - 1].label}」与「${sorted[i].label}」时间重叠`;
  }
  return null;
}

function hm(date) {
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

function saveSettings(store, body, now, adminName) {
  if (body.newAdminPass !== undefined || body.confirmAdminPass !== undefined) {
    if (typeof body.newAdminPass !== 'string' || body.newAdminPass !== body.confirmAdminPass) {
      throw new Error('两次输入的密码不一致，请重新确认');
    }
    return store.transaction(() => store.setAdminPass(adminName, body.newAdminPass));
  }
  const settings = store.getSettings();
  const updates = {};
  if (body.allowedCidrs !== undefined) {
    const cidrs = Array.isArray(body.allowedCidrs) ? body.allowedCidrs.map((s) => String(s).trim()).filter(Boolean) : [];
    if (!cidrs.length || cidrs.some((c) => !isValidCidr(c))) throw new Error('IP 网段格式不正确，例如 192.168.10.0/24');
    updates.allowed_cidrs = JSON.stringify(cidrs);
  }
  if (body.publicBaseUrl !== undefined) {
    const raw = String(body.publicBaseUrl).trim().replace(/\/+$/, '');
    if (raw) {
      let u;
      try { u = new URL(raw); } catch { throw new Error('公网访问地址不是有效的 URL'); }
      if (!['http:', 'https:'].includes(u.protocol) || u.search || u.hash || (u.pathname !== '' && u.pathname !== '/')) {
        throw new Error('公网访问地址仅支持 http(s)://域名 或 http(s)://IP:端口，不要带路径和参数');
      }
      updates.public_base_url = u.origin;
    } else updates.public_base_url = '';
  }
  if (body.windows !== undefined) {
    const err = validateWindows(body.windows);
    if (err) throw new Error(err);
    updates.windows = JSON.stringify(body.windows.map((w) => ({
      key: w.key, label: String(w.label).trim(), start: w.start, end: w.end, grace: Number(w.grace || 0), kind: w.kind || undefined
    })));
  }
  if (body.siteTitle !== undefined) {
    const t = String(body.siteTitle).trim();
    if (!t || t.length > 20) throw new Error('签到标题须为 1–20 字');
    updates.site_title = t;
  }
  if (body.mode !== undefined) {
    if (!['qr', 'auto', 'pass'].includes(body.mode)) throw new Error('请选择有效的签到方式');
    updates.mode = body.mode;
  }
  if (body.openEnabled !== undefined) updates.open_enabled = body.openEnabled ? '1' : '0';
  if (body.tempSessionMin !== undefined) {
    const min = Number(body.tempSessionMin);
    if (!Number.isInteger(min) || min < 0 || min > 240) throw new Error('临时开放时长须为 0–240 分钟整数');
    let activity = null;
    if (min > 0) {
      if (settings.temporary?.tempUntil > now.getTime()) throw new Error('请先结束当前临时签到');
      const label = String(body.tempLabel || '').trim() || '临时签到';
      if (label.length > 20) throw new Error('活动名称最多 20 字');
      const end = new Date(now.getTime() + min * 60000);
      if (todayStr(end) !== todayStr(now)) throw new Error('临时签到不能跨天，请缩短时长');
      activity = { key: 'temp-' + randomUUID(), label, start: hm(now), end: hm(end), grace: 0, tempUntil: end.getTime() };
      updates.open_enabled = '1';
    }
    updates.temporary = JSON.stringify(activity);
  }
  if (body.targetWifiSsid !== undefined) {
    const s = String(body.targetWifiSsid).trim();
    if (s.length > 32) throw new Error('Wi-Fi 名称不能超过 32 个字');
    updates.target_wifi_ssid = s;
  }
  if (body.requireLanIp !== undefined) updates.require_lan_ip = body.requireLanIp ? '1' : '0';
  if (body.requirePersonalPass !== undefined) updates.require_personal_pass = body.requirePersonalPass ? '1' : '0';
  if ((updates.mode || settings.mode) === 'pass' && (updates.require_lan_ip === '0' || updates.require_personal_pass === '0')) {
    throw new Error('联网口令模式必须限制网络并验证个人口令');
  }
  if (body.qrTtlSec !== undefined) {
    const ttl = Number(body.qrTtlSec);
    if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) throw new Error('二维码有效期须为 10–3600 秒的整数');
    updates.qr_ttl = ttl;
  }
  if (body.passTtlSec !== undefined) {
    const ttl = Number(body.passTtlSec);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 3600) throw new Error('扫码后签到时限须为 60–3600 秒（1–60 分钟）的整数');
    updates.pass_ttl = ttl;
  }
  const rotate = Object.entries(updates).some(([key, value]) =>
    !['site_title', 'target_wifi_ssid', 'public_base_url'].includes(key) && String(value) !== store.getMeta(key));
  store.transaction(() => {
    for (const [key, value] of Object.entries(updates)) store.setMeta(key, value);
    if (updates.windows) store.savePlan();
    if (updates.temporary && updates.temporary !== 'null') {
      store.freezeActivity(todayStr(now), JSON.parse(updates.temporary));
    }
    if (updates.require_personal_pass === '1' && !settings.requirePersonalPass) {
      store.db.exec('DELETE FROM device_tokens');
    }
    if (rotate) store.bumpQrGen();
  });
}

module.exports = { saveSettings, validateWindows, toMinutes, closeMinute, hm };
