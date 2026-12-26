'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { toMinutes, hm } = require('./settings');
const { todayStr, defaultAllowedCidrs } = require('./net');

function hashSecret(plain, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(String(plain), salt, 64).toString('hex')}`;
}

function verifySecret(plain, stored) {
  if (!stored) return false;
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(String(plain), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function openDb(filePath, nowFn = () => new Date()) {
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_tokens (
      token_hash TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    DELETE FROM meta WHERE key GLOB 'admin_token_*';
    CREATE TABLE IF NOT EXISTS plans (
      date TEXT PRIMARY KEY,
      windows TEXT NOT NULL,
      roster TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activities (
      date TEXT NOT NULL,
      window_key TEXT NOT NULL,
      details TEXT NOT NULL,
      roster TEXT NOT NULL,
      PRIMARY KEY(date, window_key)
    );
    CREATE TABLE IF NOT EXISTS checkins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      window_key TEXT NOT NULL,
      ip TEXT NOT NULL,
      ts TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      UNIQUE(member_id, date, window_key)
    );
    CREATE TABLE IF NOT EXISTS leaves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      window_key TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(member_id, date, window_key)
    );
  `);

  const getMeta = (key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  const setMeta = (key, value) => db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  const getJsonMeta = (key, fallback) => {
    const raw = getMeta(key);
    return raw ? JSON.parse(raw) : fallback;
  };

  function getWindows() {
    const list = getJsonMeta('windows', [
      { key: 'am', label: '上午', start: '08:00', end: '09:00', grace: 10 },
      { key: 'pm', label: '下午', start: '14:00', end: '15:00', grace: 10 }
    ]);
    return list.map((w) => ({ ...w, grace: w.grace === undefined ? 10 : Number(w.grace) }));
  }

  function transaction(write) {
    db.exec('BEGIN');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function roster() {
    return db.prepare('SELECT id FROM members WHERE active = 1 ORDER BY id').all().map(row => row.id);
  }

  function savePlan(date = todayStr(nowFn())) {
    const previous = db.prepare('SELECT * FROM plans WHERE date <= ? ORDER BY date DESC LIMIT 1').get(date);
    if (previous && date === todayStr(nowFn())) {
      const current = toMinutes(hm(nowFn()));
      for (const win of JSON.parse(previous.windows)) {
        if (toMinutes(win.end) + win.grace < current) {
          freezeActivity(date, win, previous.roster);
        }
      }
    }
    db.prepare('INSERT OR REPLACE INTO plans VALUES (?, ?, ?)').run(date, JSON.stringify(getWindows()), JSON.stringify(roster()));
  }

  function freezeActivity(date, win, ids = JSON.stringify(roster())) {
    db.prepare('INSERT OR IGNORE INTO activities VALUES (?, ?, ?, ?)').run(date, win.key, JSON.stringify(win), ids);
  }

  function revokeMember(id) {
    db.prepare('DELETE FROM sessions WHERE member_id = ?').run(id);
    db.prepare('DELETE FROM device_tokens WHERE member_id = ?').run(id);
  }

  if (!db.prepare('SELECT 1 FROM plans LIMIT 1').get()) {
    transaction(() => {
      if (db.prepare('SELECT 1 FROM members LIMIT 1').get()) savePlan('0000-01-01');
      savePlan();
    });
  }

  function getSettings() {
    return {
      siteTitle: getMeta('site_title') || '组内签到',
      mode: getMeta('mode') || 'qr',
      openEnabled: getMeta('open_enabled') !== '0',
      requireLanIp: getMeta('require_lan_ip') !== '0',
      requirePersonalPass: getMeta('require_personal_pass') === '1',
      qrTtlSec: Number(getMeta('qr_ttl') || 60),
      passTtlSec: Number(getMeta('pass_ttl') || 300),
      publicBaseUrl: getMeta('public_base_url') || process.env.PUBLIC_BASE_URL || '',
      targetWifiSsid: getMeta('target_wifi_ssid') || '',
      temporary: getJsonMeta('temporary', null),
      allowedCidrs: getJsonMeta('allowed_cidrs', null) || defaultAllowedCidrs(),
      windows: getWindows()
    };
  }

  return {
    db,
    transaction, savePlan, freezeActivity,
    verifySecret,
    getMeta,
    setMeta,
    getSettings,
    getQrSecret: () => {
      let s = getMeta('qr_secret');
      if (!s) { s = crypto.randomBytes(32).toString('hex'); setMeta('qr_secret', s); }
      return s;
    },
    bumpQrGen: () => setMeta('qr_gen', Number(getMeta('qr_gen') || 0) + 1),
    getOrInitAdminHash: (initialPass) => {
      let hash = getMeta('admin_pass_hash');
      if (!hash) {
        if (!initialPass?.trim()) throw new Error('首次启动请设置环境变量 ADMIN_PASSWORD');
        hash = hashSecret(initialPass);
        setMeta('admin_pass_hash', hash);
      }
      return hash;
    },
    setAdminPass(pass) {
      setMeta('admin_pass_hash', hashSecret(pass));
      db.exec('DELETE FROM admin_sessions');
    },
    verifyAdminPass: (pass) => verifySecret(pass, getMeta('admin_pass_hash')),
    addMember(name, pass) {
      const clean = String(name || '').trim();
      if (!clean || clean.length > 40) throw new Error('姓名不能为空且不超过 40 字');
      const info = db.prepare('INSERT INTO members(name, pass_hash, active, created_at) VALUES(?, ?, 1, ?)').run(clean, pass ? hashSecret(String(pass)) : '', nowFn().toISOString());
      return Number(info.lastInsertRowid);
    },
    importMembers(text) {
      let added = 0;
      const skipped = [];
      return transaction(() => {
        for (const line of String(text || '').split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const [rawName, rawPass] = trimmed.split(/[,，\t]/).map((s) => (s || '').trim());
          try { this.addMember(rawName, rawPass || ''); added++; }
          catch { skipped.push(`${rawName}: 已存在或格式错误`); }
        }
        if (added) savePlan();
        return { added, skipped };
      });
    },
    setMemberActive(id, active) {
      transaction(() => {
        db.prepare('UPDATE members SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
        if (!active) revokeMember(id);
        savePlan();
      });
    },
    setMemberPass(id, pass) {
      db.prepare('UPDATE members SET pass_hash = ? WHERE id = ?').run(pass ? hashSecret(String(pass)) : '', Number(id));
      revokeMember(id);
    },
    generateMissingPasses() {
      const members = db.prepare("SELECT id, name FROM members WHERE active = 1 AND pass_hash = '' ORDER BY id").all();
      const assigned = members.map((m) => {
        const pass = String(crypto.randomInt(1000, 10000));
        this.setMemberPass(m.id, pass);
        return { id: m.id, name: m.name, pass };
      });
      return assigned;
    },
    findMemberByName: (name) => db.prepare('SELECT * FROM members WHERE name = ?').get(String(name || '').trim()),
    getMemberById: (id) => db.prepare('SELECT * FROM members WHERE id = ?').get(Number(id)),
    listActiveMemberOptions: () => db.prepare("SELECT id, name, CASE WHEN pass_hash != '' THEN 1 ELSE 0 END AS need_pass FROM members WHERE active = 1 ORDER BY id").all(),
    listMembers: () => db.prepare("SELECT id, name, active, created_at, CASE WHEN pass_hash != '' THEN 1 ELSE 0 END AS has_pass FROM members ORDER BY id").all(),
    createSession(memberId, hours = 12) {
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO sessions(token_hash, member_id, expires_at) VALUES(?, ?, ?)').run(hashToken(token), memberId, nowFn().getTime() + hours * 3600 * 1000);
      return token;
    },
    getSessionMember(token) {
      if (!token) return null;
      const row = db.prepare('SELECT s.expires_at, m.id, m.name, m.active FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ?').get(hashToken(token));
      return row && row.expires_at > nowFn().getTime() && row.active ? { id: row.id, name: row.name } : null;
    },
    deleteSession(token) { if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token)); },
    bindDevice(memberId) {
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO device_tokens(token_hash, member_id, created_at) VALUES(?, ?, ?)').run(hashToken(token), memberId, nowFn().toISOString());
      return token;
    },
    deleteDevice(token) {
      if (token) db.prepare('DELETE FROM device_tokens WHERE token_hash = ?').run(hashToken(token));
    },
    getMemberByDeviceToken(token) {
      if (!token) return null;
      const row = db.prepare('SELECT m.id, m.name FROM device_tokens d JOIN members m ON m.id = d.member_id WHERE d.token_hash = ? AND m.active = 1 AND d.created_at > ?').get(hashToken(token), new Date(nowFn().getTime() - 180 * 86400000).toISOString());
      return row ? { id: row.id, name: row.name } : null;
    },
    recordCheckin(memberId, date, windowKey, ip, note = '', nowIso = nowFn().toISOString()) {
      return transaction(() => {
        const inserted = db.prepare(`INSERT INTO checkins(member_id, date, window_key, ip, ts, note)
          VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(member_id, date, window_key) DO NOTHING`)
          .run(memberId, date, windowKey, ip, nowIso, String(note || '').slice(0, 100));
        if (inserted.changes) {
          const win = getWindows().find(item => item.key === windowKey);
          if (win) freezeActivity(date, win);
          db.prepare('DELETE FROM leaves WHERE member_id = ? AND date = ? AND window_key = ?').run(memberId, date, windowKey);
        }
        return Boolean(inserted.changes);
      });
    },
    listCheckins({ date, from, to } = {}) {
      let sql = `SELECT c.id, c.date, c.window_key, c.ip, c.ts, c.note, m.id AS member_id, m.name
                 FROM checkins c JOIN members m ON m.id = c.member_id WHERE 1`;
      const params = [];
      if (date) { sql += ' AND c.date = ?'; params.push(date); }
      else { sql += ' AND c.date >= ? AND c.date <= ?'; params.push(from || todayStr(), to || from || todayStr()); }
      sql += ' ORDER BY c.date DESC, c.ts DESC';
      return db.prepare(sql).all(...params);
    },
    getMemberCheckinsForDate: (memberId, date) => db.prepare(`SELECT c.window_key, c.ts, c.ip,
      json_extract(a.details, '$.end') AS deadline
      FROM checkins c LEFT JOIN activities a ON a.date = c.date AND a.window_key = c.window_key
      WHERE c.member_id = ? AND c.date = ?`).all(memberId, date),
    dayActivities: date => db.prepare('SELECT details FROM activities WHERE date = ?').all(date).map(row => JSON.parse(row.details)),
    setLeave(memberId, date, keys, reason = '') {
      const signed = new Set(this.getMemberCheckinsForDate(memberId, date).map(row => row.window_key));
      const pending = keys.filter(key => !signed.has(key));
      if (!pending.length) throw new Error('已签到的场次不能重复请假');
      transaction(() => {
        const insert = db.prepare(`INSERT INTO leaves(member_id, date, window_key, reason, created_at) VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(member_id, date, window_key) DO UPDATE SET reason=excluded.reason`);
        for (const key of pending) insert.run(memberId, date, key, String(reason || '').slice(0, 100), nowFn().toISOString());
      });
    },
    removeLeave(memberId, date, windowKey) {
      if (!windowKey || windowKey === 'all') db.prepare('DELETE FROM leaves WHERE member_id = ? AND date = ?').run(memberId, date);
      else db.prepare('DELETE FROM leaves WHERE member_id = ? AND date = ? AND window_key = ?').run(memberId, date, windowKey);
    },
    listLeaves({ date, from, to } = {}) {
      if (date) return db.prepare('SELECT l.*, m.name FROM leaves l JOIN members m ON m.id = l.member_id WHERE l.date = ?').all(date);
      return db.prepare('SELECT l.*, m.name FROM leaves l JOIN members m ON m.id = l.member_id WHERE l.date >= ? AND l.date <= ?').all(from || todayStr(), to || from || todayStr());
    },
    createAdminSession() {
      const token = crypto.randomBytes(32).toString('hex');
      const now = nowFn().getTime();
      db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
      db.prepare('INSERT INTO admin_sessions VALUES (?, ?)').run(hashToken(token), now + 12 * 3600000);
      return token;
    },
    hasAdminToken(token) {
      return Boolean(token && db.prepare('SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), nowFn().getTime()));
    },
    deleteAdminSession(token) {
      db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashToken(token));
    },
    close: () => db.close()
  };
}

module.exports = { openDb };
