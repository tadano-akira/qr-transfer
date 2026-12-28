// 実行方法: node --test tests/core.test.mjs (追加パッケージ不要)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
for (const path of [
  'sender/js/lib/qrcode-generator.js',
  'sender/js/packet.js',
  'sender/js/encoder.js',
  'receiver/js/decoder.js',
]) vm.runInThisContext(read(path), { filename: path });
vm.runInThisContext(`var self = globalThis;${read('receiver/js/lib/jsQR.js')}`);

const { QRPacket, QREncoder, QRDecoder, jsQR } = globalThis;
const { TransferReceiver, formatRanges, safeFileName } = QRDecoder;

async function roundTrip(text, chunk = 500, order = (p) => p) {
  const transfer = await QREncoder.createTransfer(text, chunk);
  const receiver = new TransferReceiver();
  for (const packet of order([...transfer.packets])) receiver.accept(packet);
  return { transfer, receiver, result: await receiver.restore() };
}

function scan(packet, ecc = 'M', cell = 4) {
  const qr = QREncoder.createQr(packet, ecc);
  const count = qr.getModuleCount();
  const size = (count + 8) * cell;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const row = Math.floor(y / cell) - 4;
    const col = Math.floor(x / cell) - 4;
    if (row >= 0 && col >= 0 && row < count && col < count && qr.isDark(row, col)) {
      rgba.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
  }
  return jsQR(rgba, size, size, { inversionAttempts: 'dontInvert' })?.data;
}

test('送受信のpacket.jsが同一内容である', () => {
  assert.equal(read('sender/js/packet.js'), read('receiver/js/packet.js'));
});

test('参照ファイルの版番号がCHANGELOGの最新版と一致する', () => {
  // GitHub Pages更新時に、キャッシュされた旧ファイルとの混在を防ぐ。
  const version = read('CHANGELOG.md').match(/^## (\S+)/m)[1];
  for (const side of ['sender', 'receiver']) {
    const refs = [...read(`${side}/index.html`).matchAll(/(?:src|href)="((?:js|css)\/[^"]+)"/g)];
    assert.ok(refs.length > 0);
    for (const [, ref] of refs) assert.ok(ref.endsWith(`?v=${version}`), ref);
  }
  assert.ok(read('receiver/js/app.js').includes(`js/scanner.js?v=${version}`));
});

test('T-01/T-02/T-04 ASCII・日本語・絵文字・改行・タブ・BOMを復元する', async () => {
  for (const text of ['a', 'Hello', '日本語👩‍💻𠮷', 'a\tb\r\nc\n\n', '\uFEFFbom']) {
    assert.equal((await roundTrip(text, 50)).result.text, text);
  }
});

test('T-03 数万文字を復元する', async () => {
  const text = 'これはテストです。\tconst x = 1;\n'.repeat(1800);
  assert.ok(text.length > 40000);
  assert.equal((await roundTrip(text)).result.text, text);
});

test('T-05/T-06 重複を排除し、逆順でも復元する', async () => {
  const text = 'あいうえお'.repeat(200);
  const { transfer, receiver, result } = await roundTrip(text, 100, (p) => [...p, ...p].reverse());
  assert.equal(result.text, text);
  assert.equal(receiver.received, transfer.total);
  assert.equal(receiver.accept(transfer.packets[0]).status, 'duplicate');
});

test('T-07 欠落番号を示し、そろうまで復元しない', async () => {
  const { packets } = await QREncoder.createTransfer('x'.repeat(500), 50);
  const receiver = new TransferReceiver();
  packets.forEach((p, i) => { if (![2, 5, 6].includes(i)) receiver.accept(p); });
  assert.deepEqual(receiver.missing(), [3, 6, 7]);
  assert.equal(formatRanges(receiver.missing()), '3, 6-7');
  assert.equal(receiver.isComplete, false);
  await assert.rejects(receiver.restore());
});

test('T-08 異なる転送IDを拒否する', async () => {
  const a = await QREncoder.createTransfer('a'.repeat(100), 50);
  const b = await QREncoder.createTransfer('b'.repeat(100), 50);
  const receiver = new TransferReceiver();
  receiver.accept(a.packets[0]);
  assert.equal(receiver.accept(b.packets[1]).status, 'other-transfer');
  assert.equal(receiver.received, 1);
});

test('T-09 破損をSHA-256で検出し、同番号の異なるデータを矛盾とする', async () => {
  const { packets } = await QREncoder.createTransfer('a'.repeat(100), 50);
  const broken = JSON.stringify({ ...JSON.parse(packets[1]), data: btoa('b'.repeat(50)) });
  const receiver = new TransferReceiver();
  receiver.accept(packets[0]);
  receiver.accept(broken);
  assert.equal(receiver.accept(packets[1]).status, 'conflict');
  await assert.rejects(receiver.restore(), /SHA-256/);
});

test('T-13 バイナリファイルを元の名前とバイト列で復元する', async () => {
  const bytes = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7919) >> 3);
  const { transfer, receiver, result } = await roundTrip({ name: '資料 テスト👍.zip', bytes }, 500);
  assert.equal(receiver.kind, 'file');
  assert.equal(result.name, '資料 テスト👍.zip');
  assert.deepEqual(result.bytes, bytes);
  assert.equal(JSON.parse(transfer.packets[0]).v, 2);
  assert.match(transfer.packets[0], /^[\x20-\x7e]+$/);
  assert.equal(scan(transfer.packets[0]), transfer.packets[0]);
});

