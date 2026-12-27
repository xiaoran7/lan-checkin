'use strict';
let overview = null;
let alertTimer;
let currentTab = 'live';
let lastRenderedQr = '';
let lastRecords;
let liveBusy = false;



function showAlert(msg, type = 'ok') {
  const el = document.getElementById('alert');
  el.textContent = msg;
  el.className = `banner ${type}`;
  el.classList.remove('hidden');
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => el.classList.add('hidden'), type === 'ok' ? 3000 : 7500);
}

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (res.status === 401 && overview) window.location.replace('/admin');
  if (!res.ok || (data && data.ok === false)) throw new Error(data?.error || '请求失败');
  return data;
}

function localToday(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function labelCells(body) {
  const headings = body.closest('table').tHead.rows[0].cells;
  for (const row of body.rows) {
    for (const cell of row.cells) {
      if (cell.colSpan === 1) cell.dataset.label = headings[cell.cellIndex].textContent;
    }
  }
}

function updateTempBadge() {
  const badge = document.getElementById('tempCountdownBadge');
  if (!badge || !overview) return;
  if (overview.currentWindow?.tempUntil) {
    const sec = Math.max(0, Math.floor((overview.currentWindow.tempUntil - Date.now()) / 1000));
    badge.textContent = `临时开放剩余 ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    badge.classList.remove('hidden');
  } else badge.classList.add('hidden');
}

function switchTab(name) {
  currentTab = name;
  document.querySelectorAll('.tabs [role="tab"]').forEach((b) => {
    const active = b.dataset.tab === name;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll('.mobile-bottom-nav [data-mtab]').forEach((b) => b.classList.toggle('active', b.dataset.mtab === name));
  document.querySelectorAll('.tab-panel').forEach(panel => panel.classList.toggle('hidden', panel.id !== 'tab-' + name));
  if (name === 'summary' && overview) loadSummary();
  if (name === 'classes' && overview) loadClasses();
  if (name === 'live' && overview) {
    lastRenderedQr = '';
    pollLive();
  }
  if (name === 'members' && overview) loadOverview().catch(error => showAlert(error.message, 'err'));
  if (name === 'network' && overview) renderRecentIps();
  window.scrollTo(0, 0);
}

async function fetchOverview() {
  const query = new URLSearchParams({
    date: document.getElementById(currentTab === 'members' ? 'leaveDate' : 'viewDate').value || localToday(),
    window: document.getElementById('viewWindow').value
  });
  return api('/api/admin/overview?' + query);
}

async function loadOverview(resetForms = false) {
  const initial = !overview;
  const result = await fetchOverview();
  const selectedDate = document.getElementById(currentTab === 'members' ? 'leaveDate' : 'viewDate').value || localToday();
  if (result.date !== selectedDate) return;
  overview = result;
  document.getElementById('loginMain').classList.add('hidden');
  document.getElementById('adminBody').classList.remove('hidden');
  document.getElementById('pageTitle').textContent = overview.siteTitle;
  document.getElementById('signedAdmin').textContent = overview.adminName;
  if (initial || resetForms) renderForms(initial ? 'all' : currentTab);
  if (currentTab === 'members') renderMembers();
  if (currentTab === 'live') renderLive();
  renderQr();
  renderRecentIps();
}

function renderQr() {
  if (!overview || currentTab !== 'live') return;
  const q = overview.qr;
  const active = overview.settings.openEnabled && overview.currentWindow;
  const dynamic = overview.settings.mode === 'qr';
  document.getElementById('codeHeading').textContent = dynamic ? '动态签到码' : '固定网址入口';
  document.getElementById('adminQrCanvas').setAttribute('aria-label', dynamic ? '现场动态码' : '签到网页入口');
  document.querySelector('.qr-hero-box').classList.toggle('offline', !active);
  document.querySelector('.qr-timer-line').classList.toggle('hidden', !dynamic);
  document.getElementById('refreshQrNow').classList.toggle('hidden', !active || !dynamic);
  document.getElementById('qrLiveBadge').textContent = overview.settings.openEnabled ? '暂未开放' : '签到已暂停';
  document.getElementById('fixedCode').classList.toggle('hidden', dynamic);
  document.getElementById('fixedCode').textContent = overview.settings.mode === 'pass' ? '无需扫码 · 每次输入个人口令' : '仅打开网页 · 打卡无需扫码';
  if (!active) return;
  document.getElementById('qrLeftSec').textContent = q.remainingSec;
  const showUrl = overview.settings.mode === 'qr' ? q.url : q.baseUrl;
  if (showUrl !== lastRenderedQr) {
    const canvas = document.getElementById('adminQrCanvas');
    const modules = window.QR.toCanvas(canvas, showUrl, 10, 4) + 8;
    const available = canvas.parentElement.clientWidth - 10;
    canvas.style.width = Math.max(1, Math.floor(available / modules)) * modules + 'px';
    lastRenderedQr = showUrl;
  }
}

function renderLive() {
  const o = overview;
  const picker = document.getElementById('viewWindow');
  const options = JSON.stringify([o.windows, o.currentWindow?.key, o.date]);
  if (picker.dataset.options !== options) {
    const selected = picker.value;
    const auto = o.date === localToday() && o.currentWindow ? '当前场次' : '最近场次';
    picker.replaceChildren(new Option(o.windows.length ? auto : '暂无场次', ''));
    for (const win of o.windows) picker.add(new Option(win.start + ' · ' + win.label, win.key));
    picker.value = o.windows.some(win => win.key === selected) ? selected : '';
    picker.dataset.options = options;
  }
  const focusTitle = document.getElementById('focusTitle');
  focusTitle.classList.toggle('hidden', !o.focus || (o.date === o.serverNow.slice(0, 10) && o.focus.key === o.currentWindow?.key));
  if (o.focus) focusTitle.textContent = '统计场次：' + o.date + ' · ' + o.focus.label + ' ' + o.focus.start;
  const { signedCount, activeCount, expectedCount } = o.stats;
  const ratio = expectedCount ? (100 * signedCount / expectedCount).toFixed(1) + '%' : '';
  document.getElementById('attendanceBar').style.width = ratio || '0%';
  document.getElementById('attendanceRatio').textContent = ratio ? `${ratio}（${signedCount} / ${expectedCount}）` : '暂无应签';
  document.getElementById('statMembers').textContent = o.stats.activeCount;
  document.getElementById('statSigned').textContent = o.stats.signedCount;
  document.getElementById('statLeave').textContent = o.stats.leaveCount;
  document.getElementById('statMissing').textContent = o.stats.unsignedNames.length;


  const pauseBtn = document.getElementById('pauseToggleBtn');
  const enabled = o.settings.openEnabled;
  const current = o.currentWindow;
  const status = document.getElementById('openStatusText');
  status.textContent = !enabled ? '已暂停' : current ? '开放中' : '未开放';
  status.className = 'badge dot ' + (!enabled ? 'warn' : current ? 'ok' : 'muted');
  document.getElementById('liveTitle').textContent = current?.label || '现场签到';
  document.getElementById('liveTime').textContent = current ? current.start + ' – ' + current.end : '';
  if (pauseBtn.dataset.enabled !== String(enabled)) {
    pauseBtn.dataset.enabled = String(enabled);
    pauseBtn.innerHTML = enabled ? UI.icon('pause') + '暂停打卡' : UI.icon('play') + '恢复开放';
  }
  const temporary = Boolean(o.currentWindow?.tempUntil);
  document.getElementById('endTempBtn').classList.toggle('hidden', !temporary);
  document.getElementById('customSession').classList.toggle('hidden', temporary);
  updateTempBadge();

  const recordKey = JSON.stringify([o.stats, o.checkins, o.leaves, o.focus?.key, picker.value]);
  if (recordKey === lastRecords) return;
  lastRecords = recordKey;
  const empty = text => '<div class="blank">' + text + '</div>';
  document.getElementById('unsignedSideBox').innerHTML = o.stats.unsignedNames.length
    ? o.stats.unsignedNames.map(name => `<div class="person"><b aria-hidden="true">${UI.escapeHtml([...name][0])}</b>${UI.escapeHtml(name)}</div>`).join('')
    : empty(activeCount ? '本场无待签人员' : '暂无应签成员');
  const signed = o.checkins.filter(entry => o.focus?.keys ? o.focus.keys.includes(entry.groupKey) : entry.groupKey === o.focus?.key);
  document.getElementById('recentFeedBox').innerHTML = signed.length
    ? signed.slice(0, 6).map(row => `<div class="feed-item"><strong>${UI.escapeHtml(row.name)}</strong>${statusBadge(row.status)}<time>${UI.formatTime(row.ts)}</time></div>`).join('')
    : empty('本场暂无打卡记录');

  const records = [...o.checkins, ...o.leaves].filter(entry => !picker.value || entry.groupKey === picker.value);
  const items = records.map(entry => ({
    type: entry.ts ? 'checkin' : 'leave', name: entry.name, win: entry.label,
    status: entry.status, ts: entry.ts || entry.created_at, ip: entry.ip || '-', device: entry.device_code || '-', note: entry.note || entry.reason || ''
  }));
  items.sort((a, b) => b.ts.localeCompare(a.ts));

  const body = document.getElementById('recordsBody');
  body.innerHTML = items.length ? items.map((it) => {
    const badge = statusBadge(it.status);
    return `<tr><td>${window.UI.escapeHtml(it.name)}</td><td>${window.UI.escapeHtml(it.win)}</td><td>${badge}</td><td>${it.type === 'checkin' ? window.UI.formatTime(it.ts) : '-'}</td><td>${window.UI.escapeHtml(it.ip)}</td><td><code>${it.device}</code></td><td>${window.UI.escapeHtml(it.note)}</td></tr>`;
  }).join('') : '<tr><td colspan="7" class="blank">暂无记录</td></tr>';
  labelCells(body);
}

function statusBadge(status) {
  if (status === 'normal') return '<span class="badge ok">' + UI.icon('tick') + '正常</span>';
  if (status === 'late') return '<span class="badge warn">迟到</span>';
  if (status === 'absent') return '<span class="badge err">缺签</span>';
  if (status === 'pending') return '<span class="badge muted">待签</span>';
  return '<span class="badge info">请假</span>';
}

function renderForms(tab) {
  const s = overview.settings;
  for (const [id, checked] of [['requireLanIpInput', s.requireLanIp], ['requirePassInput', s.requirePersonalPass]]) {
    const input = document.getElementById(id);
    input.disabled = s.mode === 'pass';
    input.checked = checked;
  }
  if (tab === 'all' || tab === 'windows') {
    document.getElementById('siteTitleInput').value = s.siteTitle;
    document.getElementById('modeInput').value = s.mode;
    document.getElementById('openEnabledInput').checked = s.openEnabled;
    document.getElementById('targetSsidFormInput').value = s.targetWifiSsid || '';
    document.getElementById('windowsEditor').replaceChildren(...s.windows.map(buildWinRow));
    document.getElementById('pairedInput').checked = s.windows[0].kind === 'in';
    updatePairEditor();
  }
  if (tab === 'all' || tab === 'network') {
    document.getElementById('publicBaseUrlInput').value = s.publicBaseUrl || '';
    document.getElementById('cidrInput').value = s.allowedCidrs.join('\n');
    document.getElementById('qrTtlInput').value = s.qrTtlSec;
    document.getElementById('passTtlInput').value = Math.round(s.passTtlSec / 60);
  }
  document.getElementById('sumFrom').value = document.getElementById('sumFrom').value || localToday();
  document.getElementById('sumTo').value = document.getElementById('sumTo').value || localToday();
}

function renderMembers() {
  document.getElementById('leaveDate').value = overview.date;
  renderLeaves();
  const query = document.getElementById('memberFilter').value.trim();
  const mb = document.getElementById('membersBody');
  mb.innerHTML = '';
  const leaveMap = new Map();
  for (const l of overview.leaves) leaveMap.set(l.member_id, (leaveMap.get(l.member_id) || 0) + 1);
  for (const m of overview.members) {
    if (!m.name.includes(query)) continue;
    const lc = leaveMap.get(m.id) || 0;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><strong>${window.UI.escapeHtml(m.name)}</strong></td>` +
      `<td>${m.has_pass ? '<span class="badge ok">已设</span>' : '<span class="badge warn">未设</span>'}</td>` +
      `<td>${m.device_code ? `<code>${m.device_code}</code><br>${m.device_date === overview.serverNow.slice(0, 10) ? '今日已绑定' : '仅记住身份'}` : '未绑定'}</td>` +
      `<td><span class="badge ${m.active ? 'ok' : 'muted'}">${m.active ? '启用' : '停用'}</span></td>` +
      `<td>${lc ? `${lc} 个时段` : '-'}</td>` +
      `<td><div style="display:flex;gap:6px;flex-wrap:wrap">` +
      `<button type="button" class="small" data-act="leave" data-id="${m.id}">请假</button>` +
      `<button type="button" class="small" data-act="pass" data-id="${m.id}">口令</button>` +
      (m.device_code ? `<button type="button" class="small" data-act="unbind" data-id="${m.id}">解绑</button>` : '') +
      `<button type="button" class="small ${m.active ? 'danger' : ''}" data-act="toggle" data-id="${m.id}">${m.active ? '停用' : '启用'}</button></div></td>`;
    mb.appendChild(tr);
  }
  if (!mb.childElementCount) mb.innerHTML = '<tr><td colspan="6" class="blank">' + (query ? '未找到该成员' : '请先导入成员') + '</td></tr>';
  labelCells(mb);
}

function renderRecentIps() {
  const box = document.getElementById('recentIpBox');
  if (!box || !overview) return;
  const list = overview.recentClientIps || [];
  box.innerHTML = list.length
    ? list.map((r) => `<div class="row" style="justify-content:space-between;align-items:center;padding:8px 10px;background:var(--surface-subtle);border-radius:10px;margin-bottom:8px">` +
      `<span><strong>${window.UI.escapeHtml(r.ip)}</strong> <span class="muted" style="font-size:12px">最近 ${window.UI.formatTime(r.lastSeen).slice(0, 5)} · 访问 ${r.count} 次</span></span>` +
      `<button type="button" class="small primary" data-add-cidr="${window.UI.escapeHtml(r.ip)}/${r.ip.includes(':') ? 128 : 32}">一键加入白名单</button></div>`).join('')
    : '<div class="muted" style="font-size:13px">近 30 分钟暂无签到页访问记录（请先用手机打开签到页）</div>';
}

function updatePairEditor(rename = false) {
  const toggle = document.getElementById('pairedInput');
  const rows = document.querySelectorAll('.win-edit-grid');
  if (toggle.checked && rows.length !== 2) {
    toggle.checked = false;
    return showAlert('请先保留两个时段，第一行签到，第二行签退', 'err');
  }
  document.getElementById('addWinBtn').disabled = toggle.checked;
  rows.forEach((row, index) => {
    const grace = row.querySelector('.w-grace');
    grace.disabled = row.querySelector('.w-del').disabled = toggle.checked;
    if (toggle.checked && rename) {
      grace.value = 0;
      row.querySelector('.w-label').value = index === 0 ? '签到' : '签退';
    }
  });
}

function buildWinRow(w) {
  const esc = window.UI.escapeHtml;
  const div = document.createElement('div');
  div.className = 'win-edit-grid';
  div.dataset.key = w.key || `w${Date.now().toString(36)}${Math.floor(Math.random() * 999)}`;
  const label = esc(w.label);
  div.innerHTML = `<label>名称<input class="w-label" value="${label}" required aria-label="时段名称 ${label}" /></label>` +
    `<label>开始<input type="time" class="w-start" value="${w.start}" required aria-label="开始时间 ${label}" /></label>` +
    `<label>正常截止<input type="time" class="w-end" value="${w.end}" required aria-label="正常截止时间 ${label}" /></label>` +
    `<label>宽限(分)<input type="number" class="w-grace" min="0" max="180" value="${w.grace || 0}" required aria-label="宽限分钟 ${label}" /></label>` +
    `<div class="w-del-wrap"><button type="button" class="small danger w-del" aria-label="删除时段 ${label}">删除</button></div>`;
  div.querySelector('.w-del').addEventListener('click', () => div.remove());
  return div;
}

async function pollLive() {
  if (!overview || currentTab !== 'live' || document.hidden || liveBusy) return;
  liveBusy = true;
  const previous = overview;
  try {
    const result = await fetchOverview();
    if (previous !== overview || currentTab !== 'live') return;
    overview = result;
    renderQr();
    renderLive();
  } catch {
    document.querySelector('.qr-hero-box').classList.add('offline');
    document.getElementById('qrLiveBadge').textContent = '连接中断，正在重试';
  } finally {
    liveBusy = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('personalPassHelp').innerHTML = UI.helpIcon('开启后成员必须输入个人口令。请先为所有成员设置口令。');
  document.getElementById('modeHelpSlot').innerHTML = window.UI.helpIcon('动态扫码：每次扫现场码。联网口令：必须连指定网络，每次手输个人口令，首次还要填姓名。请先给成员分发口令。联网自动签到：记住身份后可自动签到，签退手动确认。');
  document.getElementById('graceHelpSlot').innerHTML = window.UI.helpIcon('例如 08:00–09:00、宽限 10 分钟：09:00 前签为正常，09:00–09:10 签为迟到，09:10 后不能再签。临时开放优先级高于预设时段。');
  document.getElementById('importHelpSlot').innerHTML = window.UI.helpIcon('每行一人：写“姓名,口令”指定口令；只写姓名可稍后用「生成口令」批量补齐。');
  document.getElementById('wifiNameHelp').innerHTML = window.UI.helpIcon('只用于提示成员该连哪个 Wi-Fi，系统实际校验的是来源公网 IP。');
  document.getElementById('publicBaseHelpSlot').innerHTML = window.UI.helpIcon('二维码指向的公网地址，例如 https://checkin.example.com。');
  document.getElementById('lanHelpSlot').innerHTML = window.UI.helpIcon('公网部署时填写目标网络的出口地址。IPv4 单地址用 /32，IPv6 用 /128。共用公网出口时无法区分 Wi-Fi。');
  document.getElementById('recentIpHelpSlot').innerHTML = window.UI.helpIcon('一键加入白名单会立即保存并开启 IP 限制。');
  document.getElementById('qrTtlHelp').innerHTML = window.UI.helpIcon('10–3600 秒。超过该时间自动换码，旧截图立即作废。');
  document.getElementById('passTtlHelp').innerHTML = window.UI.helpIcon('1–60 分钟。扫到有效码后，在这段时间内完成签到不受换码影响。');

  document.querySelectorAll('.tabs [role="tab"]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const tabs = [...document.querySelectorAll('.tabs [role="tab"]')];
      const idx = tabs.indexOf(btn);
      let next = idx;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      switchTab(tabs[next].dataset.tab);
      tabs[next].focus();
    });
  });
  document.querySelectorAll('.mobile-bottom-nav [data-mtab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.mtab)));

  document.getElementById('adminLoginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('adminLoginErr');
    errEl.classList.add('hidden');
    try {
      const name = document.getElementById('adminName').value.trim();
      if (!name) throw new Error('请输入管理员账号');
      await api('/api/admin/login', { method: 'POST', body: { name, password: document.getElementById('adminPass').value } });
      document.getElementById('adminPass').value = '';
      document.getElementById('viewDate').value = localToday();
      await loadOverview();
      const next = new URLSearchParams(window.location.search).get('next');
      if (next && /^\/(qr|board)$/.test(next)) window.location.href = next;
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('adminLogout').addEventListener('click', async () => {
    await api('/api/admin/logout', { method: 'POST' });
    window.location.replace('/admin');
  });
  document.getElementById('alert').onclick = event => event.currentTarget.classList.add('hidden');
  document.getElementById('memberFilter').addEventListener('input', renderMembers);
  document.getElementById('viewDate').addEventListener('change', () => {
    document.getElementById('viewWindow').value = '';
    loadOverview().catch(err => showAlert(err.message, 'err'));
  });
  document.getElementById('viewWindow').addEventListener('change', () => loadOverview().catch(err => showAlert(err.message, 'err')));
  document.getElementById('refreshBtn').addEventListener('click', () => loadOverview().catch((err) => showAlert(err.message, 'err')));

  async function changeSession(tempSessionMin, tempLabel) {
    await api('/api/admin/settings', { method: 'POST', body: { tempSessionMin, tempLabel } });
    document.getElementById('viewDate').value = localToday();
    document.getElementById('viewWindow').value = '';
    await loadOverview();
    document.getElementById('openEnabledInput').checked = overview.settings.openEnabled;
    showAlert(tempSessionMin ? '已开放签到，到点自动结束' : '临时签到已结束');
  }

  document.getElementById('endTempBtn').addEventListener('click', () => {
    UI.openModal({ title: '结束临时签到？', bodyHtml: '结束后恢复预设时段，本场记录将保留。', confirmText: '结束签到',
      onConfirm: () => changeSession(0) });
  });
  document.getElementById('customSession').addEventListener('click', () => {
    window.UI.openModal({
      title: '发起临时签到', confirmText: '立即开放',
      bodyHtml: '<label class="field">活动名称<input id="activityName" maxlength="20" placeholder="例如 周五组会"></label>' +
        '<label class="field">开放时长（分钟）<input id="activityMin" type="number" min="1" max="240" value="15"></label>' +
        '<div class="duration-options"><button data-min="15">15 分钟</button><button data-min="30">30 分钟</button><button data-min="60">60 分钟</button></div>',
      onConfirm: async dialog => {
        const minutes = dialog.querySelector('#activityMin').valueAsNumber;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new Error('请填写 1–240 分钟');
        await changeSession(minutes, dialog.querySelector('#activityName').value);
      }
    });
    document.querySelectorAll('#uiModal [data-min]').forEach(button => button.onclick = () => {
      document.getElementById('activityMin').value = button.dataset.min;
    });
  });

  document.getElementById('pauseToggleBtn').addEventListener('click', async () => {
    try {
      await api('/api/admin/settings', { method: 'POST', body: { openEnabled: !overview.settings.openEnabled } });
      await loadOverview();
      document.getElementById('openEnabledInput').checked = overview.settings.openEnabled;
    } catch (e) { showAlert(e.message, 'err'); }
  });

  document.getElementById('refreshQrNow').addEventListener('click', () => {
    UI.openModal({
      title: '立即换码？', bodyHtml: '旧码和已领取的扫码资格将立即失效，未完成签到的成员需要重新扫码。',
      confirmText: '确认换码',
      onConfirm: async () => {
        await api('/api/admin/qr/refresh', { method: 'POST' });
        await loadOverview();
        showAlert('现场二维码已更新');
      }
    });
  });

  document.getElementById('pairedInput').addEventListener('change', () => updatePairEditor(true));
  document.getElementById('addWinBtn').addEventListener('click', () => {
    document.getElementById('windowsEditor').appendChild(buildWinRow({ label: '新时段', start: '19:00', end: '20:00', grace: 10 }));
  });

  document.getElementById('saveRulesBtn').addEventListener('click', async () => {
    const paired = document.getElementById('pairedInput').checked;
    const windows = [...document.querySelectorAll('.win-edit-grid')].map((row, index) => ({
      key: row.dataset.key,
      kind: paired ? ['in', 'out'][index] : undefined,
      label: row.querySelector('.w-label').value.trim(),
      start: row.querySelector('.w-start').value,
      end: row.querySelector('.w-end').value,
      grace: Number(row.querySelector('.w-grace').value || 0)
    }));
    try {
      await api('/api/admin/settings', {
        method: 'POST',
        body: { siteTitle: document.getElementById('siteTitleInput').value.trim(), mode: document.getElementById('modeInput').value, openEnabled: document.getElementById('openEnabledInput').checked, targetWifiSsid: document.getElementById('targetSsidFormInput').value.trim(), windows }
      });
      await loadOverview(true);
      showAlert('时间与签到规则已保存', 'ok');
    } catch (err) { showAlert(err.message, 'err'); }
  });

  document.getElementById('importForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/admin/members/import', { method: 'POST', body: { text: document.getElementById('importText').value } });
      document.getElementById('importResult').textContent = `新增 ${res.added} 人${res.skipped.length ? '；跳过 ' + res.skipped.length + ' 人' : ''}`;
      document.getElementById('importText').value = '';
      await loadOverview();
    } catch (err) { showAlert(err.message, 'err'); }
  });

  document.getElementById('genPassBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/admin/members/gen-pass', { method: 'POST', body: {} });
      await loadOverview();
      if (!res.assigned.length) return showAlert('所有启用成员都已有口令，无需生成', 'ok');
      const lines = res.assigned.map((a) => `${a.name},${a.pass}`).join('\n');
      window.UI.openModal({
        title: `已为 ${res.assigned.length} 人生成口令`, showConfirm: false,
        bodyHtml: `<p class="muted" style="margin-bottom:10px">请复制或下载发给对应成员（关闭此窗口后不再显示明文口令）：</p><div class="code-box" id="genPassList">${window.UI.escapeHtml(lines)}</div>`,
      });
      const actions = document.querySelector('#uiModal .modal-actions');
      const cp = document.createElement('button');
      cp.type = 'button'; cp.className = 'primary'; cp.textContent = '复制全部';
      cp.addEventListener('click', async () => { await navigator.clipboard.writeText(lines); cp.textContent = '已复制'; });
      actions.prepend(cp);
    } catch (err) { showAlert(err.message, 'err'); }
  });

  document.getElementById('membersBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !overview) return;
    const id = Number(btn.dataset.id);
    const member = overview.members.find((m) => m.id === id);
    try {
      if (btn.dataset.act === 'toggle') {
        await api('/api/admin/members/status', { method: 'POST', body: { id, active: !member.active } });
        await loadOverview();
      } else if (btn.dataset.act === 'unbind') {
        UI.openModal({
          title: `解绑设备 · ${member.name}`, confirmText: '确认解绑',
          bodyHtml: `<p>设备码 <code>${member.device_code}</code> 的当日绑定和免登录资格将立即失效。保留已有打卡，换机后可用个人口令继续签到或签退。</p>`,
          onConfirm: async () => {
            await api('/api/admin/members/unbind', { method: 'POST', body: { id } });
            await loadOverview();
            showAlert('已解绑，可用新浏览器继续打卡', 'ok');
          }
        });
      } else if (btn.dataset.act === 'pass') {
        window.UI.openModal({
          title: `设置口令 - ${member.name}`, confirmText: '保存口令',
          bodyHtml: `<label class="field">新口令（留空清除口令）<input id="modalPass" type="password" placeholder="输入口令" /></label><p>保存后将解除原浏览器绑定。</p>`,
          onConfirm: async (dlg) => {
            const pass = dlg.querySelector('#modalPass').value;
            await api('/api/admin/members/pass', { method: 'POST', body: { id, pass } });
            await loadOverview();
            showAlert('成员口令已更新', 'ok');
          }
        });
      } else if (btn.dataset.act === 'leave') {
        openLeave(id);
      }
    } catch (err) { showAlert(err.message, 'err'); }
  });

  document.getElementById('changeAdminPass').addEventListener('click', () => {
    UI.openModal({
      title: `修改管理密码 · ${overview.adminName}`, confirmText: '确认修改并重新登录',
      bodyHtml: `<label class="field">新密码<input id="newAdminPass" type="password" autocomplete="new-password" placeholder="至少 12 位" required></label>
        <label class="field">确认新密码<input id="confirmAdminPass" type="password" autocomplete="new-password" placeholder="再次输入新密码" required></label>
        <label class="switch-line"><input id="showAdminPass" type="checkbox">显示两次输入的密码</label>`,
      onConfirm: async () => {
        const newAdminPass = document.getElementById('newAdminPass').value;
        const confirmAdminPass = document.getElementById('confirmAdminPass').value;
        if (newAdminPass.trim().length < 12) throw new Error('管理密码至少 12 位');
        if (newAdminPass !== confirmAdminPass) throw new Error('两次输入的密码不一致，请重新确认');
        await api('/api/admin/settings', { method: 'POST', body: { newAdminPass, confirmAdminPass } });
        window.location.replace('/admin');
      }
    });
    const dialog = document.getElementById('uiModal');
    const inputs = dialog.querySelectorAll('input[autocomplete="new-password"]');
    document.getElementById('showAdminPass').onchange = event => {
      for (const input of inputs) input.type = event.target.checked ? 'text' : 'password';
    };
    dialog.addEventListener('close', () => {
      for (const input of inputs) input.value = '';
    }, { once: true });
  });

  document.getElementById('saveNetBtn').addEventListener('click', async () => {
    const allowedCidrs = document.getElementById('cidrInput').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    try {
      await api('/api/admin/settings', {
        method: 'POST',
        body: {
          allowedCidrs,
          publicBaseUrl: document.getElementById('publicBaseUrlInput').value.trim(),
          requireLanIp: overview.settings.mode === 'pass' ? undefined : document.getElementById('requireLanIpInput').checked,
          qrTtlSec: Number(document.getElementById('qrTtlInput').value),
          passTtlSec: Number(document.getElementById('passTtlInput').value) * 60,
          requirePersonalPass: overview.settings.mode === 'pass' ? undefined : document.getElementById('requirePassInput').checked
        }
      });
      await loadOverview(true);
      showAlert('网络与安全设置已保存', 'ok');
    } catch (err) { showAlert(err.message, 'err'); }
  });

  document.getElementById('refreshRecentIpBtn').addEventListener('click', async () => {
    try {
      overview.recentClientIps = (await fetchOverview()).recentClientIps;
      renderRecentIps();
    } catch (e) { showAlert(e.message, 'err'); }
  });
  document.getElementById('recentIpBox').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-add-cidr]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const lines = document.getElementById('cidrInput').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.includes(btn.dataset.addCidr)) lines.push(btn.dataset.addCidr);
      await api('/api/admin/settings', { method: 'POST', body: { allowedCidrs: lines, requireLanIp: true, publicBaseUrl: document.getElementById('publicBaseUrlInput').value.trim() } });
      await loadOverview();
      document.getElementById('cidrInput').value = overview.settings.allowedCidrs.join('\n');
      document.getElementById('requireLanIpInput').checked = true;
      showAlert(`已把 ${btn.dataset.addCidr} 加入白名单并保存，IP 限制已开启`);
    } catch (err) { showAlert(err.message, 'err'); btn.disabled = false; }
  });

  setInterval(updateTempBadge, 500);

  window.addEventListener('resize', () => {
    if (overview && currentTab === 'live') {
      lastRenderedQr = '';
      renderQr();
    }
  });
  setInterval(pollLive, 1000);

  document.getElementById('viewDate').value = localToday();
  loadOverview().catch(() => {});
});
