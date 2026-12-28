(function () {
  'use strict';

  const { parseNumbers, checkSize, createTransfer, createQr, assertFits } = globalThis.QREncoder;
  const QUIET_ZONE = 4; // QR規格が求める余白(モジュール数)
  const $ = (id) => document.getElementById(id);

  const ui = {
    modeText: $('mode-text'), modeFile: $('mode-file'),
    textInput: $('text-input'), fileInput: $('file-input'), file: $('file'),
    text: $('text'), chars: $('chars'), bytes: $('bytes'),
    chunkSize: $('chunk-size'), ecc: $('ecc'),
    interval: $('interval'), intervalValue: $('interval-value'),
    start: $('start'), pause: $('pause'), resume: $('resume'), rewind: $('rewind'),
    prev: $('prev'), next: $('next'),
    jump: $('jump'), jumpNumber: $('jump-number'), jumpButton: $('jump-button'),
    stage: $('stage'), canvas: $('qr'), placeholder: $('placeholder'),
    position: $('position'), progress: $('progress'), percent: $('percent'),
    transferId: $('transfer-id'), total: $('total'), size: $('size'), duration: $('duration'),
    message: $('message'),
  };

  let transfer = null;
  let ecc = 'M';
  let index = 0;
  let selection = null; // 番号指定で繰り返すインデックスの一覧。nullなら全体を表示する
  let timer = null;
  let preparing = false;
  let dirty = true; // 入力や設定が、生成済みの転送データと異なる可能性がある

  function showMessage(text, isError = false) {
    ui.message.textContent = text;
    ui.message.classList.toggle('error', isError);
  }

  function updateButtons() {
    const ready = transfer !== null && !preparing;
    const playing = timer !== null;
    ui.start.disabled = preparing;
    ui.pause.disabled = !playing;
    ui.resume.disabled = !ready || playing;
    ui.rewind.disabled = !ready;
    ui.prev.disabled = !ready;
    ui.next.disabled = !ready;
    ui.jumpNumber.disabled = !ready;
    ui.jumpButton.disabled = !ready;
  }

  function updateCounts() {
    let chars = 0;
    for (const _ of ui.text.value) chars++;
    ui.chars.textContent = chars.toLocaleString();
    ui.bytes.textContent = new TextEncoder().encode(ui.text.value).length.toLocaleString();
  }

  function updateDuration() {
    if (!transfer) return;
    const seconds = Math.ceil((transfer.total * Number(ui.interval.value)) / 1000);
    ui.duration.textContent = seconds < 60
      ? `約${seconds}秒`
      : `約${Math.floor(seconds / 60)}分${seconds % 60}秒`;
  }

  async function readSource() {
    if (!ui.modeFile.checked) return ui.text.value;
    const [file] = ui.file.files;
    if (!file) throw new Error('送信するファイルを選択してください');
    checkSize(file.size); // 巨大なファイルを読み込む前に拒否する
    let buffer;
    try {
      buffer = await file.arrayBuffer();
    } catch {
      throw new Error('ファイルを読み込めません。選択し直してください');
    }
    return { name: file.name, bytes: new Uint8Array(buffer) };
  }

  function drawQr(qr) {
    const count = qr.getModuleCount();
    const modules = count + QUIET_ZONE * 2;
    const dpr = window.devicePixelRatio || 1;
    const available = Math.min(ui.stage.clientWidth, window.innerHeight * 0.86) * dpr;
    // モジュール幅を整数ピクセルにして、にじみと歪みを防ぐ。
    const cell = Math.max(1, Math.floor(available / modules));
    const pixels = cell * modules;

    ui.canvas.width = pixels;
    ui.canvas.height = pixels;
    ui.canvas.style.width = `${pixels / dpr}px`;
    ui.canvas.style.height = `${pixels / dpr}px`;

    const ctx = ui.canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, pixels, pixels);
    ctx.fillStyle = '#000';
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect((col + QUIET_ZONE) * cell, (row + QUIET_ZONE) * cell, cell, cell);
        }
      }
    }
  }

  function render() {
    if (!transfer) return;
    drawQr(createQr(transfer.packets[index], ecc));
    ui.canvas.hidden = false;
    ui.placeholder.hidden = true;
    const percent = Math.round(((index + 1) / transfer.total) * 100);
    ui.position.textContent = `${index + 1} / ${transfer.total}`;
    ui.progress.value = percent;
    ui.percent.textContent = `${percent}%`;
  }

  function move(step) {
    if (selection) {
      const next = selection.indexOf(index) + step + selection.length;
      index = selection[next % selection.length];
    } else {
      index = (index + step + transfer.total) % transfer.total;
    }
    render();
  }

  /** 番号が1つなら読み取れるまで止めておき、複数ならその番号だけを繰り返す。 */
  function showSelected() {
    try {
      const numbers = parseNumbers(ui.jumpNumber.value, transfer.total);
      index = numbers[0] - 1;
      if (numbers.length === 1) {
        selection = null;
        pause();
        showMessage(`${numbers[0]}番を表示しています。「再開」でここから続けます`);
      } else {
        selection = numbers.map((n) => n - 1);
        play();
        showMessage(`指定した${numbers.length}枚だけを繰り返しています。「最初から」で全体の表示に戻ります`);
      }
      render();
    } catch (error) {
      showMessage(error.message, true);
    }
    ui.jumpNumber.select(); // 続けて次の番号を入力できるようにする
  }

  function stopTimer() {
    clearInterval(timer);
    timer = null;
  }

  function play() {
    stopTimer();
    timer = setInterval(() => move(1), Number(ui.interval.value));
    updateButtons();
  }

  function pause() {
    stopTimer();
    updateButtons();
  }

  async function start() {
    if (preparing) return;
    stopTimer();
    // 内容が同じなら転送IDを維持する。受信側は途中から続きを受け取れる。
    if (dirty || !transfer) {
      preparing = true;
      dirty = false;
      updateButtons();
      try {
        const nextEcc = ui.ecc.value;
        const chunkSize = Number(ui.chunkSize.value);
        const next = await createTransfer(await readSource(), chunkSize);
        assertFits(next, nextEcc);
        transfer = next;
        ecc = nextEcc;
      } catch (error) {
        dirty = true;
        showMessage(error.message, true);
        return;
      } finally {
        preparing = false;
        updateButtons();
      }
      ui.transferId.textContent = transfer.id;
      ui.total.textContent = transfer.total.toLocaleString();
      ui.size.textContent = `${transfer.byteLength.toLocaleString()} バイト`;
      updateDuration();
    }
    index = 0;
    selection = null;
    render();
    play();
    showMessage(dirty ? '変更は次に「開始」を押すと反映されます' : '最後まで表示すると先頭に戻り、繰り返します');
  }

  function markDirty() {
    dirty = true;
    if (transfer) showMessage('変更は次に「開始」を押すと反映されます');
  }

  ui.text.addEventListener('input', () => { updateCounts(); markDirty(); });
  for (const mode of [ui.modeText, ui.modeFile]) {
    mode.addEventListener('change', () => {
      ui.textInput.hidden = ui.modeFile.checked;
      ui.fileInput.hidden = !ui.modeFile.checked;
      markDirty();
    });
  }
  ui.file.addEventListener('change', markDirty);
  ui.chunkSize.addEventListener('input', markDirty);
  ui.ecc.addEventListener('change', markDirty);
  ui.interval.addEventListener('input', () => {
    ui.intervalValue.textContent = `${Number(ui.interval.value).toLocaleString()} ms`;
    updateDuration();
    if (timer !== null) play();
  });
  ui.start.addEventListener('click', start);
  ui.pause.addEventListener('click', pause);
  ui.resume.addEventListener('click', play);
  ui.rewind.addEventListener('click', () => {
    const wasSelected = selection !== null;
    index = 0;
    selection = null;
    render();
    if (wasSelected) showMessage('全体の表示に戻りました');
    if (timer !== null) play();
  });
  // 手動送りでは、目的のQRを表示し続けられるよう自動再生を止める。
  ui.prev.addEventListener('click', () => { pause(); move(-1); });
  ui.next.addEventListener('click', () => { pause(); move(1); });
  ui.jump.addEventListener('submit', (event) => { event.preventDefault(); showSelected(); });
  window.addEventListener('resize', render);

  updateCounts();
  updateButtons();
})();
