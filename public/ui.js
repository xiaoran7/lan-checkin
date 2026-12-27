'use strict';
const ICONS = {
  check: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v7h-4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 15v3M12 10v8M17 6v12"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  scan: '<path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3m5-4 3 3 5-6" stroke-width="2.6"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18M7 15h.1M12 15h.1"/>',
  logout: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M9 12h12m-5-5 5 5-5 5"/>',
  external: '<path d="M10 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5M14 3h7v7M10 14 21 3"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>',
  wifi: '<path d="M2 8a16 16 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0" stroke-width="2.7"/><circle cx="12" cy="20" r="1" fill="currentColor"/>',
  eye: '<path d="M2 12Q12-3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  hide: '<path d="M3 3l18 18M9 5a11 11 0 0 1 13 7l-3 4M5 8l-3 4q6 10 14 6M10 10a3 3 0 0 0 4 4"/>',
  fullscreen: '<path d="M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6"/>',
  pause: '<path d="M8 5v14m8-14v14" stroke-width="2.8"/>',
  play: '<path d="M6 4v16l13-8z"/>',
  tick: '<path d="m5 12 4.5 4.5L19 7"/>',
  arrowLeft: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  help: '<circle cx="12" cy="12" r="9.5" style="stroke:#667085"/><path d="M9.6 9a2.5 2.5 0 0 1 4.85.83c0 1.67-2.45 2-2.45 3.67" style="stroke:#667085"/><circle cx="12" cy="16.6" r="0.7" fill="#667085" stroke="none"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};

function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ICONS.check}</svg>`;
}

document.querySelectorAll('[data-icon]').forEach(element => {
  element.insertAdjacentHTML('afterbegin', icon(element.dataset.icon));
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function helpIcon(text) {
  const id = 'hp-' + Math.random().toString(36).slice(2, 8);
  return `<span class="help-wrap">` +
    `<button type="button" class="icon-btn" aria-label="查看说明" aria-expanded="false" aria-controls="${id}">${icon('help')}</button>` +
    `<span class="help-popover hidden" id="${id}" role="tooltip">${escapeHtml(text)}</span>` +
    `</span>`;
}

function positionHelp(pop) {
  const anchor = pop.parentElement.getBoundingClientRect();
  const panel = pop.closest('.panel-scroll');
  const area = panel?.getBoundingClientRect();
  const view = window.visualViewport;
  const left = Math.max(area?.left ?? 0, view?.offsetLeft ?? 0) + 12;
  const right = Math.min(panel ? area.left + panel.clientWidth : document.documentElement.clientWidth, view ? view.offsetLeft + view.width : innerWidth) - 12;
  const width = Math.min(280, right - left);
  const above = anchor.top - Math.max(area?.top ?? 0, view?.offsetTop ?? 0) - 16;
  const below = Math.min(area?.bottom ?? innerHeight, view ? view.offsetTop + view.height : innerHeight) - anchor.bottom - 16;
  pop.style.width = `${width}px`;
  pop.style.left = `${Math.max(left, Math.min(anchor.left, right - width)) - anchor.left}px`;
  pop.classList.remove('hidden');
  const flip = above > below || (pop.closest('.device-info') && above >= pop.scrollHeight);
  pop.classList.toggle('above', flip);
  pop.style.maxHeight = `${flip ? above : below}px`;
  pop.scrollTop = 0;
}

function closeHelp() {
  const pop = document.querySelector('.help-popover:not(.hidden)');
  if (!pop) return;
  pop.classList.add('hidden');
  const button = pop.previousElementSibling;
  button.setAttribute('aria-expanded', 'false');
  return button;
}

document.addEventListener('click', event => {
  if (event.target.closest('.help-popover')) {
    event.preventDefault();
    return;
  }
  const button = event.target.closest('.help-wrap > button');
  const previous = closeHelp();
  if (!button || button === previous) return;
  button.setAttribute('aria-expanded', 'true');
  positionHelp(button.nextElementSibling);
});

function repositionHelp() {
  const pop = document.querySelector('.help-popover:not(.hidden)');
  if (pop) positionHelp(pop);
}

window.addEventListener('resize', repositionHelp);
window.visualViewport?.addEventListener('resize', repositionHelp);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeHelp()?.focus();
});

// Accessible modal dialog with focus trap & return focus to trigger
let lastFocused = null;

function openModal({ title, bodyHtml, confirmText = '确认', showConfirm = true, onConfirm }) {
  lastFocused = document.activeElement;
  let dlg = document.getElementById('uiModal');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'uiModal';
    dlg.className = 'modal';
    document.body.appendChild(dlg);
  }
  dlg.innerHTML = `<div class="modal-body">` +
    `<h2 id="uiModalTitle" style="margin-bottom:14px">${escapeHtml(title)}</h2>` +
    `<div class="modal-content">${bodyHtml}</div>` +
    `<div class="modal-actions">` +
    `<button type="button" data-close>${showConfirm ? '取消' : '关闭'}</button>` +
    (showConfirm ? `<button type="button" class="primary" data-ok>${escapeHtml(confirmText)}</button>` : '') +
    `</div></div>`;
  dlg.setAttribute('aria-labelledby', 'uiModalTitle');

  const close = () => {
    dlg.close();
    dlg.replaceChildren();
    document.body.classList.remove('modal-open');
    if (lastFocused && document.contains(lastFocused)) lastFocused.focus();
  };

  dlg.querySelector('[data-close]').addEventListener('click', close);
  dlg.oncancel = event => { event.preventDefault(); close(); };
  dlg.onclick = event => { if (event.target === dlg) close(); };

  if (showConfirm) {
    dlg.querySelector('[data-ok]').addEventListener('click', async () => {
      const okBtn = dlg.querySelector('[data-ok]');
      if (onConfirm) {
        okBtn.disabled = true;
        try {
          const keep = await onConfirm(dlg);
          if (!keep) close();
        } catch (err) {
          onConfirmError(dlg, err);
        } finally {
          okBtn.disabled = false;
        }
      } else close();
    });
  }

  document.body.classList.add('modal-open');
  dlg.showModal();
  const firstInput = dlg.querySelector('input, select, textarea');
  if (firstInput) firstInput.focus();
  else dlg.querySelector('[data-close]').focus();
  return { close };
}

function onConfirmError(dlg, err) {
  const box = dlg.querySelector('.modal-content');
  let errEl = box.querySelector('.modal-err');
  if (!errEl) {
    errEl = document.createElement('p');
    errEl.className = 'modal-err';
    errEl.style.cssText = 'color:#b42318;font-size:13px;margin:10px 0 0;';
    errEl.setAttribute('role', 'alert');
    box.appendChild(errEl);
  }
  errEl.textContent = err.message || '操作失败';
}

function formatTime(iso) {
  const dt = new Date(iso);
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`;
}

window.UI = { icon, escapeHtml, helpIcon, openModal, formatTime };
