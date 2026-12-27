'use strict';

const field = id => document.getElementById(id);
const escapeText = UI.escapeHtml;
let summary;

function renderLeaves() {
  const leaves = overview.leaves;
  const people = new Set(leaves.map(entry => entry.member_id));
  field('leaveCount').textContent = `当日请假 · ${people.size} 人 / ${leaves.length} 人次`;
  field('leaveList').innerHTML = leaves.map(entry => `
    <div class="leave-entry">
      <div><strong>${escapeText(entry.name)}</strong> · ${escapeText(entry.label)}
        <p class="muted">${escapeText(entry.reason || '未填写原因')}</p></div>
      <button class="small" data-edit="${entry.id}">修改</button>
      <button class="small" data-remove="${entry.id}">撤销</button>
    </div>`).join('') || '<p class="blank">当日没有请假记录</p>';
}

function openLeave(memberId, existing) {
  const { date, members, leaveOptions } = overview;
  const options = members.filter(member => member.active || member.id === memberId);
  UI.openModal({
    title: existing ? '修改请假原因' : '登记请假',
    confirmText: existing ? '保存' : '确认登记',
    bodyHtml: `
      <label class="field">成员<select id="leaveMember" ${existing ? 'disabled' : ''}>
        <option value="">请选择成员</option>${options.map(member =>
          `<option value="${member.id}" ${member.id === memberId ? 'selected' : ''}>${escapeText(member.name)}</option>`).join('')}
      </select></label>
      <label class="field">开始日期<input id="leaveFrom" type="date" value="${date}" ${existing ? 'disabled' : ''}></label>
      <label class="field">结束日期<input id="leaveTo" type="date" value="${date}" ${existing ? 'disabled' : ''}></label>
      <label class="field">请假场次<select id="leaveWindow" ${existing ? 'disabled' : ''}></select></label>
      <label class="field">原因（选填）<input id="modalLeaveReason" maxlength="100" value="${escapeText(existing?.reason)}" placeholder="如外出调研、病假"></label>`,
    onConfirm: async () => {
      const memberId = Number(field('leaveMember').value);
      const date = field('leaveFrom').value;
      const to = field('leaveTo').value;
      if (!memberId) throw new Error('请选择成员');
      if (!date || !to || date > to) throw new Error('请选择正确的起止日期');
      if (!field('leaveWindow').value) throw new Error('请先确认所选日期的场次');
      const result = await api('/api/admin/leaves', { method: 'POST', body: {
        memberId, date, to, windowKey: field('leaveWindow').value, reason: field('modalLeaveReason').value
      } });
      field('leaveDate').value = date;
      await loadOverview();
      showAlert(existing ? '已修改请假原因' : `已登记 ${result.count} 个场次`);
    }
  });
  const picker = field('leaveWindow');
  let slots = leaveOptions;
  function fillSlots() {
    picker.replaceChildren(new Option('全部未签场次', 'all'));
    const id = Number(field('leaveMember').value);
    for (const win of slots) {
      if (win.ids.includes(id)) picker.add(new Option(`${win.start} · ${win.label}`, win.key));
    }
    if (existing) picker.value = existing.window_key;
  }
  fillSlots();
  if (existing) return;
  field('leaveMember').onchange = fillSlots;
  field('leaveFrom').onchange = async event => {
    const input = event.target;
    const start = input.value;
    field('leaveTo').value = field('leaveTo').min = start;
    picker.replaceChildren();
    if (!start) return;
    try {
      const data = await api('/api/admin/overview?date=' + start);
      if (start === input.value) {
        slots = data.leaveOptions;
        fillSlots();
      }
    } catch (error) {
      picker.add(new Option(error.message, ''));
    }
  };
}

field('newLeaveBtn').onclick = () => openLeave();
field('leaveDate').onchange = () => loadOverview().catch(error => showAlert(error.message, 'err'));
field('leaveList').onclick = event => {
  const button = event.target.closest('button');
  if (!button) return;
  const entry = overview.leaves.find(item => item.id === Number(button.dataset.edit || button.dataset.remove));
  if (button.dataset.edit) return openLeave(entry.member_id, entry);
  UI.openModal({
    title: '撤销这场请假？', confirmText: '确认撤销',
    bodyHtml: `${escapeText(entry.name)} · ${entry.date} · ${escapeText(entry.label)}`,
    onConfirm: async () => {
      await api('/api/admin/leaves/remove', { method: 'POST', body: {
        memberId: entry.member_id, date: entry.date, windowKey: entry.window_key
      } });
      await loadOverview();
      showAlert('已撤销该场请假');
    }
  });
};

