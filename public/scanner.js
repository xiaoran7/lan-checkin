'use strict';

const scanner = (() => {
  const panel = document.getElementById('scanner');
  const button = document.getElementById('scanBtn');
  const hint = document.getElementById('scanHint');
  const camera = document.getElementById('camera');
  const preview = document.getElementById('preview');
  const status = document.getElementById('cameraStatus');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let timer;

  function stop() {
    clearTimeout(timer);
    preview.srcObject?.getTracks().forEach(track => track.stop());
    preview.srcObject = null;
    camera.close();
  }

  function explain(message) {
    stop();
    hint.hidden = false;
    hint.textContent = message + '也可使用系统相机扫描现场码，再用绑定的浏览器打开。';
  }

  function read() {
    if (!camera.open || !preview.srcObject) return;
    try {
      const { width, height } = canvas;
      context.drawImage(preview, 0, 0, width, height);
      const result = window.jsQR(context.getImageData(0, 0, width, height).data, width, height, { inversionAttempts: 'dontInvert' });
      if (result) {
        const address = URL.canParse(result.data) ? new URL(result.data) : null;
        const token = address?.searchParams.get('k');
        if (address?.origin === location.origin && address.pathname === '/' && token) {
          stop();
          location.replace('/?k=' + encodeURIComponent(token));
          return;
        }
        status.textContent = '不是本站签到码，请对准现场二维码。';
      }
      timer = setTimeout(read, 200);
    } catch {
      explain('识别失败，请重新打开相机。');
    }
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    hint.hidden = true;
    status.textContent = '请允许访问相机，画面仅在本机识别。';
    camera.showModal();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
      if (!camera.open) return stream.getTracks().forEach(track => track.stop());
      preview.srcObject = stream;
      await Promise.all([preview.play(), import('/assets/jsQR.js')]);
      if (!camera.open) return;
      const scale = Math.min(1, 800 / Math.max(preview.videoWidth, preview.videoHeight));
      canvas.width = Math.round(preview.videoWidth * scale);
      canvas.height = Math.round(preview.videoHeight * scale);
      status.textContent = '请保持画面稳定，二维码完整入镜。';
      read();
    } catch (error) {
      if (camera.open) explain(error.name === 'NotAllowedError' ? '相机权限未开启，请检查网站权限。' : '无法打开相机，请检查设备是否被占用。');
    } finally {
      button.disabled = false;
    }
  });
  camera.addEventListener('close', stop);
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    button.hidden = true;
    explain(!window.isSecureContext ? '网页相机需要 HTTPS 或本机地址。' : '当前浏览器不支持网页扫码。');
  }
  return {
    show(visible) {
      panel.classList.toggle('hidden', !visible);
      if (!visible && camera.open) stop();
    }
  };
})();
