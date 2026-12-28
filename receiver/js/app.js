(function () {
  'use strict';

  const { TransferReceiver, formatRanges, safeFileName } = globalThis.QRDecoder;
  // jsQRは映像の大きさや角度によってQRのサイズを誤認し、同じ構図では失敗し続ける。
  // フレームごとに解析サイズを変えて、固定したカメラでも読み取れるようにする。
  const SCAN_SCALES = [1, 0.9, 0.8];
  const $ = (id) => document.getElementById(id);

  const ui = {
    camera: $('camera'), scanInterval: $('scan-interval'),
    start: $('start'), stop: $('stop'), reset: $('reset'),
    video: $('video'), viewer: document.querySelector('.viewer'), mirror: $('mirror'),
    state: $('state'), message: $('message'),
    transferId: $('transfer-id'), content: $('content'), count: $('count'), missingCount: $('missing-count'),
    progress: $('progress'), percent: $('percent'), missing: $('missing'),
    result: $('result'), text: $('text'), sha256: $('sha256'),
    fileInfo: $('file-info'), fileName: $('file-name'), fileSize: $('file-size'),
    copy: $('copy'), save: $('save'), resultMessage: $('result-message'),
  };

  const frame = document.createElement('canvas');
  const frameContext = frame.getContext('2d', { willReadFrequently: true });

  // 読み込み後にネットワークを切断しても使えるよう、最初に1度だけ起動する。
  const scanner = new Worker('js/scanner.js?v=0.3.0');
  let scannerReady = false;
  let scanId = 0;
  let onScanned = null;
  let scaleIndex = 0;

  let receiver = new TransferReceiver();
  let restored = null;
  let finished = false; // 全チャンク受信後。リセットまで新しいQRを受け付けない
  let stream = null;
  let scanTimer = null;
  let detectedTimer = null;
  let cameraSession = 0; // 開始処理中の停止・切り替えを検出するための番号

  const CAMERA_ERRORS = {
    NotAllowedError: 'カメラの利用が許可されていません。ブラウザとOSのカメラ権限を確認してください',
    NotFoundError: 'カメラが見つかりません',
    NotReadableError: 'カメラを開始できません。他のアプリが使用していないか確認してください',
    OverconstrainedError: '選択したカメラを利用できません。別のカメラを選択してください',
  };

  function showMessage(text, isError = false) {
    ui.message.textContent = text;
    ui.message.classList.toggle('error', isError);
  }

  function setState(text, kind = '') {
    ui.state.textContent = text;
    ui.state.dataset.kind = kind;
  }

  function updateProgress() {
    const { id, kind, name, total, received } = receiver;
    const missing = receiver.missing();
    // 切り捨てにして、未受信が残っている間は100%と表示しない。
    const percent = total ? Math.floor((received / total) * 100) : 0;
    ui.transferId.textContent = id ?? '-';
    ui.content.textContent = kind === 'file' ? safeFileName(name) : kind === 'text' ? 'テキスト' : '-';
    ui.count.textContent = total ? `${received} / ${total}` : '- / -';
    ui.missingCount.textContent = total ? String(missing.length) : '-';
    ui.progress.value = percent;
    ui.percent.textContent = `${percent}%`;
    ui.missing.textContent = total ? formatRanges(missing) || 'なし' : '-';
  }

  function updateButtons() {
    const active = stream !== null;
    ui.start.disabled = !scannerReady || active || finished;
    ui.stop.disabled = !active;
  }

  async function finish() {
    finished = true;
    stopCamera();
    setState('復元中');
    const target = receiver;
    try {
      const result = await target.restore();
      if (target !== receiver) return; // 復元中にリセットされた
      restored = result;
      const isFile = result.kind === 'file';
      ui.text.hidden = isFile;
      ui.copy.hidden = isFile;
      ui.fileInfo.hidden = !isFile;
      ui.save.textContent = isFile ? 'ファイルを保存' : 'TXT保存';
      if (isFile) {
        ui.fileName.textContent = result.name;
        ui.fileSize.textContent = result.bytes.length.toLocaleString();
      } else {
        ui.text.textContent = result.text;
      }
      ui.sha256.textContent = result.sha256;
      ui.resultMessage.textContent = '';
      ui.result.hidden = false;
      setState('完了', 'ok');
      showMessage('SHA-256の一致を確認しました');
    } catch (error) {
      if (target !== receiver) return;
      setState('エラー', 'error');
      showMessage(`${error.message}。リセットして受信し直してください`, true);
    }
  }

  function handleQr(text) {
    const result = receiver.accept(text);
    switch (result.status) {
      case 'added':
        showMessage(`チャンク ${result.seq} を受信しました`);
        updateProgress();
        if (receiver.isComplete) finish();
        break;
      case 'duplicate':
        break;
      case 'other-transfer':
        showMessage(`別の転送(ID: ${result.id})のQRを無視しました。新しい転送を受信するにはリセットしてください`, true);
        break;
      case 'conflict':
        showMessage(`チャンク ${result.seq} で受信済みデータとの矛盾を検出しました`, true);
        break;
      case 'invalid':
        showMessage(result.reason, true);
        break;
    }
  }

  function flashDetected() {
    ui.viewer.classList.add('detected');
    clearTimeout(detectedTimer);
    detectedTimer = setTimeout(() => ui.viewer.classList.remove('detected'), 400);
  }

  function decode(image) {
    const id = ++scanId;
    return new Promise((resolve) => {
      onScanned = (result) => { if (result.id === id) resolve(result.text); };
      scanner.postMessage({ id, image }, [image.data.buffer]);
    });
  }

  async function scanFrame(session) {
    const { videoWidth, videoHeight } = ui.video;
    if (ui.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !videoWidth) return;
    const scale = SCAN_SCALES[scaleIndex++ % SCAN_SCALES.length];
    const width = Math.round(videoWidth * scale);
    const height = Math.round(videoHeight * scale);
    if (frame.width !== width || frame.height !== height) {
      frame.width = width;
      frame.height = height;
    }
    frameContext.drawImage(ui.video, 0, 0, width, height);
    const image = frameContext.getImageData(0, 0, width, height);
    const target = receiver;
    const text = await decode(image);
    // 解析中に停止・リセットされた場合、古い映像の結果は使わない。
    if (!text || session !== cameraSession || target !== receiver) return;
    flashDetected();
    handleQr(text);
  }

  async function scanLoop(session) {
    if (session !== cameraSession) return;
    const startedAt = performance.now();
    await scanFrame(session);
    if (session !== cameraSession) return; // 受信完了によりカメラが停止した
    const wait = Number(ui.scanInterval.value) - (performance.now() - startedAt);
    scanTimer = setTimeout(scanLoop, Math.max(10, wait), session);
  }

  function stopCamera() {
    cameraSession++;
    clearTimeout(scanTimer);
    if (stream) stream.getTracks().forEach((track) => track.stop());
    stream = null;
    ui.video.srcObject = null;
    if (!finished) setState('停止中');
    updateButtons();
  }

  async function refreshCameras(selectedId) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cameras = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
    if (cameras.length === 0) return;
    ui.camera.replaceChildren(
      ...cameras.map((d, i) => new Option(d.label || `カメラ ${i + 1}`, d.deviceId)),
    );
    if (selectedId) ui.camera.value = selectedId;
  }

  async function startCamera() {
    if (finished) return;
    stopCamera();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setState('エラー', 'error');
      showMessage('カメラAPIを利用できません。http://localhost またはHTTPSで開いてください', true);
      return;
    }
    const session = cameraSession;
    ui.start.disabled = true;
    ui.stop.disabled = false;
    setState('カメラ起動中');
    showMessage('');
    let opened = null;
    try {
      const deviceId = ui.camera.value;
      opened = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' }),
        },
      });
      if (session !== cameraSession) {
        opened.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = opened;
      const [track] = stream.getVideoTracks();
      track.addEventListener('ended', () => {
        if (session !== cameraSession) return;
        stopCamera();
        showMessage('カメラが切断されました', true);
      });
      ui.video.srcObject = stream;
      await ui.video.play();
      if (session !== cameraSession) return;
      await refreshCameras(track.getSettings().deviceId);
      if (session !== cameraSession) return;
      setState('読み取り中', 'active');
      updateButtons();
      scanLoop(session);
    } catch (error) {
      if (session !== cameraSession) return;
      stopCamera();
      setState('エラー', 'error');
      showMessage(CAMERA_ERRORS[error.name] || `カメラを開始できません: ${error.message}`, true);
    }
  }

  function reset() {
    receiver = new TransferReceiver();
    restored = null;
    finished = false;
    ui.result.hidden = true;
    ui.text.textContent = '';
    ui.sha256.textContent = '';
    showMessage('受信データを破棄しました');
    if (!stream) setState('停止中');
    updateProgress();
    updateButtons();
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(restored.text);
      ui.resultMessage.textContent = 'コピーしました';
    } catch {
      ui.resultMessage.textContent = 'コピーできませんでした。テキストを選択してコピーしてください';
    }
  }

  function save() {
    const isFile = restored.kind === 'file';
    const type = isFile ? 'application/octet-stream' : 'text/plain;charset=utf-8';
    const url = URL.createObjectURL(new Blob([restored.bytes], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = isFile ? restored.name : `qr-transfer-${receiver.id}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    ui.resultMessage.textContent = `${link.download} の保存を開始しました`;
  }

  scanner.addEventListener('message', ({ data }) => {
    if (data.ready) {
      scannerReady = true;
      setState('停止中');
      updateButtons();
    } else if (onScanned) {
      onScanned(data);
    }
  });
  scanner.addEventListener('error', () => {
    scannerReady = false;
    stopCamera();
    setState('エラー', 'error');
    showMessage('QR解析処理を利用できません。通信できる状態でページを再読み込みしてください', true);
  });
  // スマートフォンの縦向き映像も大きく表示できるよう、表示枠を映像の比率に合わせる。
  ui.video.addEventListener('resize', () => {
    const { videoWidth, videoHeight } = ui.video;
    if (videoWidth) ui.viewer.style.aspectRatio = `${videoWidth} / ${videoHeight}`;
  });
  ui.start.addEventListener('click', startCamera);
  ui.stop.addEventListener('click', stopCamera);
  ui.reset.addEventListener('click', reset);
  ui.camera.addEventListener('change', () => { if (stream) startCamera(); });
  ui.mirror.addEventListener('change', () => ui.video.classList.toggle('mirrored', ui.mirror.checked));
  ui.copy.addEventListener('click', copy);
  ui.save.addEventListener('click', save);

  setState('準備中');
  updateProgress();
  updateButtons();
})();
