// 送信画面のQRを仮想カメラ映像(Y4M)にして、受信画面で復元する。
// 準備: npm install --no-save playwright / Google Chromeのインストール
// 実行: node tests/e2e.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium, firefox } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'qr-transfer-'));
const shots = process.env.SCREENSHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer((req, res) => {
  try {
    const path = normalize(new URL(req.url, 'http://x').pathname).replace(/[\\/]$/, '/index.html');
    const body = readFileSync(join(root, path));
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://localhost:${server.address().port}`;

const source = Array.from({ length: 1000 }, (_, i) => `${i}\tconst 値${i} = "転送テスト👍";`).join('\n');

function watch(page, problems) {
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('request', (r) => {
    if (!/^(http:\/\/localhost:|file:|blob:|data:)/.test(r.url())) problems.push(`external: ${r.url()}`);
  });
}

/** 送信画面のQRを1枚ずつ仮想カメラ映像に記録する。 */
async function recordVideo(page, total, name) {
  const video = join(work, `${name}.y4m`);
  const fd = openSync(video, 'w');
  writeSync(fd, 'YUV4MPEG2 W1280 H720 F3:1 Ip A1:1 C420jpeg\n');
  const chroma = Buffer.alloc(1280 * 720 / 2, 128);
  for (let i = 0; i < total; i++) {
    const luma = await page.evaluate(() => {
      const canvas = new OffscreenCanvas(1280, 720);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#555';
      ctx.fillRect(0, 0, 1280, 720);
      // カメラ撮影に近づけるため、縮小・傾き・ぼけ・コントラスト低下を加える。
      // 中央以外でも読み取れることを確認するため、左端に寄せる。
      ctx.translate(345, 360);
      ctx.rotate(0.03);
      ctx.filter = 'blur(0.6px) contrast(0.8)';
      ctx.drawImage(document.querySelector('#qr'), -325, -325, 650, 650);
      const { data } = ctx.getImageData(0, 0, 1280, 720);
      let out = '';
      for (let p = 0; p < data.length; p += 4) out += String.fromCharCode(data[p]);
      return btoa(out);
    });
    writeSync(fd, 'FRAME\n');
    writeSync(fd, Buffer.from(luma, 'base64'));
    writeSync(fd, chroma);
    await page.click('#next');
  }
  closeSync(fd);
  return video;
}

async function openReceiver(video, problems) {
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${video}`],
  });
  const context = await browser.newContext({ viewport: { width: 1200, height: 1000 }, acceptDownloads: true });
  await context.grantPermissions(['camera', 'clipboard-read', 'clipboard-write'], { origin });
  const rx = await context.newPage();
  watch(rx, problems);
  await rx.goto(`${origin}/receiver/`);
  await rx.waitForSelector('#start:enabled');
  await context.setOffline(true);
  return { browser, context, rx };
}

async function transferTest() {
  const problems = [];
  const senderBrowser = await chromium.launch({ channel: 'chrome' });
  const page = await senderBrowser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  await page.goto(`${origin}/sender/`);
  await page.context().setOffline(true);
  await page.fill('#text', source);
  await page.click('#start');
  await page.waitForSelector('#qr:not([hidden])');

  // 再生制御
  await page.waitForFunction(() => document.querySelector('#position').textContent.startsWith('2 '));
  await page.click('#pause');
  const paused = await page.textContent('#position');
  await page.waitForTimeout(1300);
  assert.equal(await page.textContent('#position'), paused);
  await page.click('#resume');
  await page.waitForFunction((p) => document.querySelector('#position').textContent !== p, paused);
  await page.click('#rewind');
  assert.match(await page.textContent('#position'), /^1 /);
  await page.click('#pause');

  // 番号指定: 全角数字も受け付け、表示したまま止まる。範囲外では表示を変えない
  await page.click('#resume');
  await page.fill('#jump-number', '３０');
  await page.press('#jump-number', 'Enter');
  assert.match(await page.textContent('#position'), /^30 /);
  await page.waitForTimeout(1200);
  assert.match(await page.textContent('#position'), /^30 /);
  if (shots) await page.screenshot({ path: join(shots, 'sender.png') });
  for (const bad of ['0', '9999', 'abc', '']) {
    await page.fill('#jump-number', bad);
    await page.click('#jump-button');
    assert.match(await page.textContent('#position'), /^30 /);
    assert.match(await page.textContent('#message'), /番号/);
    assert.ok(await page.evaluate(() => document.querySelector('#message').classList.contains('error')));
  }

  // まとめ指定: 指定した番号だけを順に繰り返す
  await page.evaluate(() => {
    const target = document.querySelector('#position');
    window.seen = [];
    new MutationObserver(() => window.seen.push(parseInt(target.textContent, 10))).observe(target, { childList: true });
  });
  await page.fill('#interval', '300');
  await page.fill('#jump-number', '3, 7-9');
  await page.press('#jump-number', 'Enter');
  await page.waitForFunction(() => window.seen.length >= 6);
  await page.click('#pause');
  assert.deepEqual((await page.evaluate(() => window.seen)).slice(0, 6), [3, 7, 8, 9, 3, 7]);
  if (shots) await page.screenshot({ path: join(shots, 'sender-selected.png') });
  await page.evaluate(() => { window.seen = []; });
  for (const id of ['#rewind', '#next', '#next', '#next', '#next']) await page.click(id);
  assert.deepEqual(await page.evaluate(() => window.seen), [1, 2, 3, 4, 5]); // 全体の表示に戻る
  await page.fill('#jump-number', '3, 9');
  await page.press('#jump-number', 'Enter');
  await page.evaluate(() => { window.seen = []; });
  await page.click('#prev');
  assert.equal((await page.evaluate(() => window.seen)).at(-1) % 6, 3); // 前へも3と9だけを巡回する
  await page.click('#rewind');

  const total = Number((await page.textContent('#total')).replace(/,/g, ''));
  const video = await recordVideo(page, total, 'text');
  await senderBrowser.close();

  const { browser, context, rx } = await openReceiver(video, problems);
  const startedAt = Date.now();
  await rx.click('#start');
  await rx.waitForFunction(() => parseInt(document.querySelector('#count').textContent, 10) >= 5, null, { timeout: 20000 });
  if (shots) await rx.screenshot({ path: join(shots, 'receiving.png') });

  // 反転表示は標準でオフ。切り替えても読み取りには影響しない
  const transform = () => rx.evaluate(() => getComputedStyle(document.querySelector('#video')).transform);
  assert.equal(await transform(), 'none');
  await rx.check('#mirror');
  assert.equal(await transform(), 'matrix(-1, 0, 0, 1, 0, 0)');

  // 途中でカメラを止めても受信データが残り、再開できる
  await rx.click('#stop');
  const kept = parseInt(await rx.textContent('#count'), 10);
  assert.ok(kept >= 5);
  await rx.click('#start');
  await rx.waitForFunction(() => ['完了', 'エラー'].includes(document.querySelector('#state').textContent), null, { timeout: 100000 });
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  assert.equal(await rx.textContent('#state'), '完了', await rx.textContent('#message'));
  assert.equal(await rx.evaluate(() => document.querySelector('#text').textContent), source);
  if (shots) await rx.screenshot({ path: join(shots, 'complete.png'), fullPage: true });

  await rx.click('#copy');
  await rx.waitForFunction(() => document.querySelector('#result-message').textContent === 'コピーしました');
  assert.equal((await rx.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), source);
  const [download] = await Promise.all([rx.waitForEvent('download'), rx.click('#save')]);
  assert.equal(readFileSync(await download.path(), 'utf8'), source);
  await rx.click('#reset');
  assert.equal(await rx.textContent('#count'), '- / -');
  assert.equal(await rx.isVisible('#result'), false);
  await browser.close();
  assert.deepEqual(problems, []);
  return `${source.length}文字 / ${Buffer.byteLength(source)}バイト / ${total}チャンクを${seconds}秒で復元`;
}

async function fileTransferTest() {
  const problems = [];
  const buffer = randomBytes(6000);
  const name = '資料 テスト.zip';
  const senderBrowser = await chromium.launch({ channel: 'chrome' });
  const page = await senderBrowser.newPage({ viewport: { width: 1280, height: 800 } });
  watch(page, problems);
  await page.goto(`${origin}/sender/`);
  await page.check('#mode-file');
  await page.click('#start');
  await page.waitForFunction(() => document.querySelector('#message').textContent.includes('選択してください'));
  await page.setInputFiles('#file', { name, mimeType: 'application/zip', buffer });
  await page.click('#start');
  await page.waitForSelector('#qr:not([hidden])');
  await page.click('#pause');
  await page.click('#rewind');
  assert.equal(await page.textContent('#total'), '6');
  assert.equal(await page.textContent('#duration'), '約6秒');
  if (shots) await page.screenshot({ path: join(shots, 'sender-file.png') });
  const video = await recordVideo(page, 6, 'file');
  await senderBrowser.close();

  const { browser, rx } = await openReceiver(video, problems);
  await rx.click('#start');
  await rx.waitForFunction(() => ['完了', 'エラー'].includes(document.querySelector('#state').textContent), null, { timeout: 40000 });
  assert.equal(await rx.textContent('#state'), '完了', await rx.textContent('#message'));
  assert.equal(await rx.textContent('#content'), name);
  assert.equal(await rx.isVisible('#copy'), false);
  if (shots) await rx.screenshot({ path: join(shots, 'complete-file.png'), fullPage: true });
  const [download] = await Promise.all([rx.waitForEvent('download'), rx.click('#save')]);
  assert.equal(download.suggestedFilename(), name);
  assert.ok(readFileSync(await download.path()).equals(buffer));
  await browser.close();
  assert.deepEqual(problems, []);
  return `${name} (${buffer.length}バイト)がバイト単位で一致`;
}

async function deniedTest() {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--use-fake-device-for-media-stream', '--deny-permission-prompts'] });
  const page = await browser.newPage();
  await page.goto(`${origin}/receiver/`);
  await page.click('#start');
  await page.waitForFunction(() => document.querySelector('#state').textContent === 'エラー');
  const message = await page.textContent('#message');
  await browser.close();
  assert.match(message, /許可されていません/);
  return message;
}

async function fileUrlTest(type, options) {
  const problems = [];
  const browser = await type.launch(options);
  const page = await browser.newPage();
  watch(page, problems);
  await page.goto(pathToFileURL(join(root, 'sender/index.html')).href);
  await page.fill('#text', 'file://で動作');
  await page.click('#start');
  await page.waitForSelector('#qr:not([hidden])');
  // 高密度のQRでも、最短の表示間隔(300ms)より十分速く生成できること
  await page.fill('#text', 'a'.repeat(3000));
  await page.fill('#chunk-size', '1500');
  await page.click('#start');
  await page.waitForFunction(() => document.querySelector('#total').textContent === '2');
  await page.click('#pause');
  const ms = await page.evaluate(() => {
    const t = performance.now();
    for (let i = 0; i < 10; i++) document.querySelector('#next').click();
    return (performance.now() - t) / 10;
  });
  await browser.close();
  assert.deepEqual(problems, []);
  assert.ok(ms < 300, `QR生成に${ms}ms`);
  return `最大チャンクのQR生成 ${ms.toFixed(0)}ms`;
}

const results = await Promise.allSettled([
  transferTest(),
  fileTransferTest(),
  deniedTest(),
  fileUrlTest(chromium, { channel: 'chrome' }),
  fileUrlTest(firefox, {}),
]);
const names = ['転送・再生制御・コピー・保存(Chrome)', 'ファイル転送(Chrome)', 'カメラ権限拒否(Chrome)', '送信画面のfile://起動(Chrome)', '送信画面のfile://起動(Firefox)'];
results.forEach((r, i) => console.log(r.status === 'fulfilled' ? `OK  ${names[i]}: ${r.value}` : `NG  ${names[i]}: ${r.reason.stack}`));
server.close();
process.exitCode = results.every((r) => r.status === 'fulfilled') ? 0 : 1;
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit();
