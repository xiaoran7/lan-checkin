'use strict';
let statusData = null;
let submitting = false;
let selectedMemberId = '';
let alertTimer = null;
let scanError = '';

function qrTokenFromUrl() { return new URLSearchParams(window.location.search).get('k') || ''; }
let cutoff = 0;
let countdownDuration = 0;

function updateTimer() {
  const timer = document.getElementById('deadline');
  if (timer.hidden) return;
  const left = Math.max(0, Math.ceil((cutoff - Date.now()) / 1000));
  const parts = [Math.floor(left / 3600), Math.floor(left / 60) % 60, left % 60];
  timer.classList.toggle('long', parts[0] > 0);
  if (!parts[0]) parts.shift();
  timer.closest('.dial').style.setProperty('--remaining', Math.min(100, left / countdownDuration * 100) + '%');
  timer.textContent = parts.map(value => String(value).padStart(2, '0')).join(':');
  if (!left) {
    document.getElementById('heroSub').textContent = '时间已到，正在更新状态';
    document.getElementById('checkinBtn').disabled = true;
    document.getElementById('bindBtn').disabled = true;
  }
}

function showAlert(msg, type = 'ok') {
  const el = document.getElementById('alert');
  el.textContent = msg;
  el.className = `banner ${type}`;
  el.classList.remove('hidden');
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => el.classList.add('hidden'), 9000);
}

