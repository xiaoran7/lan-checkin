'use strict';
const { todayStr } = require('./net');
const { toMinutes, hm } = require('./settings');

function fmtTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function checkinStatus(ts, windowObj) {
  const d = new Date(ts);
  const minutes = d.getHours() * 60 + d.getMinutes();
  return minutes > toMinutes(windowObj.end) ? 'late' : 'normal';
}

function dateRange(from, to) {
  const out = [];
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  if (todayStr(start) !== from || todayStr(end) !== to || start > end) throw new Error('请选择正确的日期范围');
  for (const day = start; day <= end; day.setDate(day.getDate() + 1)) {
    out.push(todayStr(day));
    if (out.length > 366) throw new Error('每次最多查询 366 天');
  }
  return out;
}

function attendance(store, from, to, now) {
  const dates = dateRange(from, to);
  const members = store.listMembers();
  const checkins = store.listCheckins({ from, to });
  const leaves = store.listLeaves({ from, to });
  const activities = new Map();
  const joined = new Map(members.map(member => [member.id, todayStr(new Date(member.created_at))]));
  const plans = store.db.prepare(`SELECT * FROM plans WHERE date <= ? AND
    (date >= ? OR date = (SELECT MAX(date) FROM plans WHERE date <= ?)) ORDER BY date`).all(to, from, from);
  let plan;
  for (const date of dates) {
    if (plans.length && plans[0].date <= date) {
      const row = plans.shift();
      plan = { windows: JSON.parse(row.windows), roster: JSON.parse(row.roster), legacy: row.date === '0000-01-01' };
    }
    if (!plan) continue;
    const ids = plan.legacy ? plan.roster.filter(id => joined.get(id) <= date) : plan.roster;
    for (const win of plan.windows) {
      activities.set(date + '/' + win.key, { date, ...win, roster: new Set(ids) });
    }
  }
  for (const row of store.db.prepare('SELECT * FROM activities WHERE date BETWEEN ? AND ?').all(from, to)) {
    activities.set(row.date + '/' + row.window_key, {
      date: row.date, ...JSON.parse(row.details), roster: new Set(JSON.parse(row.roster))
    });
  }
  for (const entry of [...checkins, ...leaves]) {
    const key = entry.date + '/' + entry.window_key;
    if (!activities.has(key)) {
      const legacy = entry.window_key === 'temp';
      activities.set(key, { date: entry.date, key: entry.window_key, label: legacy ? '临时签到' : entry.window_key,
        start: '00:00', end: '23:59', roster: new Set() });
    }
    const activity = activities.get(key);
    activity.roster.add(entry.member_id);
    entry.label = activity.label;
    entry.status = entry.ts ? checkinStatus(entry.ts, activity) : 'leave';
  }
  const index = entry => [entry.date, entry.window_key, entry.member_id].join('/');
  const records = new Map([...leaves, ...checkins].map(entry => [index(entry), entry]));
  const validLeaves = leaves.filter(entry => records.get(index(entry)) === entry);
  const today = todayStr(now);
  const windows = [...activities.values()].filter(win => win.date < today || (win.date === today && win.start <= hm(now)))
    .sort((first, second) => first.date.localeCompare(second.date) || first.start.localeCompare(second.start));
  const temporary = store.getSettings().temporary;
  for (const win of windows) {
    win.pending = win.date === today && (win.tempUntil
      ? win.key === temporary?.key && now.getTime() < win.tempUntil
      : toMinutes(hm(now)) <= toMinutes(win.end) + win.grace);
  }
  return { members, checkins, leaves: validLeaves, records, windows, activities };
}

function summarizeAttendance(report, windowKey) {
  const { members, records, windows } = report;
  const counts = { normal: 0, late: 0, leave: 0, absent: 0, pending: 0, total: 0 };
  const overall = { ...counts };
  const totals = new Map(members.map(member => [member.id, {
    member_id: member.id, name: member.name, ...counts
  }]));
  const cells = [];
  for (const win of windows) {
    if (windowKey && win.key !== windowKey) continue;
    for (const id of win.roster) {
      const row = totals.get(id);
      const entry = records.get([win.date, win.key, id].join('/'));
      const status = entry?.status || (win.pending ? 'pending' : 'absent');
      for (const target of [row, overall]) {
        if (status !== 'leave') target.total++;
        target[status]++;
      }
      cells.push({ date: win.date, window_key: win.key, label: win.label, start: win.start, member_id: id,
        name: row.name, status, ts: entry?.ts, reason: entry?.reason, note: entry?.note, ip: entry?.ip, device_code: entry?.device_code });
    }
  }
  const perMember = [...totals.values()].filter(row => row.total || row.leave);
  for (const row of [...perMember, overall]) {
    const settled = row.total - row.pending;
    row.rate = settled ? ((row.normal + row.late) * 100 / settled).toFixed(1) + '%' : '—';
  }
  return { overall, perMember, cells };
}

function progress(report, windowKey) {
  const activity = report.windows.find(win => win.key === windowKey);
  const roster = report.members.filter(member => activity?.roster.has(member.id));
  const signed = report.checkins.filter(row => row.window_key === windowKey);
  const leave = report.leaves.filter(row => row.window_key === windowKey);
  const present = new Set([...signed, ...leave].map(row => row.member_id));
  const stats = {
    activeCount: roster.length, expectedCount: roster.length - leave.length, signedCount: signed.length, leaveCount: leave.length,
    unsignedNames: roster.filter(member => !present.has(member.id)).map(member => member.name)
  };
  return { stats, signedNames: signed.map(row => row.name) };
}

module.exports = { fmtTime, checkinStatus, attendance, summarizeAttendance, progress };