test('テキストは従来のv1形式のまま送信する', async () => {
  const packet = JSON.parse((await QREncoder.createTransfer('abc', 50)).packets[0]);
  assert.deepEqual(Object.keys(packet), ['v', 'id', 'seq', 'total', 'encoding', 'compression', 'sha256', 'data']);
  assert.equal(packet.v, 1);
});

test('ファイルの不正な入力・パケット・名前を処理する', async () => {
  const bytes = new Uint8Array(100);
  await assert.rejects(QREncoder.createTransfer({ name: 'a', bytes: new Uint8Array() }, 50), /空/);
  await assert.rejects(QREncoder.createTransfer({ name: 'あ'.repeat(86), bytes }, 50), /長すぎ/);
  const { packets } = await QREncoder.createTransfer({ name: 'a.zip', bytes }, 50);
  const base = JSON.parse(packets[0]);
  for (const change of [{ kind: 'x' }, { name: '' }, { name: undefined }, { name: '/w==' }, { name: 'A'.repeat(344) }]) {
    assert.equal(new TransferReceiver().accept(JSON.stringify({ ...base, ...change })).status, 'invalid');
  }
  const receiver = new TransferReceiver();
  receiver.accept(packets[0]);
  assert.equal(receiver.accept(JSON.stringify({ ...JSON.parse(packets[1]), name: btoa('b.zip') })).status, 'conflict');
  assert.equal(safeFileName('../../a\\b.txt'), '_.._a_b.txt');
  assert.equal(safeFileName('photo\u202Egpj.exe'), 'photogpj.exe');
  assert.equal(safeFileName('...'), 'received-file');
});

test('T-15 番号のまとめ指定を解釈する', () => {
  const { parseNumbers } = QREncoder;
  for (const [input, expected] of [
    ['12', [12]], ['3, 7-9', [3, 7, 8, 9]], ['9 3,3、7 - 8', [3, 7, 8, 9]],
    ['３，７－９', [3, 7, 8, 9]], ['7ー9', [7, 8, 9]], ['7〜8', [7, 8]], ['1,', [1]], ['41-42', [41, 42]],
  ]) assert.deepEqual(parseNumbers(input, 42), expected, input);
  for (const input of ['', ' , ', '0', '43', '40-43', '9-7', '1-', '-3', '1-2-3', 'abc', '1.5', '1-99999999999']) {
    assert.throws(() => parseNumbers(input, 42), undefined, input);
  }
  const missing = [1, 3, 7, 8, 9, 42];
  assert.deepEqual(parseNumbers(formatRanges(missing), 42), missing);
});

test('不正なパケットを拒否する', async () => {
  const base = JSON.parse((await QREncoder.createTransfer('abc', 50)).packets[0]);
  const bad = [
    'https://example.com', 'null', '[]', '1',
    ...[
      { v: 2 }, { v: 3 }, { id: '' }, { id: '<b>' }, { seq: 0 }, { seq: 2 }, { seq: 1.5 }, { total: '1' },
      { total: QRPacket.LIMITS.maxChunks + 1 }, { encoding: 'hex' }, { compression: 'gzip' },
      { sha256: 'x' }, { data: '' }, { data: '***' }, { data: 'A'.repeat(4000) },
    ].map((change) => JSON.stringify({ ...base, ...change })),
  ];
  for (const text of bad) {
    assert.equal(new TransferReceiver().accept(text).status, 'invalid', text.slice(0, 80));
  }
});

test('送信側が不正な入力と設定を拒否する', async () => {
  for (const [text, chunk] of [['', 500], ['a', 0], ['a', 1501], ['a', NaN], ['\uD800', 500]]) {
    await assert.rejects(QREncoder.createTransfer(text, chunk));
  }
  await assert.rejects(QREncoder.createTransfer('a'.repeat(QRPacket.LIMITS.maxTransferBytes + 1), 1500));
});

test('生成したQRをjsQRで読み取れる', async () => {
  const { packets } = await QREncoder.createTransfer('日本語とASCII '.repeat(100), 500);
  for (const packet of packets) assert.equal(scan(packet), packet);
});

test('QR容量を超える設定をエラーにする', async () => {
  const transfer = await QREncoder.createTransfer('a'.repeat(1500), 1500);
  assert.throws(() => QREncoder.assertFits(transfer, 'H'), /容量/);
  QREncoder.assertFits(transfer, 'M');
});