function formError(msg, id = 'formErr') {
  const el = document.getElementById(id);
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

function showRules() {
  const data = statusData;
  const windows = (data?.windows || []).filter(win => !win.tempUntil || win.key === data.currentWindow?.key);
  const paired = windows.some(win => win.kind === 'out');
  const times = windows.map(win => `<div><strong>${UI.escapeHtml(win.label)}</strong>
    <span>${UI.escapeHtml(win.start)} – ${UI.escapeHtml(win.end)}${win.grace ? `（宽限 ${Number(win.grace)} 分钟）` : ''}</span></div>`).join('');
  const wifi = data?.requireLanIp ? `先连接${data.targetWifiSsid ? `「${UI.escapeHtml(data.targetWifiSsid)}」` : '指定 Wi-Fi'}。` : '';
  const method = data?.mode === 'qr' ? '每次打卡请扫现场最新二维码，过期后重新扫码。'
    : data?.mode === 'pass' ? '无需扫码。首次输入完整姓名，签到和签退都要验证本人口令。'
    : data?.mode === 'auto' ? '已记住身份的浏览器在签到时段打开页面会自动签到。' : '';
  UI.openModal({
    title: '签到规则', showConfirm: false,
    bodyHtml: `<div class="rules-copy">
      ${times ? `<div class="rules-times">${times}</div>` : '<p>暂时无法获取今日时段，请检查网络后刷新。</p>'}
      <h3>怎么签到？</h3>
      <p>${wifi}${method}${data?.mode === 'pass' ? '没有口令请联系管理员。' : '首次打卡请选择自己的姓名，按提示输入个人口令并确认。'}公共电脑不要勾选“记住我”。</p>
      ${paired ? `<h3>怎么签退？</h3>
      <p>按本人排班签到、签退各一次。签到满 30 分钟后，在签退时段手动确认。${windows.some(win => win.eveningClass) ? '晚课班按管理员排班执行。' : ''}时段按服务器时间，到点截止。</p>` : ''}
      <h3>手机和电脑能换着用吗？</h3>
      <p>手机、电脑都可以。当天一个浏览器只能给一人打卡，${paired ? '签退请用签到时的浏览器。' : '请勿中途切换浏览器。'}当天换机需管理员解绑。次日 00:00 后可换设备，先用新设备签到即可。</p>
    </div>`
  });
}

const missingArrival = '今天没有签到记录，无法签退。若已签到，请联系管理员核对场次。';

function failureReason(error) {
  if (error instanceof TypeError || error instanceof SyntaxError) return '暂时无法确认打卡结果。请检查网络，刷新查看今日记录后再决定是否重试。';
  if (error.code === 'NEED_CHECKIN') return missingArrival;
  if (error.code === 'OUTSIDE_WINDOW') return '当前不在你的打卡时段，请查看今日时段或联系管理员核对排班。';
  if (error.code === 'NEED_LOGIN') return '登录已失效，请刷新页面，重新选择姓名并输入个人口令。';
  if (error.status === 401) return '姓名或个人口令有误，请核对后重试。没有口令请联系管理员。';
  return error.message;
}

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    const err = new Error(data.error || '请求失败');
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

function canSignNow(d) {
  return d.openEnabled && d.networkOk && d.currentWindow && !d.checkoutBlock && (d.mode === 'auto' || d.mode === 'pass' || d.qrValid);
}

function renderMemberGrid() {
  const grid = document.getElementById('memberGrid');
  const kw = (document.getElementById('memberSearch').value || '').trim();
  if (!statusData) return;
  const list = (statusData.memberOptions || []).filter((m) => !kw || m.name.includes(kw));
  if (!list.some(member => String(member.id) === selectedMemberId)) {
    selectedMemberId = '';
    document.getElementById('passInput').value = '';
  }
  grid.innerHTML = list.length
    ? list.map((m) => `<button type="button" role="radio" aria-checked="${String(m.id) === String(selectedMemberId)}" class="member-tile${String(m.id) === String(selectedMemberId) ? ' selected' : ''}" data-mid="${m.id}" data-need="${m.need_pass || statusData.requirePersonalPass}">${window.UI.escapeHtml(m.name)}</button>`).join('')
    : '<div class="muted" style="grid-column:1/-1;text-align:center;padding:14px">只显示当前时段可打卡的成员。请核对姓名和排班，仍找不到请联系管理员。</div>';
  updatePassVisibility();
}

function updatePassVisibility() {
  const btn = document.querySelector(`#memberGrid .member-tile[data-mid="${selectedMemberId}"]`);
  const need = statusData.mode === 'pass' || (btn && (btn.dataset.need === '1' || statusData.requirePersonalPass));
  document.getElementById('passLabel').classList.toggle('hidden', !need);
  document.getElementById('passInput').required = Boolean(need);
}

function render() {
  const d = statusData;
  document.getElementById('siteTitle').textContent = d.siteTitle || '组内签到';
  document.title = d.siteTitle || '组内签到';

  const netBadge = document.getElementById('netBadge');
  document.getElementById('networkStatus').textContent = !d.requireLanIp ? '未限制 IP' : d.networkOk ? '网络正常' : '网络不符';
  netBadge.className = 'badge ' + (!d.requireLanIp ? 'muted' : d.networkOk ? 'ok' : 'err');

  document.getElementById('myIp').textContent = d.ip || '-';
  document.getElementById('serverTime').textContent = d.serverTime.slice(11);
  const selected = d.memberOptions.find(person => String(person.id) === selectedMemberId);
  const passMode = d.mode === 'pass';
  const checkout = (selected?.kind || d.currentWindow?.kind) === 'out';
  const action = checkout ? '签退' : d.currentWindow?.mixed && !selected ? '打卡' : '签到';
  document.getElementById('modeLabel').textContent = passMode ? '联网口令' + action : d.mode === 'qr' ? '动态扫码' + action : checkout ? '手动签退' : '联网自动签到';
  document.getElementById('cameraTitle').textContent = `对准现场${action}码`;

  const targetSsidText = d.targetWifiSsid ? `「${d.targetWifiSsid}」` : '目标 Wi-Fi';
  document.getElementById('targetSsidText').textContent = targetSsidText;
  document.getElementById('networkNext').textContent = passMode ? '网络验证通过后，按提示输入本人姓名和个人口令，无需扫码。' : d.mode === 'qr'
    ? '网络验证通过后，请扫描现场最新二维码。' : checkout ? '网络验证通过后，请手动确认签退。' : '网络验证通过后，请选择姓名签到。已记住身份的浏览器会在签到时段自动签到。';

  // Hero state
  const hero = document.getElementById('stateBox');
  const heroIcon = document.getElementById('heroIcon');
  const heroTitle = document.getElementById('heroTitle');
  const heroSub = document.getElementById('heroSub');
  const timer = document.getElementById('deadline');
  const myCur = d.currentWindow && d.myCheckins.find(entry => entry.window_key === d.currentWindow.key);
  const ready = canSignNow(d) && !myCur;
  const mode = document.getElementById('accessMode');
  mode.hidden = !ready;
  mode.textContent = passMode ? '口令验证 · 免扫码' : d.mode === 'qr' ? '扫码验证通过' : '联网模式 · 无需扫码';
  if (!ready || d.member) formError('');
  if (!ready || !d.member) formError('', 'signErr');
  scanner.show(Boolean(d.networkOk && d.openEnabled && d.currentWindow && d.mode === 'qr' && !d.checkoutBlock && !ready && !myCur));
  document.getElementById('networkGuide').classList.toggle('hidden', d.networkOk || Boolean(myCur));
  let state = 'waiting';
  let iconName = 'clock';
  let title;
  let sub;
  if (myCur) {
    state = 'success';
    iconName = 'check';
    title = action + '成功';
    sub = d.currentWindow.label + ' · ' + UI.formatTime(myCur.ts);
  } else if (!d.networkOk) {
    iconName = 'wifi';
    title = '请切换网络';
    sub = '当前网络未通过验证，请连接' + targetSsidText;
  } else if (!d.openEnabled) {
    iconName = 'pause';
    title = action + '暂停';
    sub = '请等待管理员恢复开放';
  } else if (!d.currentWindow) {
    const next = d.windows.filter(win => win.start > d.serverTime.slice(11)).sort((first, second) => first.start.localeCompare(second.start))[0];
    title = '暂未开放';
    sub = next ? `${next.start} 开始${next.kind ? next.label : '签到'}` : '今日暂无后续时段';
  } else if (d.checkoutBlock) {
    title = d.needsCheckin ? '无法签退' : '暂不能签退';
    sub = d.needsCheckin ? missingArrival : d.checkoutBlock;
  } else if (!ready) {
    iconName = 'qr';
    title = checkout ? '请扫描签退码' : d.currentWindow.eveningClass ? '请扫码晚课签到' : '请扫描现场码';
    sub = scanError || '扫描大屏或海报上的最新二维码';
  } else {
    state = d.currentPhase === 'late' ? 'late' : 'ready';
    title = d.currentWindow.mixed ? action : d.currentWindow.label;
    const passFirst = d.mode === 'qr' && d.passExpiresAt && d.passExpiresAt <= d.closesAt;
    const expiresAt = passFirst ? d.passExpiresAt : d.closesAt;
    const nextCutoff = d.receivedAt + expiresAt - d.nowMs;
    if (timer.hidden || Math.abs(nextCutoff - cutoff) > 1000) countdownDuration = Math.max(1, (expiresAt - d.nowMs) / 1000);
    cutoff = nextCutoff;
    sub = (state === 'late' ? '迟到宽限中 · ' : '') + (passFirst ? '扫码资格剩余时间'
      : d.currentWindow.mixed ? '当前场次剩余时间' : `距离${action}截止`);
  }
  hero.className = 'm-hero ' + state;
  timer.hidden = !ready;
  heroIcon.hidden = Boolean(ready);
  if (!ready) hero.querySelector('.dial').style.removeProperty('--remaining');
  if (!ready && heroIcon.dataset.icon !== iconName) {
    heroIcon.innerHTML = UI.icon(iconName);
    heroIcon.dataset.icon = iconName;
  }
  if (heroTitle.textContent !== title) heroTitle.textContent = title;
  heroSub.textContent = sub;

  const strip = document.getElementById('winStrip');
  strip.innerHTML = (d.windows || []).map((w) => {
    const rec = d.myCheckins.find((c) => c.window_key === w.key);
    const onLeave = (d.leaveWindows || []).includes(w.key);
    const active = d.openEnabled && (d.currentWindow?.key === w.key || d.currentWindow?.keys?.includes(w.key));
    const status = rec ? '已完成 ' + UI.formatTime(rec.ts).slice(0, 5) : onLeave ? '请假' : active ? '进行中' : '';
    const kind = rec ? 'ok' : onLeave ? 'info' : 'muted';
    return `<div class="win-chip${active ? ' active' : ''}"><strong>${UI.escapeHtml(w.label)}</strong><span>${w.start} – ${w.end}</span>${status ? '<span class="badge ' + kind + '">' + status + '</span>' : ''}</div>`;
  }).join('');

  document.getElementById('loginCard').classList.toggle('hidden', Boolean(d.member) || !canSignNow(d));
  document.getElementById('loginTitle').textContent = passMode ? '验证本人身份' : '选择你的姓名';
  document.getElementById('nameField').classList.toggle('hidden', !passMode);
  document.getElementById('memberSearch').parentElement.hidden = passMode;
  document.getElementById('memberGrid').hidden = passMode;
  document.getElementById('rememberLabel').textContent = passMode ? '记住姓名，下次仍需输入口令' : '在这台个人设备上记住我';
  document.getElementById('signCard').classList.toggle('hidden', !d.member);
  document.getElementById('signPassField').classList.toggle('hidden', !passMode || !ready);

  const buttonText = submitting ? `正在${action}…` : `确认${action}`;
  if (d.member) {
    const bound = d.member.device_date === d.date;
    document.getElementById('bindingState').textContent = bound ? '今日已绑定 · 00:00 解除' : '已记住身份 · 今日未绑定';
    const forget = document.getElementById('forgetDevice');
    forget.classList.toggle('hidden', !d.member.remembered);
    forget.textContent = bound ? '明天起不再记住我' : '取消记住并切换账号';
    document.getElementById('currentName').textContent = d.member.name;
    document.getElementById('deviceCode').textContent = d.member.device_code;
    const btn = document.getElementById('checkinBtn');
    document.getElementById('noteInput').closest('label').classList.toggle('hidden', !canSignNow(d) || Boolean(myCur));
    btn.classList.toggle('hidden', !ready);
    btn.disabled = submitting || !canSignNow(d) || Boolean(myCur);
    btn.textContent = buttonText;
  }

  const bindBtn = document.getElementById('bindBtn');
  bindBtn.disabled = submitting || !canSignNow(d);
  bindBtn.textContent = buttonText;
  updateTimer();
}

async function refresh() {
  const k = qrTokenFromUrl();
  const previous = statusData;
  statusData = await api('/api/status' + (k ? '?k=' + encodeURIComponent(k) : ''));
  statusData.receivedAt = Date.now();
  if (statusData.qrValid || previous?.currentWindow?.key !== statusData.currentWindow?.key || previous?.date !== statusData.date) scanError = '';
  if (k && statusData.qrError) scanError = statusData.qrError.includes('过期') ? '二维码已过期，请重新扫码' : '二维码无效，请重新扫码';
  if (document.getElementById('alert').classList.contains('err')) document.getElementById('alert').classList.add('hidden');
  if (k || new URLSearchParams(location.search).has('p')) window.history.replaceState({}, '', window.location.pathname);
  if (previous?.mode !== statusData.mode || JSON.stringify(previous?.memberOptions) !== JSON.stringify(statusData.memberOptions) ||
      previous?.requirePersonalPass !== statusData.requirePersonalPass) {
    if (!statusData.memberOptions.some(item => String(item.id) === selectedMemberId)) {
      selectedMemberId = '';
      document.getElementById('memberSearch').value = '';
      document.getElementById('passInput').value = '';
    }
    renderMemberGrid();
  }
  if (previous?.currentWindow?.key !== statusData.currentWindow?.key || previous?.date !== statusData.date ||
      previous?.mode !== statusData.mode || previous?.member?.id !== statusData.member?.id || !canSignNow(statusData)) {
    document.getElementById('memberName').value = '';
    document.getElementById('passInput').value = '';
    document.getElementById('signPass').value = '';
    document.getElementById('alert').classList.add('hidden');
    document.getElementById('noteInput').value = '';
    formError('');
    formError('', 'signErr');
  }
  render();
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('rulesBtn').onclick = showRules;
  document.getElementById('deviceHelp').innerHTML = UI.helpIcon('当天换机请联系管理员核对设备码并解绑。次日首次签到可换设备，换机成功后旧浏览器不再免登录。');
  document.getElementById('forgetDevice').onclick = async () => {
    try {
      const result = await api('/api/forget', { method: 'POST' });
      await refresh();
      showAlert(result.bound ? '已取消记住，今天仍需用本浏览器签退' : '已取消记住');
    } catch (error) { showAlert(error.message, 'err'); }
  };
  document.getElementById('memberSearch').addEventListener('input', renderMemberGrid);
  document.getElementById('memberGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.member-tile');
    if (!btn) return;
    if (selectedMemberId !== btn.dataset.mid) document.getElementById('passInput').value = '';
    selectedMemberId = btn.dataset.mid;
    formError('');
    document.querySelectorAll('.member-tile').forEach(item => {
      item.classList.toggle('selected', item === btn);
      item.setAttribute('aria-checked', String(item === btn));
    });
    updatePassVisibility();
    render();
  });
  document.getElementById('togglePassBtn').addEventListener('click', () => {
    const inp = document.getElementById('passInput');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    const toggle = document.getElementById('togglePassBtn');
    toggle.setAttribute('aria-label', show ? '隐藏口令' : '显示口令');
    toggle.innerHTML = UI.icon(show ? 'hide' : 'eye');
  });

  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting || !canSignNow(statusData) || Date.now() >= cutoff) return;
    const passMode = statusData.mode === 'pass';
    const name = document.getElementById('memberName').value.trim();
    if (passMode && !name) return formError('请输入你的完整姓名');
    if (!passMode && !selectedMemberId) return formError('请先点击选择你的姓名');
    const pass = document.getElementById('passInput').value;
    if (!document.getElementById('passLabel').classList.contains('hidden') && !pass) return formError('请输入个人口令');

    submitting = true;
    render();
    formError('');
    try {
      const data = await api('/api/login', {
        method: 'POST',
        body: { ...(passMode ? { name } : { memberId: Number(selectedMemberId) }), pass, doCheckin: true, remember: document.getElementById('rememberDevice').checked }
      });
      document.getElementById('passInput').value = '';
      document.getElementById('rememberDevice').checked = false;
      if (data.status === 'late') showAlert('超过正常截止时间，本次记为迟到', 'warn');
      await refresh();
    } catch (err) {
      formError(failureReason(err));
    } finally {
      submitting = false;
      render();
    }
  });

  document.getElementById('checkinBtn').addEventListener('click', async () => {
    if (submitting || !canSignNow(statusData) || Date.now() >= cutoff) return;
    const pass = statusData.mode === 'pass' ? document.getElementById('signPass').value : undefined;
    const errorId = 'signErr';
    if (pass === '') return formError('请输入个人口令', errorId);
    submitting = true;
    render();
    try {
      const data = await api('/api/checkin', { method: 'POST', body: { note: document.getElementById('noteInput').value, pass } });
      document.getElementById('signPass').value = '';
      if (data.status === 'late') showAlert('超过正常截止时间，本次记为迟到', 'warn');
      formError('', errorId);
      await refresh();
    } catch (err) {
      formError(failureReason(err), errorId);
    } finally { submitting = false; render(); }
  });

  const sync = () => {
    if (!document.hidden && !submitting) refresh().catch(() => showAlert('连接中断，正在重新检测…', 'err'));
  };
  sync();
  document.addEventListener('visibilitychange', sync);
  setInterval(updateTimer, 500);
  setInterval(sync, 4000);
});