field('summaryHelp').innerHTML = UI.helpIcon('按已开始场次统计人次。应签不含请假；未到截止时间的待签不算缺签。出勤率 =（正常 + 迟到）÷（应签 − 待签），无可统计人次时显示 —。');

function resetSummary(message) {
  summary = null;
  field('summaryOverview').hidden = true;
  field('summaryCaption').textContent = message;
  field('summaryBody').replaceChildren();
  field('sumExportBtn').disabled = field('rangeDetailBtn').disabled = true;
}

async function loadSummary() {
  const from = field('sumFrom').value;
  const to = field('sumTo').value;
  if (!from || !to || from > to) return resetSummary('请选择正确的起止日期');
  resetSummary('正在统计…');
  try {
    const data = await api('/api/admin/summary?' + new URLSearchParams({ from, to }));
    if (from !== field('sumFrom').value || to !== field('sumTo').value) return;
    if (!data.cells.length) return resetSummary('该区间没有已开始的应考勤场次，请调整日期或检查排班。');
    summary = data;
    const totals = data.overall;
    const dates = from === to ? from : `${from} 至 ${to}`;
    field('summaryCaption').textContent = `${dates} · ${data.perMember.length} 人 · 应签 ${totals.total} 人次 · 待签 ${totals.pending} 人次`;
    field('summaryStats').innerHTML = [['出勤率', totals.rate], ['已签人次', totals.normal + totals.late],
      ['请假人次', totals.leave], ['缺签人次', totals.absent]].map(([label, value]) =>
      `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
    field('summaryOverview').hidden = false;
    field('summaryBody').innerHTML = data.perMember.map(member => {
      const settled = member.total - member.pending;
      const meter = settled ? `<progress max="${settled}" value="${member.normal + member.late}" aria-label="出勤率"></progress>` : '';
      return `<tr><td><button data-detail="${member.member_id}">${escapeText(member.name)}</button>${member.classCount ? ` <span class="badge info">晚课 ${member.classCount} 人次</span>` : ''}</td>
        <td>${member.total}</td><td>${member.normal}</td><td>${member.late}</td><td>${member.leave}</td>
        <td>${member.absent}</td><td>${member.pending}</td><td>${meter}${member.rate}</td></tr>`;
    }).join('');
    labelCells(field('summaryBody'));
    field('sumExportBtn').disabled = field('rangeDetailBtn').disabled = false;
  } catch (error) { resetSummary(error.message); }
}

field('summaryBody').onclick = event => {
  const button = event.target.closest('[data-detail]');
  if (!button) return;
  const rows = summary.cells.filter(row => row.member_id === Number(button.dataset.detail));
  UI.openModal({
    title: `${rows[0].name} · 考勤明细`, showConfirm: false,
    bodyHtml: rows.map(row => {
      const info = [row.ts && UI.formatTime(row.ts), row.reason || row.note].filter(Boolean).join(' · ');
      return `<div class="detail-entry"><div>${row.date} ${row.start} · ${escapeText(row.label)}
        ${info ? `<p class="muted">${escapeText(info)}</p>` : ''}</div>${statusBadge(row.status)}</div>`;
    }).join('')
  });
};

document.querySelectorAll('[data-days]').forEach(button => button.onclick = () => {
  const start = new Date();
  start.setDate(start.getDate() - Number(button.dataset.days) + 1);
  field('sumFrom').value = localToday(start);
  field('sumTo').value = localToday();
  loadSummary();
});
field('sumFrom').onchange = field('sumTo').onchange = field('sumQueryBtn').onclick = loadSummary;

async function downloadCsv(filename, filters) {
  try {
    const response = await fetch(`/api/admin/${filename}.csv?` + new URLSearchParams(filters));
    if (response.status === 401) return location.replace('/admin');
    if (!response.ok) throw new Error((await response.json()).error);
    if (!response.headers.get('Content-Type')?.startsWith('text/csv')) throw new Error('未收到 CSV 文件，请重新登录后再试');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await response.blob());
    link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || `${filename}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) { showAlert(error.message, 'err'); }
}

field('exportDayBtn').onclick = () => downloadCsv('export', { date: field('viewDate').value, window: field('viewWindow').value });
field('sumExportBtn').onclick = () => downloadCsv('export-summary', { from: summary.from, to: summary.to });
field('rangeDetailBtn').onclick = () => downloadCsv('export', { from: summary.from, to: summary.to });
