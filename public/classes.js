'use strict';

const weekLabels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const frequencies = { none: '无课', all: '每周', odd: '单周', even: '双周' };
let classData;

async function loadClasses() {
  const date = field('classDate').value;
  classData = null;
  field('classList').textContent = '正在读取排班…';
  field('classCount').textContent = '';
  try {
    const data = await api('/api/admin/classes' + (date ? '?date=' + date : ''));
    if (date !== field('classDate').value) return;
    classData = data;
    field('classDate').value = data.date;
    field('classDate').min = data.today;
    field('classNotice').hidden = data.paired;
    renderClasses();
  } catch (error) {
    field('classList').textContent = error.message;
  }
}

function renderClasses() {
  if (!classData) return;
  const { members, paired, date } = classData;
  field('classCount').textContent = `晚课 ${members.filter(person => person.late).length} / ${members.length} 人`;
  const query = field('classSearch').value.trim();
  const filter = field('classFilter').value;
  const shown = members.filter(person => person.name.includes(query) &&
    (filter === 'all' || (filter === 'late' ? person.late : person.override !== null)));
  field('classList').innerHTML = shown.map(person => {
    const config = person.config;
    const days = config?.days.map((value, index) => value === 'none' ? '' : weekLabels[index] + ' ' + frequencies[value]).filter(Boolean);
    const text = days?.length ? days.join('、') + (date > config.until ? ' · 已结束' : ` · 至 ${config.until}`) : '未安排固定晚课';
    const disabled = paired ? '' : 'disabled';
    return `<div class="class-person" data-person="${person.id}">
      <div><strong>${escapeText(person.name)}</strong><span class="badge ${person.late ? 'info' : 'muted'}">${person.late ? '晚课班' : '常规班'}</span>
        ${person.override !== null ? '<span class="badge warn">临时调课</span>' : ''}<small>${escapeText(text)}</small></div>
      <button type="button" class="small" data-week ${disabled}>周课表</button>
      <button type="button" class="small" data-change ${disabled}>当日调课</button></div>`;
  }).join('') || '<p class="blank">没有匹配的成员</p>';
}

async function saveAssignment(memberId, assignment) {
  await api('/api/admin/classes', { method: 'POST', body: { memberId, ...assignment } });
  await loadClasses();
  showAlert('排班已保存');
}

function editWeek(person) {
  const config = person.config;
  UI.openModal({
    title: `${person.name} · 周课表`, confirmText: '保存周课表',
    bodyHtml: `<label class="field">教学第一周的周一<input type="date" id="weekOne" value="${config?.weekOne || ''}"></label>
      <label class="field">排班结束日（含当天）<input type="date" id="weekEnd" min="${classData.today}" value="${config?.until || ''}"></label>
      <div class="week-options">${weekLabels.map((day, index) => `<label>${day}<select>${Object.entries(frequencies).map(([key, label]) =>
        `<option value="${key}" ${config?.days[index] === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>`).join('')}</div>
      <p class="muted">第一周为单周。保存后替换该成员从今天起的周课表，临时调课优先。</p>`,
    onConfirm: () => saveAssignment(person.id, {
      weekOne: field('weekOne').value, until: field('weekEnd').value,
      days: [...document.querySelectorAll('.week-options select')].map(select => select.value)
    })
  });
}

function editDay(person) {
  const date = classData.date;
  UI.openModal({
    title: `${person.name} · 当日调课`, confirmText: '保存当天',
    bodyHtml: `<label class="field">${date}<select id="overrideShift">
      <option value="late">临时加课 · 晚课班</option><option value="regular">取消晚课 · 常规班</option>
      <option value="reset">恢复周课表</option></select></label>`,
    onConfirm: () => {
      const choice = field('overrideShift').value;
      return saveAssignment(person.id, { date, late: choice === 'reset' ? null : choice === 'late' });
    }
  });
  field('overrideShift').value = person.override !== null ? 'reset' : person.late ? 'regular' : 'late';
}

field('classDate').onchange = loadClasses;
field('classSearch').oninput = field('classFilter').onchange = renderClasses;
field('classList').onclick = event => {
  const button = event.target.closest('button');
  if (!button || !classData) return;
  const person = classData.members.find(item => item.id === Number(button.parentElement.dataset.person));
  if (button.hasAttribute('data-week')) editWeek(person);
  else editDay(person);
};
