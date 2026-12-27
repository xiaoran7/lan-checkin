'use strict';
const { todayStr } = require('./net');

const classTimes = {
  in: { label: '晚课签到', start: '20:40', end: '21:15' },
  out: { label: '晚课签退', start: '21:30', end: '22:00' }
};

function classWindow(win) {
  return win.kind ? { ...win, ...classTimes[win.kind], eveningClass: true } : win;
}

function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
    && new Date(date).toISOString().slice(0, 10) === date;
}

function scheduled(config, date) {
  if (!config || date < config.weekOne || date > config.until) return false;
  const offset = (Date.parse(date) - Date.parse(config.weekOne)) / 86400000;
  const choice = config.days[offset % 7];
  return choice === 'all' || choice === (Math.floor(offset / 7) % 2 ? 'even' : 'odd');
}

function classCalendar(store, from, to = from) {
  const rules = store.db.prepare(`SELECT * FROM class_rules WHERE effective <= ? AND
    (effective >= ? OR (member_id, effective) IN
      (SELECT member_id, MAX(effective) FROM class_rules WHERE effective < ? GROUP BY member_id))
    ORDER BY effective`).all(to, from, from);
  for (const row of rules) row.config = JSON.parse(row.config);
  const changes = store.db.prepare('SELECT * FROM class_changes WHERE date BETWEEN ? AND ?').all(from, to);
  return date => {
    const configs = new Map();
    const overrides = new Map();
    const late = new Set();
    for (const rule of rules) if (rule.effective <= date) configs.set(rule.member_id, rule.config);
    for (const change of changes) if (change.date === date) overrides.set(change.member_id, Boolean(change.late));
    for (const [id, config] of configs) if (scheduled(config, date)) late.add(id);
    for (const [id, enabled] of overrides) enabled ? late.add(id) : late.delete(id);
    return { configs, overrides, late };
  };
}

function classOverview(store, date, now) {
  if (!validDate(date)) throw new Error('排班日期无效');
  const { configs, overrides, late } = classCalendar(store, date)(date);
  const members = store.listMembers().filter(member => member.active).map(({ id, name }) => ({
    id, name, config: configs.get(id), override: overrides.get(id) ?? null, late: late.has(id)
  }));
  return { date, today: todayStr(now), members, paired: store.getSettings().windows[0].kind === 'in' };
}

function saveClass(store, body, now) {
  const today = todayStr(now);
  const id = body.memberId;
  if (!Number.isInteger(id) || !store.getMemberById(id)?.active) throw new Error('请选择在组成员');
  const windows = store.getSettings().windows;
  if (windows[0].kind !== 'in') throw new Error('请先在时间与规则启用每日签到签退');
  const date = body.date;
  const { weekOne, until, days } = body;
  if (date !== undefined) {
    if (!validDate(date) || date < today || ![null, true, false].includes(body.late)) throw new Error('请选择今天或未来的调课日期和班次');
  } else {
    if (!validDate(weekOne) || new Date(weekOne).getUTCDay() !== 1 || !validDate(until) || until < weekOne || until < today) {
      throw new Error('第一周须从周一开始，结束日不能早于今天或第一周');
    }
    if (!Array.isArray(days) || days.length !== 7 || !days.every(day => ['none', 'odd', 'even', 'all'].includes(day))) {
      throw new Error('请为周一至周日选择排班');
    }
  }
  store.transaction(() => {
    const wasLate = classCalendar(store, today)(today).late.has(id);
    if (date === undefined) {
      store.db.prepare('INSERT OR REPLACE INTO class_rules VALUES (?, ?, ?)').run(id, today, JSON.stringify({ weekOne, until, days }));
    } else if (body.late === null) {
      store.db.prepare('DELETE FROM class_changes WHERE date=? AND member_id=?').run(date, id);
    } else {
      store.db.prepare('INSERT OR REPLACE INTO class_changes VALUES (?, ?, ?)').run(date, id, Number(body.late));
    }
    if (wasLate !== classCalendar(store, today)(today).late.has(id)) {
      if (store.getMemberCheckinsForDate(id, today).some(row => windows.some(win => win.key === row.window_key))) {
        throw new Error('今天已经打卡，不能更改今日班次。可先锁定今日班次，再调整周课表');
      }
      store.bumpQrGen();
    }
  });
}

module.exports = { classCalendar, classOverview, saveClass, classWindow };
