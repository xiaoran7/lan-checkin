'use strict';
let currentExpiresAt = 0;
let currentUrl = '';
let currentTtl = 60;
let lastKnownSigned = null;
let lastWindow;

function popToast(text) {
  const el = document.createElement('div');
  el.className = 'toast-pop';
  el.textContent = text;
  document.getElementById('popLayer').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function refreshBoard() {
  const res = await fetch('/api/board', { cache: 'no-store' });
  if (res.status === 401) { window.location.href = '/admin?next=/board'; return; }
  if (!res.ok) throw new Error('数据不可用');
  const d = await res.json();
  const active = Boolean(d.settings.openEnabled && d.currentWindow);
  const dynamic = d.settings.mode === 'qr';
  document.getElementById('codeNotice').hidden = active;
  document.getElementById('noticeText').textContent = d.settings.openEnabled ? '请等待开放' : '已暂停';
  document.getElementById('codeBox').classList.toggle('hidden', !active);
  document.getElementById('timerBlock').classList.toggle('hidden', !active || !dynamic);
  const activity = d.date + '/' + d.currentWindow?.key;
  if (lastWindow !== activity) lastKnownSigned = null;
  lastWindow = activity;
  document.getElementById('boardTitle').textContent = d.siteTitle || '组内签到';
  document.title = `${d.siteTitle || '组内签到'} - 投屏`;
  document.getElementById('signedNum').textContent = d.stats.signedCount;
  document.getElementById('totalNum').textContent = d.stats.expectedCount;
  document.getElementById('leaveBadge').textContent = `请假 ${d.stats.leaveCount} 人`;
  document.getElementById('serverNow').textContent = d.serverNow.slice(11);
  const pct = d.stats.expectedCount ? Math.round((d.stats.signedCount / d.stats.expectedCount) * 100) : 0;
  document.getElementById('progressInner').style.width = `${pct}%`;
  const action = d.currentWindow?.kind === 'out' ? '签退' : d.currentWindow?.mixed && !d.currentWindow.kind ? '打卡' : '签到';
  const method = dynamic ? '动态扫码' + action : d.settings.mode === 'pass' ? '联网口令' + action
    : action === '签到' ? '联网自动签到' : '联网确认' + action;
  document.querySelectorAll('[data-action]').forEach(label => { label.textContent = action; });
  document.getElementById('boardModeLabel').textContent = method;
  const status = document.getElementById('boardStatus');
  status.textContent = !d.settings.openEnabled ? '已暂停' : active ? '开放中' : '未开放';
  status.classList.toggle('open', active);
  const current = d.currentWindow;
  document.getElementById('boardWindowLabel').textContent = current?.label || '现场签到';
  document.getElementById('boardTime').textContent = current
    ? current.start + ' – ' + current.end + (current.grace ? '  ·  宽限 ' + current.grace + ' 分钟' : '') : '';
  document.getElementById('wifiLabel').textContent = (d.settings.targetWifiSsid ? `连接 ${d.settings.targetWifiSsid} · ` : '') +
    (dynamic ? method : d.settings.mode === 'pass' ? '无需扫码 · 输入个人口令' : '固定网址入口 · 无需扫码');

  const showUrl = d.settings.mode === 'qr' ? d.qr.url : d.qr.baseUrl;
  if (!active) currentUrl = '';
  if (!active || !dynamic) currentExpiresAt = 0;
  if (active && showUrl !== currentUrl) {
    currentExpiresAt = dynamic ? Date.now() + d.qr.remainingSec * 1000 : 0;
    currentTtl = d.qr.ttlSec || 60;
    window.QR.toCanvas(document.getElementById('boardQr'), showUrl, 10, 4);
    currentUrl = showUrl;
  }

  function chips(id, names, kind, empty) {
    const box = document.getElementById(id);
    const content = JSON.stringify([names, empty]);
    if (box.dataset.content === content) return;
    box.dataset.content = content;
    box.replaceChildren(...names.map(name => {
      const element = document.createElement('span');
      element.className = 'chip ' + kind;
      element.textContent = name;
      return element;
    }));
    if (!names.length) box.textContent = empty;
  }

  const pending = d.stats.unsignedNames;
  chips('unsignedChips', pending, 'waiting', d.stats.activeCount ? '本场无待签人员' : '暂无应签成员');
  chips('signedChips', d.signedNames, '', '暂无');
  document.getElementById('unsignedCount').textContent = pending.length;
  document.getElementById('signedCountLabel').textContent = '（' + d.signedNames.length + '）';
  if (lastKnownSigned !== null && d.stats.signedCount > lastKnownSigned) {
    const diff = d.stats.signedCount - lastKnownSigned;
    popToast(`新${action} +${diff}，当前已${action} ${d.stats.signedCount} 人`);
  }
  lastKnownSigned = d.stats.signedCount;
}

document.addEventListener('DOMContentLoaded', () => {
  const privacy = document.getElementById('privacyLink');
  const fullscreen = document.getElementById('fsLink');
  function setPrivacy(hidden) {
    document.body.classList.toggle('private', hidden);
    const label = hidden ? '显示姓名' : '隐藏姓名';
    privacy.setAttribute('aria-label', label);
    privacy.innerHTML = UI.icon(hidden ? 'eye' : 'hide') + '<span>' + label + '</span>';
  }
  setPrivacy(sessionStorage.getItem('private') === 'true');
  privacy.onclick = () => {
    const hidden = !document.body.classList.contains('private');
    sessionStorage.setItem('private', String(hidden));
    setPrivacy(hidden);
  };
  fullscreen.hidden = !document.fullscreenEnabled;
  fullscreen.onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { popToast('当前环境不支持全屏'); }
  };
  document.onfullscreenchange = () => {
    const label = document.fullscreenElement ? '退出全屏' : '全屏显示';
    fullscreen.setAttribute('aria-label', label);
    fullscreen.querySelector('span').textContent = label;
  };
  setInterval(() => {
    const left = Math.max(0, Math.ceil((currentExpiresAt - Date.now()) / 1000));
    if (!left && currentExpiresAt) {
      document.getElementById('codeBox').classList.add('hidden');
      currentUrl = '';
    }
    document.getElementById('qrCountdown').textContent = left;
    document.getElementById('timerBar').style.width = `${Math.min(100, Math.max(0, (left / currentTtl) * 100))}%`;
  }, 300);
  async function poll() {
    try {
      if (!document.hidden) await refreshBoard();
    } catch {
      document.getElementById('boardStatus').textContent = '';
      currentUrl = '';
      document.getElementById('codeNotice').hidden = false;
      document.getElementById('noticeText').textContent = '连接中断，正在重试';
      document.getElementById('codeBox').classList.add('hidden');
      document.getElementById('timerBlock').classList.add('hidden');
    }
    setTimeout(poll, 1000);
  }
  poll();
});
