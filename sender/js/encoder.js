/* テキスト・ファイルの分割・パケット化とQRコード生成。DOMに依存しない。 */
(function (root) {
  'use strict';

  const { LIMITS, serialize, sha256Hex } = root.QRPacket;

  function createTransferId() {
    const bytes = root.crypto.getRandomValues(new Uint8Array(4));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  function encodeText(text) {
    // 不正なサロゲートはTextEncoderがU+FFFDに置換するため、黙って内容が変わるのを防ぐ。
    if (/\p{Surrogate}/u.test(text)) {
      throw new Error('UTF-8に変換できない文字(不正なサロゲート)が含まれています');
    }
    if (text === '') throw new Error('送信するテキストを入力してください');
    return new TextEncoder().encode(text);
  }

  function checkSize(byteLength) {
    if (byteLength === 0) throw new Error('空のファイルは送信できません');
    if (byteLength > LIMITS.maxTransferBytes) {
      throw new Error(`データが上限(${LIMITS.maxTransferBytes / 1024 / 1024}MB)を超えています`);
    }
  }

  /** sourceには文字列、または { name, bytes } 形式のファイルを渡す。 */
  async function createTransfer(source, chunkBytes) {
    if (
      !Number.isInteger(chunkBytes) ||
      chunkBytes < LIMITS.minChunkBytes ||
      chunkBytes > LIMITS.maxChunkBytes
    ) {
      throw new Error(
        `チャンクサイズは${LIMITS.minChunkBytes}〜${LIMITS.maxChunkBytes}の整数で指定してください`,
      );
    }
    const isFile = typeof source !== 'string';
    const name = isFile ? source.name : undefined;
    const bytes = isFile ? source.bytes : encodeText(source);
    checkSize(bytes.length);
    if (isFile && new TextEncoder().encode(name).length > LIMITS.maxNameBytes) {
      throw new Error('ファイル名が長すぎます。短い名前に変更してください');
    }
    const total = Math.ceil(bytes.length / chunkBytes);
    if (total > LIMITS.maxChunks) {
      throw new Error(
        `チャンク数が上限(${LIMITS.maxChunks})を超えます。チャンクサイズを大きくしてください`,
      );
    }

    const id = createTransferId();
    const sha256 = await sha256Hex(bytes);
    const packets = Array.from({ length: total }, (_, i) =>
      serialize({
        id,
        seq: i + 1,
        total,
        sha256,
        name,
        bytes: bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes),
      }),
    );
    return { id, sha256, total, byteLength: bytes.length, packets };
  }

  /** QRコードを生成する。バージョンは容量に応じて自動選択される。 */
  function createQr(packet, errorCorrection) {
    const qr = root.qrcode(0, errorCorrection);
    qr.addData(packet, 'Byte');
    try {
      qr.make();
    } catch {
      throw new Error(
        'QRコードの容量を超えました。チャンクサイズを小さくするか、誤り訂正レベルを下げてください',
      );
    }
    return qr;
  }

  /** 最も長いパケットがQRコードに収まることを確認する。 */
  function assertFits(transfer, errorCorrection) {
    const longest = transfer.packets.reduce((a, b) => (b.length > a.length ? b : a));
    createQr(longest, errorCorrection);
  }

  /** "3, 7-9" 形式の番号指定を、重複のない昇順の配列にする。受信側の欠落一覧と同じ形式。 */
  function parseNumbers(input, total) {
    const tokens = input
      .normalize('NFKC') // 全角の数字・記号を半角にする
      .replace(/\s*[-~〜ー‐–—−]\s*/g, '-')
      .split(/[,、\s]+/)
      .filter(Boolean);
    const numbers = new Set();
    for (const token of tokens) {
      const match = /^(\d+)(?:-(\d+))?$/.exec(token);
      const from = match ? Number(match[1]) : 0;
      const to = match && match[2] !== undefined ? Number(match[2]) : from;
      if (from < 1 || to > total || from > to) {
        throw new Error(`「${token}」は指定できません。1〜${total}の番号を「3, 7-9」のように入力してください`);
      }
      for (let n = from; n <= to; n++) numbers.add(n);
    }
    if (numbers.size === 0) throw new Error(`1〜${total}の番号を入力してください`);
    return [...numbers].sort((a, b) => a - b);
  }

  root.QREncoder = { parseNumbers, checkSize, createTransfer, createQr, assertFits };
})(globalThis);
